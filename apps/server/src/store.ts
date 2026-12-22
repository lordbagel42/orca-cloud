// Job and configuration records: SQLite on local disk, and the Blob store when one is connected.
//
// On Vercel, instances come and go and any of them may receive the next request, so a connected
// Blob store is the source of truth for jobs, configurations, staged meshes and outputs. JOBS,
// CONFIGS and DATA then only hold this instance's working copies.

import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, readdirSync, rmSync, statSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import * as blobstore from "./blobstore.ts";
import { DATA, MAX_PENDING_TOTAL, MESH_CACHE_MAX_BYTES, MESH_CACHE_TTL, SWEEP_INTERVAL, TIMEOUT, TTL, now } from "./config.ts";
import { deepCopy, dumps, loads } from "./py.ts";

type Json = any; // eslint-disable-line @typescript-eslint/no-explicit-any
export type Job = Record<string, Json>;
export type Config = Record<string, Json>;

export const SHARED = blobstore.ENABLED;

/**
 * Who a job or configuration belongs to: the SHA-256 digest of a Global Config key, or null for
 * the shared identity of env keys, keyless callers and the /api alias. Jobs carry it as `owner`
 * (absent for null). Configurations are content-addressed, so each owner keeps its own copy under
 * the storage key "<owner>/<id>" (plain "<id>" for null).
 */
export type Owner = string | null;

export function configKey(owner: Owner, id: string): string {
  return owner ? `${owner}/${id}` : id;
}

export function configOwner(key: string): Owner {
  const slash = key.indexOf("/");
  return slash === -1 ? null : key.slice(0, slash);
}

export function jobOwner(job: Job): Owner {
  return job.owner ?? null;
}

mkdirSync(DATA, { recursive: true });
export const MESHES_DIR = join(DATA, "meshes");
mkdirSync(MESHES_DIR, { recursive: true });

const DB = new Database(join(DATA, "jobs.sqlite3"));
DB.run("PRAGMA journal_mode=WAL");
DB.run("CREATE TABLE IF NOT EXISTS jobs (id TEXT PRIMARY KEY, record TEXT NOT NULL)");
DB.run("CREATE TABLE IF NOT EXISTS configurations (id TEXT PRIMARY KEY, record TEXT NOT NULL)");

export const JOBS = new Map<string, Job>(
  DB.query<{ id: string; record: string }, []>("SELECT id, record FROM jobs").all().map((r) => [r.id, loads(r.record) as Job]),
);
export const CONFIGS = new Map<string, Config>(
  DB.query<{ id: string; record: string }, []>("SELECT id, record FROM configurations")
    .all()
    .map((r) => [r.id, loads(r.record) as Config]),
);

/** threading.RLock in server.py; here an async mutex around the same regions. */
class Lock {
  private tail: Promise<void> = Promise.resolve();
  async run<T>(fn: () => T | Promise<T>): Promise<T> {
    const previous = this.tail;
    let release!: () => void;
    this.tail = new Promise((r) => (release = r));
    await previous;
    try {
      return await fn();
    } finally {
      release();
    }
  }
}
export const LOCK = new Lock();

const num = (v: Json, fallback = 0): number => (v === null || v === undefined ? fallback : Number(v));

export async function saveJob(job: Job, publish = true) {
  if (SHARED && publish) await blobstore.put(`jobs/${job.id}/job.json`, dumps(job), "application/json");
  DB.query("INSERT OR REPLACE INTO jobs VALUES (?, ?)").run(job.id, dumps(job));
  JOBS.set(job.id, job);
}

export async function saveConfig(cfg: Config, owner: Owner) {
  const key = configKey(owner, cfg.id);
  if (SHARED) await blobstore.put(`configs/${key}.json`, dumps(cfg), "application/json");
  DB.query("INSERT OR REPLACE INTO configurations VALUES (?, ?)").run(key, dumps(cfg));
  CONFIGS.set(key, cfg);
}

export async function deleteConfig(key: string) {
  DB.query("DELETE FROM configurations WHERE id=?").run(key);
  CONFIGS.delete(key);
  if (SHARED) await blobstore.deleteBlobs([`configs/${key}.json`]);
}

function decodeRecord(raw: Uint8Array): Json {
  return loads(new TextDecoder().decode(raw));
}

export async function findConfig(key: string): Promise<Config | null> {
  if (!SHARED) {
    const cfg = CONFIGS.get(key);
    return cfg ? deepCopy(cfg) : null;
  }
  const raw = await blobstore.getBytes(`configs/${key}.json`);
  const cfg = raw ? decodeRecord(raw) : null;
  return cfg && now() < num(cfg.expires_at) ? cfg : null;
}

/** Live configuration storage keys (see configKey) of every owner and their creation times. */
export async function configHandles(): Promise<Map<string, number>> {
  if (!SHARED) return new Map([...CONFIGS].map(([key, cfg]) => [key, num(cfg.created_at)]));
  const blobs = await blobstore.listBlobs("configs/");
  return new Map(blobs.map((b) => [b.pathname.slice("configs/".length, -".json".length), uploadedAt(b)]));
}

export async function findJob(key: string): Promise<Job | null> {
  if (!SHARED) {
    const job = JOBS.get(key);
    return job ? deepCopy(job) : null;
  }
  const raw = await blobstore.getBytes(`jobs/${key}/job.json`);
  const job = raw ? decodeRecord(raw) : null;
  if (!job || now() >= num(job.expires_at)) return null;
  if (
    ["uploading", "queued", "running"].includes(job.status) &&
    !JOBS.has(key) &&
    now() - num(job.created_at) > MAX_PENDING_TOTAL * (TIMEOUT + 30)
  ) {
    job.status = "failed";
    job.error = "The instance running this job stopped before it completed";
  }
  return job;
}

export async function allJobs(): Promise<Job[]> {
  if (!SHARED) return deepCopy([...JOBS.values()]);
  const keys = (await blobstore.listBlobs("jobs/"))
    .filter((b) => b.pathname.endsWith("/job.json"))
    .map((b) => b.pathname.split("/")[1]);
  if (!keys.length) return [];
  // Each record is its own Blob GET; fetch them sixteen at a time instead of one by one.
  const results: (Job | null)[] = new Array(keys.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(16, keys.length) }, async () => {
    while (next < keys.length) {
      const i = next++;
      results[i] = await findJob(keys[i]);
    }
  });
  await Promise.all(workers);
  return results.filter((j): j is Job => Boolean(j));
}

export function outputNames(job: Job): Set<string> {
  if (job.status !== "succeeded") return new Set();
  const names = new Set(["output.gcode", "output.3mf"]);
  for (const plate of job.plates ?? []) if (plate.gcode_file) names.add(plate.gcode_file);
  return names;
}

export function isFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

export async function uploadOutputs(job: Job) {
  for (const name of outputNames(job)) {
    const path = join(DATA, job.id, name);
    if (isFile(path)) {
      const contentType = name.endsWith(".3mf") ? "model/3mf" : "text/x.gcode";
      await blobstore.putFile(`jobs/${job.id}/${name}`, path, contentType);
    }
  }
}

/** A readable body and its byte length for a job output, or null when it is missing. */
export async function openOutput(key: string, name: string): Promise<{ body: Blob | ReadableStream<Uint8Array>; length: number } | null> {
  const path = join(DATA, key, name);
  if (isFile(path)) {
    const file = Bun.file(path);
    return { body: file, length: file.size };
  }
  if (SHARED) {
    const blob = await blobstore.openBlob(`jobs/${key}/${name}`);
    if (blob) return { body: blob.stream, length: blob.length };
  }
  return null;
}

export function cleanWorkspace(job: Job) {
  const directory = join(DATA, job.id);
  if (!existsSync(directory)) return;
  const keep = outputNames(job);
  for (const name of readdirSync(directory)) {
    if (keep.has(name)) continue;
    rmSync(join(directory, name), { recursive: true, force: true });
  }
}

/**
 * Delete this instance's copies of finished outputs, which the Blob store also has. A job deleted
 * through another instance leaves its copy here until then.
 */
export function dropLocalOutputs() {
  if (!SHARED) return;
  for (const job of JOBS.values()) {
    if (job.status === "succeeded" || job.status === "failed") rmSync(join(DATA, job.id), { recursive: true, force: true });
  }
}

export async function deleteJob(key: string) {
  const job = JOBS.get(key);
  if (job) {
    job.status = "deleting";
    await saveJob(job, false);
    rmSync(join(DATA, key), { recursive: true, force: true });
    DB.query("DELETE FROM jobs WHERE id=?").run(key);
    JOBS.delete(key);
  }
  if (SHARED) {
    await blobstore.deleteBlobs((await blobstore.listBlobs(`jobs/${key}/`)).map((b) => b.pathname));
  }
}

export async function expire() {
  const t = now();
  for (const [key, job] of [...JOBS]) {
    if (t >= num(job.expires_at) && job.status !== "running" && job.status !== "uploading") await deleteJob(key);
  }
  for (const [key, cfg] of [...CONFIGS]) {
    if (t >= num(cfg.expires_at)) await deleteConfig(key);
  }
}

function uploadedAt(blob: blobstore.ListedBlob): number {
  return blob.uploadedAt.getTime() / 1000;
}

let lastSweep = 0;

/** Delete shared blobs older than the retention period, whichever instance wrote them. */
export async function sweepShared() {
  if (!SHARED || now() - lastSweep < SWEEP_INTERVAL) return;
  lastSweep = now();
  const cutoff = now() - TTL;
  try {
    const stale: string[] = [];
    for (const prefix of ["jobs/", "configs/", "meshes/", "uploads/"]) {
      for (const b of await blobstore.listBlobs(prefix)) if (uploadedAt(b) < cutoff) stale.push(b.pathname);
    }
    if (stale.length) await blobstore.deleteBlobs(stale);
  } catch (exc) {
    console.log(`Shared storage sweep failed: ${exc instanceof Error ? exc.message : exc}`);
  }
}

/** Recover records after a restart: what server.py did at import time. */
export async function recover() {
  await LOCK.run(async () => {
    for (const job of [...JOBS.values()]) {
      if (job.status === "deleting") {
        await deleteJob(job.id);
        continue;
      }
      if (job.status === "running" || job.status === "uploading") {
        job.status = "failed";
        job.error = "Service restarted before job completed";
        await saveJob(job);
      }
      if (job.status === "failed" || job.status === "succeeded") cleanWorkspace(job);
    }
    for (const name of readdirSync(DATA)) {
      const directory = join(DATA, name);
      if (/^[a-f0-9]{32}$/.test(name) && !JOBS.has(name) && statSync(directory).isDirectory()) {
        rmSync(directory, { recursive: true, force: true });
      }
    }
    await expire();
  });
}

export function pruneStagedMeshes() {
  const t = now();
  const entries: [number, number, string][] = [];
  let total = 0;
  for (const name of readdirSync(MESHES_DIR)) {
    if (!name.endsWith(".stl")) continue;
    const p = join(MESHES_DIR, name);
    let st;
    try {
      st = statSync(p);
    } catch {
      continue;
    }
    const mtime = st.mtimeMs / 1000;
    if (t - mtime > MESH_CACHE_TTL) {
      rmSync(p, { force: true });
      continue;
    }
    entries.push([mtime, st.size, p]);
    total += st.size;
  }
  if (total > MESH_CACHE_MAX_BYTES) {
    entries.sort((a, b) => a[0] - b[0]);
    for (const [, size, p] of entries) {
      if (total <= MESH_CACHE_MAX_BYTES) break;
      try {
        unlinkSync(p);
      } catch {
        // missing_ok
      }
      total -= size;
    }
  }
}
