// HTTP routes (Hono). Port of the Handler class in backend/server.py with identical paths, bodies,
// status codes and headers.

import { Hono, type Context } from "hono";
import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, statfsSync, utimesSync, writeFileSync, writeSync } from "node:fs";
import { extname, join, resolve } from "node:path";
import * as apikeys from "./apikeys.ts";
import * as blobstore from "./blobstore.ts";
import { MAX_CONFIG_REQUEST_BYTES } from "./catalog.ts";
import {
  API_VERSION,
  AUTH_REQUIRED,
  CATALOG,
  CORS_ORIGIN,
  DATA,
  DIRECT_API,
  DISPATCH_URL,
  KEY_DIGESTS,
  LIMITS,
  MAX_CONFIG_HANDLES,
  MAX_CONFIG_HANDLES_TOTAL,
  MAX_INPUT,
  MAX_PENDING,
  MAX_PENDING_TOTAL,
  MAX_RETAINED,
  MAX_RETAINED_TOTAL,
  MAX_STL_V1,
  PRESET,
  REQUIRE_KEY_EVERYWHERE,
  API_DOCS_NOTICE,
  ROOT,
  STATIC_DIR,
  TOKEN,
  TTL,
  UPLOAD_SLOT_SECONDS,
  monotonic,
  now,
} from "./config.ts";
import { RUN_HEADER, dispatch, run } from "./dispatch.ts";
import { assemble3mfFromStagedMeshes, validate3mf, validateStl, writeTransformedStl } from "./mesh.ts";
import {
  OverflowError,
  PyDict,
  PyFloat,
  ValueError,
  decodeUtf8Strict,
  dumps,
  excStr,
  isDict,
  loads,
  lower,
  parseIntStr,
  pyInt,
  strip,
  truthy,
} from "./py.ts";
import { isWorkerAlive, runMeshUtility } from "./slicer.ts";
import {
  JOBS,
  LOCK,
  MESHES_DIR,
  SHARED,
  type Job,
  type Owner,
  allJobs,
  configHandles,
  configKey,
  configOwner,
  deleteConfig,
  deleteJob,
  dropLocalOutputs,
  expire,
  findConfig,
  findJob,
  isFile,
  jobOwner,
  openOutput,
  pruneStagedMeshes,
  saveConfig,
  saveJob,
} from "./store.ts";

type Json = any; // eslint-disable-line @typescript-eslint/no-explicit-any
type Dict = Record<string, Json>;

/** Per-request state that server.py kept on its Handler instance. */
interface Rq {
  req: Request;
  path: string;
  query: Map<string, string[]>;
  web: boolean;
  contentType: string | null;
  uploadId: string | null;
  /** The authenticated key's identity; null for env keys and keyless callers (store.ts Owner). */
  owner: Owner;
}

type Bindings = { path: string; query: string; web: boolean };
type Env = { Bindings: Bindings; Variables: { rq: Rq } };

// ---------------------------------------------------------------------------------------------
// Responses

function corsHeaders(headers: Headers) {
  if (CORS_ORIGIN) {
    headers.set("Access-Control-Allow-Origin", CORS_ORIGIN);
    headers.set("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS");
    headers.set("Access-Control-Allow-Headers", "Authorization, Content-Type");
    headers.set("Access-Control-Expose-Headers", "Content-Disposition, Content-Length");
  }
}

export function reply(status: number, payload: unknown): Response {
  const body = new TextEncoder().encode(dumps(payload));
  const headers = new Headers();
  corsHeaders(headers);
  headers.set("Content-Type", "application/json");
  headers.set("Content-Length", String(body.length));
  headers.set("Cache-Control", "no-store");
  if (status === 401) headers.set("WWW-Authenticate", "Bearer");
  if (status === 429) headers.set("Retry-After", "30");
  return new Response(body, { status, headers });
}

function replyBytes(status: number, data: Uint8Array | Blob | ReadableStream<Uint8Array>, length: number, contentType: string, filename?: string): Response {
  const headers = new Headers();
  corsHeaders(headers);
  headers.set("Content-Type", contentType);
  headers.set("Content-Length", String(length));
  headers.set("Cache-Control", "no-store");
  if (filename) headers.set("Content-Disposition", `attachment; filename="${filename}"`);
  return new Response(data, { status, headers });
}

function noContent(): Response {
  const headers = new Headers();
  corsHeaders(headers);
  headers.set("Content-Length", "0");
  return new Response(null, { status: 204, headers });
}

// ---------------------------------------------------------------------------------------------
// Request helpers

function header(rq: Rq, name: string): string | null {
  return rq.req.headers.get(name);
}

function mediaType(rq: Rq): string {
  return lower(strip((rq.contentType ?? "").split(";")[0]));
}

function first(rq: Rq, key: string, fallback: string): string {
  const values = rq.query.get(key);
  return values && values.length ? values[0] : fallback;
}

function safeEqual(a: Buffer, b: Buffer): boolean {
  return a.length === b.length && timingSafeEqual(a, b);
}

/** The caller's Owner, or the error response when the key is missing or not accepted. */
async function authenticate(rq: Rq): Promise<Owner | Response> {
  if (!AUTH_REQUIRED || rq.web) return null;
  const supplied = Buffer.from(header(rq, "authorization") ?? "", "latin1");
  const prefix = Buffer.from("Bearer ");
  const bearer = supplied.subarray(0, prefix.length).equals(prefix);
  const digest = createHash("sha256").update(bearer ? supplied.subarray(prefix.length) : supplied).digest("hex");
  const accepted =
    (TOKEN !== null && safeEqual(supplied, Buffer.from("Bearer " + TOKEN, "utf-8"))) ||
    (bearer && KEY_DIGESTS.some((d) => safeEqual(Buffer.from(digest), Buffer.from(d))));
  if (accepted) return null;
  if (bearer && apikeys.ENABLED) {
    const digests = await apikeys.activeKeyDigests();
    if (digests === null) return reply(503, { error: "API key store is unavailable; retry shortly" });
    if (digests.has(digest)) return digest;
  }
  return reply(401, { error: "Bearer authentication required" });
}

/** A job record as callers see it, without its owner. */
function publicJob(job: Job): Job {
  const { owner: _owner, ...rest } = job;
  return rest;
}

/** Content-Length as server.py read it; throws ValueError("Invalid Content-Length"). */
function contentLength(rq: Rq): number {
  try {
    return Number(parseIntStr(header(rq, "content-length") ?? "0"));
  } catch {
    throw new ValueError("Invalid Content-Length");
  }
}

/** Read exactly `length` bytes of the body, calling onChunk for each, within a deadline. */
async function readStream(rq: Rq, length: number, deadlineSecs: number, deadlineMessage: string, onChunk: (chunk: Uint8Array) => void) {
  const body = rq.req.body;
  if (!body) throw new ValueError("Incomplete upload");
  const reader = body.getReader();
  const deadline = monotonic() + deadlineSecs;
  let remaining = length;
  try {
    while (remaining > 0) {
      const left = deadline - monotonic();
      if (left <= 0) throw new ValueError(deadlineMessage);
      let timer: ReturnType<typeof setTimeout> | undefined;
      const result = await Promise.race([
        reader.read(),
        new Promise<"timeout">((r) => (timer = setTimeout(() => r("timeout"), left * 1000))),
      ]);
      clearTimeout(timer);
      if (result === "timeout") throw new ValueError(deadlineMessage);
      if (result.done || !result.value) throw new ValueError("Incomplete upload");
      const chunk = result.value.length > remaining ? result.value.subarray(0, remaining) : result.value;
      onChunk(chunk);
      remaining -= chunk.length;
    }
  } finally {
    reader.cancel().catch(() => {});
  }
}

async function readBodyBytes(rq: Rq, maxBytes: number, deadlineSecs = 45.0): Promise<Uint8Array> {
  if (rq.uploadId) return readUpload(rq, maxBytes);
  if (header(rq, "transfer-encoding")) throw new ValueError("Transfer-Encoding is not supported");
  const length = contentLength(rq);
  if (length <= 0 || length > maxBytes) throw new OverflowError(`Body must be 1 byte to ${maxBytes} bytes`);
  const out = new Uint8Array(length);
  let at = 0;
  await readStream(rq, length, deadlineSecs, "Upload exceeded deadline", (chunk) => {
    out.set(chunk, at);
    at += chunk.length;
  });
  return out;
}

/** The file a client PUT to the Blob store, in place of a request body. */
async function readUpload(rq: Rq, maxBytes: number): Promise<Uint8Array> {
  const blob = await blobstore.openBlob(`uploads/${rq.uploadId}`);
  if (!blob) throw new ValueError("Upload not found; PUT the file to the upload URL first, or request a new upload");
  if (!(0 < blob.length && blob.length <= maxBytes)) {
    await blob.stream.cancel().catch(() => {});
    throw new OverflowError(`Body must be 1 byte to ${maxBytes} bytes`);
  }
  try {
    return new Uint8Array(await new Response(blob.stream).arrayBuffer());
  } catch (exc) {
    throw new blobstore.BlobStoreError(excStr(exc));
  }
}

function decodeJson(raw: Uint8Array): unknown {
  return loads(decodeUtf8Strict(raw));
}

// ---------------------------------------------------------------------------------------------
// Static files (STATIC_DIR)

const MIME_TYPES: Record<string, string> = {
  ".html": "text/html", ".htm": "text/html", ".js": "text/javascript", ".mjs": "text/javascript",
  ".css": "text/css", ".json": "application/json", ".svg": "image/svg+xml", ".png": "image/png",
  ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp",
  ".avif": "image/avif", ".ico": "image/vnd.microsoft.icon", ".woff": "font/woff", ".woff2": "font/woff2",
  ".ttf": "font/ttf", ".otf": "font/otf", ".eot": "application/vnd.ms-fontobject", ".txt": "text/plain",
  ".md": "text/markdown", ".csv": "text/csv", ".xml": "application/xml", ".wasm": "application/wasm",
  ".webmanifest": "application/manifest+json", ".stl": "model/stl", ".3mf": "application/vnd.ms-3mfdocument",
  ".pdf": "application/pdf", ".zip": "application/zip", ".mp4": "video/mp4", ".webm": "video/webm",
};
const ENCODINGS = new Set([".gz", ".bz2", ".xz", ".br", ".Z"]);

/** mimetypes.guess_type(path)[0] for the types a web build contains. */
function guessType(path: string): string | null {
  let ext = extname(path);
  if (ENCODINGS.has(ext)) ext = extname(path.slice(0, -ext.length));
  return MIME_TYPES[ext] ?? MIME_TYPES[ext.toLowerCase()] ?? null;
}

function serveStatic(reqPath: string): Response | null {
  if (!STATIC_DIR || !existsSync(STATIC_DIR) || !statSync(STATIC_DIR).isDirectory()) return null;
  const rel = reqPath.replace(/^\/+/, "") || "index.html";
  let candidate = resolve(STATIC_DIR, rel);
  if (!candidate.startsWith(STATIC_DIR)) return null;
  if (!isFile(candidate)) candidate = join(STATIC_DIR, "index.html");
  if (!isFile(candidate)) return null;
  const data = readFileSync(candidate);
  const headers = new Headers();
  headers.set("Content-Type", guessType(candidate) ?? "application/octet-stream");
  headers.set("Content-Length", String(data.length));
  headers.set("Cache-Control", rel.startsWith("assets/") ? "public, max-age=31536000, immutable" : "no-cache");
  return new Response(data, { status: 200, headers });
}

// ---------------------------------------------------------------------------------------------
// App

export const app = new Hono<Env>({ getPath: (_req, options) => options?.env?.path ?? "/" });

let slotsFree = 16;
const slotWaiters: (() => void)[] = [];

async function withSlot<T>(fn: () => Promise<T>): Promise<T> {
  if (slotsFree > 0) slotsFree--;
  else await new Promise<void>((r) => slotWaiters.push(r));
  try {
    return await fn();
  } finally {
    const next = slotWaiters.shift();
    if (next) next();
    else slotsFree++;
  }
}

function parseQuery(raw: string): Map<string, string[]> {
  const query = new Map<string, string[]>();
  for (const [key, value] of new URLSearchParams(raw)) {
    const list = query.get(key);
    if (list) list.push(value);
    else query.set(key, [value]);
  }
  return query;
}

// Request state and the 16 handler slots.
app.use("*", async (c, next) => {
  const rq: Rq = {
    req: c.req.raw,
    path: c.env.path,
    query: parseQuery(c.env.query),
    web: c.env.web,
    contentType: c.req.raw.headers.get("content-type"),
    uploadId: null,
    owner: null,
  };
  c.set("rq", rq);
  if (c.req.method === "OPTIONS") return noContent();
  await withSlot(() => next());
});

// 503 when shared storage is unreachable. server.py dropped the connection on any other unhandled
// exception; this answers 500 instead.
app.onError((exc, c) => {
  if (SHARED && exc instanceof blobstore.BlobStoreError) {
    console.log(`Shared storage error on ${c.req.method} ${c.env.path}: ${exc.message}`);
    return reply(503, { error: "Shared job storage is unavailable; retry shortly" });
  }
  console.log(`HTTP request error: ${exc instanceof Error ? exc.stack : exc}`);
  return reply(500, { error: "Internal server error" });
});

// Every POST and DELETE, GET job and configuration routes, and with REQUIRE_KEY_EVERYWHERE every
// route but /healthz and the API reference (GET / and /openapi.json), require the key (open when
// AUTH_REQUIRED is false).
app.use("*", async (c, next) => {
  const rq = c.get("rq");
  const method = c.req.method;
  const publicDocs = method === "GET" && (rq.path === "/" || rq.path === "/openapi.json");
  const keyed = REQUIRE_KEY_EVERYWHERE
    ? rq.path !== "/healthz" && !publicDocs
    : method === "POST" ||
      method === "DELETE" ||
      (method === "GET" && (rq.path.startsWith("/v1/jobs") || rq.path.startsWith("/v2/configurations")));
  if (keyed) {
    const owner = await authenticate(rq);
    if (owner instanceof Response) return owner;
    rq.owner = owner;
  }
  await next();
});

// POST: resolve ?upload=<id> into the request body.
app.use("*", async (c, next) => {
  if (c.req.method !== "POST") return next();
  const rq = c.get("rq");
  const uploadIds = rq.query.get("upload");
  rq.query.delete("upload");
  if (uploadIds === undefined) return next();
  if (!SHARED) return reply(400, { error: "Direct uploads need a shared Blob store; send the file as the request body" });
  if (uploadIds.length !== 1 || !/^[a-f0-9]{32}$/.test(uploadIds[0])) {
    return reply(400, { error: "upload must be one 32-hex upload ID from POST /v2/uploads" });
  }
  rq.uploadId = uploadIds[0];
  if (!rq.contentType) {
    // Some runtimes (Executor apps) drop Content-Type from a POST without a body; use the type
    // the client gave the Blob store when it uploaded the file.
    const blob = await blobstore.openBlob(`uploads/${rq.uploadId}`);
    if (blob) {
      await blob.stream.cancel().catch(() => {});
      rq.contentType = blob.contentType;
    }
  }
  try {
    await next();
  } finally {
    try {
      await blobstore.deleteBlobs([`uploads/${rq.uploadId}`]);
    } catch (exc) {
      console.log(`Could not delete consumed upload ${rq.uploadId}: ${excStr(exc)}`);
    }
  }
});

// ---- Public GET routes

function health(): Response {
  if (!isWorkerAlive()) return reply(503, { status: "unavailable" });
  return reply(200, {
    status: "ok",
    slicer: "OrcaSlicer",
    version: "2.5.0",
    api_version: API_VERSION,
    auth_required: AUTH_REQUIRED,
    openapi_url: "/openapi.json",
    limits: LIMITS,
    capabilities: {
      stl: true,
      threemf: true,
      multi_filament: true,
      multi_plate: true,
      preserve_xy: true,
      staged_meshes: true,
      mesh_repair: true,
      mesh_auto_orient: true,
      mesh_inspect: true,
      shared_storage: SHARED,
      direct_uploads: SHARED,
      profiles_count: CATALOG.profiles.size,
      vendors_count: Object.keys(CATALOG.vendors).length,
    },
  });
}

app.get("/healthz", () => health());
// The Scalar API reference, pinned, reading this server's /openapi.json and trying requests against it.
const DOCS_HTML = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>Orca API</title>
  </head>
  <body>
    <div id="app"></div>
    <script src="https://cdn.jsdelivr.net/npm/@scalar/api-reference@1.89.0"></script>
    <script>
      Scalar.createApiReference("#app", {
        url: "/openapi.json",
        servers: [{ url: location.origin }],
        darkMode: true,
        hideDarkModeToggle: true,
        hideClientButton: true,
        showDeveloperTools: "never",
        agent: { disabled: true },
      });
    </script>
  </body>
</html>
`;

// The home page is the API reference, unless STATIC_DIR serves a web app there.
app.get("/", (c) =>
  STATIC_DIR === null
    ? new Response(DOCS_HTML, { headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "public, max-age=300" } })
    : notFound(c)
);

/** The OpenAPI document, with API_DOCS_NOTICE first; with REQUIRE_KEY_EVERYWHERE, only /healthz keeps its public `security: []`. */
function openapi(): PyDict {
  const doc = loads(readFileSync(join(ROOT, "openapi.json"), "utf-8"), { ordered: true }) as PyDict;
  if (API_DOCS_NOTICE) {
    const info = doc.entries.find(([k]) => k === "info")?.[1] as PyDict;
    const description = info.entries.find(([k]) => k === "description");
    if (description) description[1] = `${API_DOCS_NOTICE}\n\n${description[1]}`;
  }
  if (!REQUIRE_KEY_EVERYWHERE) return doc;
  const paths = doc.entries.find(([k]) => k === "paths")?.[1] as PyDict;
  for (const [path, item] of paths.entries) {
    if (path === "/healthz") continue;
    for (const [, operation] of (item as PyDict).entries) {
      const op = operation as PyDict;
      op.entries.splice(0, op.entries.length, ...op.entries.filter(([k]) => k !== "security"));
    }
  }
  return doc;
}

app.get("/openapi.json", () => reply(200, openapi()));

app.get("/v1/presets", () => reply(200, { presets: [PRESET], limits: LIMITS }));

app.get("/v2/profiles/vendors", () => reply(200, { vendors: CATALOG.listVendors(), provenance: CATALOG.provenance }));

app.get("/v2/profiles/detail", (c) => {
  const rq = c.get("rq");
  const vendor = first(rq, "vendor", "");
  const kind = first(rq, "kind", "");
  const name = first(rq, "name", "");
  if (!vendor || !["machine", "process", "filament"].includes(kind) || !name) {
    return reply(400, { error: "vendor, kind (machine|process|filament), and name are required" });
  }
  return catalogCall(() => CATALOG.getProfileDetail(vendor, kind, name));
});

app.get("/v2/profiles/compatible", (c) => {
  const rq = c.get("rq");
  const vendor = first(rq, "vendor", "");
  const machine = first(rq, "machine", "");
  if (!vendor || !machine) return reply(400, { error: "vendor and machine are required" });
  return catalogCall(() => CATALOG.getCompatibleProfiles(vendor, machine));
});

function catalogCall(fn: () => Dict): Response {
  try {
    return reply(200, fn());
  } catch (exc) {
    if (exc instanceof ValueError) return reply(422, { error: excStr(exc) });
    if (exc instanceof Error && "pyType" in exc && exc.pyType === "KeyError") return reply(404, { error: excStr(exc) });
    throw exc;
  }
}

app.get("/v2/assets/:vendor{[A-Za-z0-9_.-]+}/:filename{[A-Za-z0-9_.-]+}", (c) => {
  const assetsRoot = resolve(ROOT, "assets");
  const candidate = resolve(assetsRoot, c.req.param("vendor"), c.req.param("filename"));
  if (!candidate.startsWith(assetsRoot + "/") || !isFile(candidate)) return reply(404, { error: "Asset not found" });
  const ext = extname(candidate).toLowerCase();
  const ctype =
    ext === ".stl" ? "model/stl" : ext === ".svg" ? "image/svg+xml" : ext === ".png" ? "image/png" : "application/octet-stream";
  const data = readFileSync(candidate);
  return replyBytes(200, data, data.length, ctype);
});

app.get("/v2/profiles", (c) => {
  const rq = c.get("rq");
  const kind = first(rq, "kind", "") || null;
  const vendor = first(rq, "vendor", "") || null;
  const q = first(rq, "q", "") || null;
  const instRaw = lower(first(rq, "instantiable", "false"));
  const instantiableOnly = ["1", "true", "yes"].includes(instRaw);
  try {
    const offset = parseIntStr(first(rq, "offset", "0"));
    const limit = parseIntStr(first(rq, "limit", "50"));
    return reply(200, CATALOG.searchProfiles({ kind, vendor, q, instantiableOnly, offset, limit }));
  } catch (exc) {
    if (exc instanceof ValueError) return reply(400, { error: excStr(exc) });
    throw exc;
  }
});

let settingsBody: Response | null = null;
app.get("/v2/settings", () => {
  settingsBody ??= reply(200, CATALOG.settingsDoc);
  return settingsBody.clone();
});

// ---- Keyed GET routes

app.get("/v2/configurations/:id{[a-f0-9]{64}}", async (c) => {
  await LOCK.run(expire);
  const cfg = await findConfig(configKey(c.get("rq").owner, c.req.param("id")));
  if (!cfg) return reply(404, { error: "Configuration not found or expired" });
  return reply(200, cfg);
});

app.get("/v1/jobs", async (c) => {
  const owner = c.get("rq").owner;
  await LOCK.run(expire);
  const items = (await allJobs()).filter((j) => jobOwner(j) === owner).sort((a, b) => Number(b.created_at ?? 0) - Number(a.created_at ?? 0));
  const brief = items.map((j) => ({
    id: j.id,
    status: j.status,
    preset: j.preset ?? null,
    configuration_id: j.configuration_id ?? null,
    created_at: j.created_at ?? null,
    finished_at: j.finished_at ?? null,
    summary: j.summary ?? null,
    error: j.error ?? null,
  }));
  return reply(200, { jobs: brief });
});

async function jobOutput(c: Context<Env>, sub: string | null): Promise<Response> {
  const rq = c.get("rq");
  await LOCK.run(expire);
  const job = await findJob(c.req.param("id")!);
  if (!job || jobOwner(job) !== rq.owner) return reply(404, { error: "Job not found or expired" });
  if (!sub) return reply(200, publicJob(job));
  if (job.status !== "succeeded") return reply(409, { error: "Job has not succeeded", status: job.status });

  let output;
  let ctype: string;
  let fname: string;
  if (sub === "3mf") {
    output = await openOutput(job.id, "output.3mf");
    if (!output) return reply(404, { error: "Sliced 3MF not available for this job" });
    ctype = "model/3mf";
    fname = `${job.id}.3mf`;
  } else {
    let plateNum: number | bigint;
    try {
      plateNum = parseIntStr(first(rq, "plate", "1"));
    } catch {
      return reply(400, { error: "Invalid plate index" });
    }
    output = (plateNum === 1 && (await openOutput(job.id, "output.gcode"))) || (await openOutput(job.id, `plate_${plateNum}.gcode`));
    if (!output) return reply(404, { error: `Plate ${plateNum} G-code not found` });
    ctype = "text/x.gcode";
    fname = plateNum > 1 ? `${job.id}_plate_${plateNum}.gcode` : `${job.id}.gcode`;
  }
  return replyBytes(200, output.body, output.length, ctype, fname);
}

app.get("/v1/jobs/:id{[a-f0-9]{32}}", (c) => jobOutput(c, null));
app.get("/v1/jobs/:id{[a-f0-9]{32}}/:sub{gcode|3mf}", (c) => jobOutput(c, c.req.param("sub")));

// ---- DELETE

app.delete("/v2/configurations/:id{[a-f0-9]{64}}", async (c) => {
  const id = configKey(c.get("rq").owner, c.req.param("id"));
  await LOCK.run(expire);
  if (!(await findConfig(id))) return reply(404, { error: "Configuration not found or expired" });
  await LOCK.run(() => deleteConfig(id));
  return noContent();
});

app.delete("/v1/jobs/:id{[a-f0-9]{32}}", async (c) => {
  await LOCK.run(expire);
  const job = await findJob(c.req.param("id"));
  if (!job || jobOwner(job) !== c.get("rq").owner) return reply(404, { error: "Job not found or expired" });
  if (job.status !== "succeeded" && job.status !== "failed") {
    return reply(409, { error: "Only terminal jobs can be deleted", status: job.status });
  }
  await LOCK.run(() => deleteJob(job.id));
  return noContent();
});

// ---- POST

app.post("/v2/uploads", async () => {
  if (!SHARED) return reply(404, { error: "Direct uploads need a shared Blob store; send the file as the request body" });
  const key = randomUUID().replaceAll("-", "");
  const expiresAt = now() + UPLOAD_SLOT_SECONDS;
  const slot = await blobstore.clientUpload(`uploads/${key}`, MAX_INPUT, expiresAt);
  return reply(201, { id: key, ...slot, max_bytes: MAX_INPUT, expires_at: new PyFloat(expiresAt) });
});

async function configurationPost(rq: Rq, persist: boolean): Promise<Response> {
  if (mediaType(rq) !== "application/json") return reply(415, { error: "Content-Type must be application/json" });
  let raw: Uint8Array;
  try {
    raw = await readBodyBytes(rq, MAX_CONFIG_REQUEST_BYTES, 30.0);
  } catch (exc) {
    if (exc instanceof OverflowError) return reply(413, { error: "Configuration JSON must be 1 byte to 1 MiB" });
    if (exc instanceof ValueError) return reply(400, { error: excStr(exc) });
    throw exc;
  }
  let payload: unknown;
  try {
    payload = decodeJson(raw);
  } catch (exc) {
    if (exc instanceof ValueError) return reply(422, { error: `Invalid JSON: ${excStr(exc)}`, stage: "static", issues: [] });
    throw exc;
  }

  const [resolved, issues] = CATALOG.resolveConfiguration(payload);
  if (issues.length || resolved === null) {
    return reply(422, {
      error: issues.length ? issues[0].message : "Invalid configuration",
      stage: "static",
      issues,
    });
  }
  if (!persist) return reply(200, resolved);

  await LOCK.run(expire);
  const existing = await findConfig(configKey(rq.owner, resolved.id));
  if (existing) return reply(201, existing);
  let handles = await configHandles();
  return LOCK.run(async () => {
    if (!SHARED) handles = await configHandles();
    const own = [...handles].filter(([key]) => configOwner(key) === rq.owner);
    if (own.length >= MAX_CONFIG_HANDLES || handles.size >= MAX_CONFIG_HANDLES_TOTAL) {
      // Evict the caller's oldest configuration handle when no key is configured, else 429.
      if (!AUTH_REQUIRED && own.length) {
        let oldest = own[0];
        for (const entry of own) if (entry[1] < oldest[1]) oldest = entry;
        await deleteConfig(oldest[0]);
      } else {
        return reply(429, { error: "Configuration handle capacity reached" });
      }
    }
    const t = now();
    const record = { ...resolved, created_at: new PyFloat(t), expires_at: new PyFloat(t + TTL) };
    await saveConfig(record, rq.owner);
    return reply(201, record);
  });
}

app.post("/v2/profiles/resolve", (c) => configurationPost(c.get("rq"), false));
app.post("/v2/configurations", (c) => configurationPost(c.get("rq"), true));

async function stagedMeshPost(rq: Rq): Promise<Response> {
  const ctype = mediaType(rq);
  if (ctype !== "model/stl" && ctype !== "application/octet-stream") {
    return reply(415, { error: "Send raw STL as model/stl or application/octet-stream" });
  }
  let raw: Uint8Array;
  try {
    raw = await readBodyBytes(rq, MAX_INPUT, 45.0);
  } catch (exc) {
    if (exc instanceof OverflowError) return reply(413, { error: excStr(exc) });
    if (exc instanceof ValueError) return reply(400, { error: excStr(exc) });
    throw exc;
  }

  const sha = createHash("sha256").update(raw).digest("hex");
  const target = join(MESHES_DIR, `${sha}.stl`);
  const dedup = isFile(target);
  const tmpPath = join(MESHES_DIR, `.tmp-${randomUUID().replaceAll("-", "")}.stl`);
  let dims: PyFloat[];
  try {
    if (!dedup) {
      writeFileSync(tmpPath, raw);
      dims = validateStl(tmpPath, [1000.0, 1000.0, 1000.0], false);
      renameSync(tmpPath, target);
    } else {
      const t = new Date();
      utimesSync(target, t, t);
      dims = validateStl(target, [1000.0, 1000.0, 1000.0], false);
    }
  } catch (exc) {
    rmSync(tmpPath, { force: true });
    return reply(422, { error: excStr(exc) });
  }
  if (SHARED) await blobstore.putFile(`meshes/${sha}.stl`, target, "model/stl");

  await LOCK.run(pruneStagedMeshes);

  return reply(201, { mesh_id: sha, format: "stl", size_bytes: raw.length, dimensions_mm: dims, deduplicated: dedup });
}

app.post("/v2/meshes", (c) => stagedMeshPost(c.get("rq")));

async function meshPost(rq: Rq, action: string): Promise<Response> {
  const ctype = mediaType(rq);
  if (ctype !== "model/stl" && ctype !== "application/octet-stream") {
    return reply(415, { error: "Send raw STL as model/stl or application/octet-stream" });
  }
  let data: Uint8Array;
  try {
    data = await readBodyBytes(rq, MAX_STL_V1, 30.0);
  } catch (exc) {
    if (exc instanceof OverflowError) return reply(413, { error: "STL body must be 1 byte to 20 MiB" });
    if (exc instanceof ValueError) return reply(400, { error: excStr(exc) });
    throw exc;
  }
  let result: Uint8Array | Dict;
  let outType: string;
  try {
    [result, outType] = await runMeshUtility(action, data);
  } catch (exc) {
    return reply(422, { error: excStr(exc) });
  }
  if (!(result instanceof Uint8Array)) return reply(200, result);
  return replyBytes(200, result, result.length, outType);
}

app.post("/v2/mesh/repair", (c) => meshPost(c.get("rq"), "repair"));
app.post("/v2/mesh/auto-orient", (c) => meshPost(c.get("rq"), "auto-orient"));
app.post("/v2/mesh/inspect", (c) => meshPost(c.get("rq"), "inspect"));

function sameQuery(query: Map<string, string[]>, expected: Record<string, string[]>): boolean {
  const keys = Object.keys(expected);
  if (query.size !== keys.length) return false;
  return keys.every((k) => {
    const values = query.get(k);
    return values !== undefined && values.length === expected[k].length && values.every((v, i) => v === expected[k][i]);
  });
}

async function jobPost(rq: Rq, version: 1 | 2): Promise<Response> {
  if (!isWorkerAlive()) return reply(503, { error: "Job worker unavailable" });

  let configSnapshot: Dict | null = null;
  let configId: string | null = null;
  let presetId: string | null = null;
  let buildVolume: Json[];
  let preserveXy: boolean;
  let maxBody: number;

  if (version === 1) {
    if (!sameQuery(rq.query, { preset: [PRESET.id] })) {
      return reply(400, { error: "Exactly one supported preset query parameter is required" });
    }
    presetId = PRESET.id;
    buildVolume = PRESET.build_volume_mm;
    preserveXy = false;
    maxBody = MAX_STL_V1;
  } else {
    const cfgIds = rq.query.get("configuration") ?? [];
    if (cfgIds.length !== 1 || !/^[a-f0-9]{64}$/.test(cfgIds[0])) {
      return reply(400, { error: "Exactly one 64-hex configuration query parameter is required" });
    }
    configId = cfgIds[0];
    await LOCK.run(expire);
    configSnapshot = await findConfig(configKey(rq.owner, configId));
    if (!configSnapshot) return reply(404, { error: "Configuration not found or expired" });
    buildVolume = configSnapshot.build_volume_mm;
    preserveXy = configSnapshot.placement === "preserve_xy";
    maxBody = MAX_INPUT;
  }

  const ctype = mediaType(rq);
  const isJson = ctype === "application/json";
  let is3mf = ["model/3mf", "application/vnd.ms-package.3dmanufacturing-3dmodel+xml", "application/zip"].includes(ctype);
  let isStl = ctype === "model/stl" || ctype === "application/octet-stream";
  if (version === 1 && !isStl) return reply(415, { error: "Send raw STL as model/stl or application/octet-stream" });
  if (version === 2 && !(isStl || is3mf || isJson)) {
    return reply(415, { error: "Send raw STL (model/stl), 3MF (model/3mf), or staged mesh JSON (application/json)" });
  }

  if (header(rq, "transfer-encoding")) return reply(400, { error: "Transfer-Encoding is not supported" });
  let length: number;
  try {
    length = contentLength(rq);
  } catch {
    return reply(400, { error: "Invalid Content-Length" });
  }
  let uploaded: Uint8Array | null = null;
  if (rq.uploadId && !isJson) {
    try {
      uploaded = await readUpload(rq, maxBody);
      length = uploaded.length;
    } catch (exc) {
      if (exc instanceof OverflowError) length = maxBody + 1;
      else if (exc instanceof ValueError) return reply(400, { error: excStr(exc) });
      else throw exc;
    }
  }
  if (!(0 < length && length <= maxBody)) {
    const limitMb = Math.floor(maxBody / (1024 * 1024));
    return reply(413, { error: `Model body must be 1 byte to ${limitMb} MiB` });
  }

  let stagedObjects: Json[] | null = null;
  if (isJson) {
    let payload: Json;
    try {
      payload = decodeJson(await readBodyBytes(rq, Math.min(maxBody, 512 * 1024)));
    } catch (exc) {
      if (exc instanceof ValueError || exc instanceof OverflowError) {
        return reply(400, { error: `Invalid JSON job request: ${excStr(exc)}` });
      }
      throw exc;
    }
    if (!isDict(payload)) throw new TypeError(`'${Array.isArray(payload) ? "list" : typeof payload}' object has no attribute 'get'`);
    const objs = Object.hasOwn(payload, "objects") ? payload.objects : null;
    if (!Array.isArray(objs) || !objs.length) {
      return reply(400, { error: "JSON job request requires a non-empty objects array" });
    }
    for (const obj of objs) {
      const mid = isDict(obj) && Object.hasOwn(obj, "mesh_id") ? obj.mesh_id : null;
      if (typeof mid !== "string" || !/^[a-f0-9]{64}$/.test(mid)) {
        return reply(400, { error: "Each object requires a 64-hex mesh_id" });
      }
      const mpath = join(MESHES_DIR, `${mid}.stl`);
      if (!isFile(mpath) && !(SHARED && (await blobstore.download(`meshes/${mid}.stl`, mpath)))) {
        return reply(404, { error: `Staged mesh ${mid} not found`, missing_mesh_id: mid });
      }
      try {
        const t = new Date();
        utimesSync(mpath, t, t);
      } catch {
        // OSError
      }
    }
    stagedObjects = objs;
    // A single object with no per-object overrides and the default filament slices as a binary
    // STL; anything else is assembled into a 3MF.
    const firstObj = stagedObjects[0];
    const filamentIndex = Object.hasOwn(firstObj, "filament_index") ? firstObj.filament_index : null;
    const useStaged3mf =
      stagedObjects.length > 1 ||
      BigInt(pyInt(truthy(filamentIndex) ? filamentIndex : 0)) !== 0n ||
      truthy(Object.hasOwn(firstObj, "overrides") ? firstObj.overrides : null);
    is3mf = useStaged3mf;
    isStl = !useStaged3mf;
  }

  let retained = await allJobs();
  const admitted = await LOCK.run(async (): Promise<Response | { job: Job; key: string; directory: string }> => {
    await expire();
    // Per-key limits, then the caps across all keys.
    const pending = [...JOBS.values()].filter((j) => ["queued", "running", "uploading"].includes(j.status));
    if (pending.filter((j) => jobOwner(j) === rq.owner).length >= MAX_PENDING || pending.length >= MAX_PENDING_TOTAL) {
      return reply(429, { error: "Queue capacity reached; retry shortly" });
    }
    if (!SHARED) retained = [...JOBS.values()];
    const own = retained.filter((j) => jobOwner(j) === rq.owner);
    if (own.length >= MAX_RETAINED || retained.length >= MAX_RETAINED_TOTAL) {
      // Keyless callers (no-auth mode or the browser's /api) auto-evict the oldest terminal job so
      // users never hit dead capacity. With a key configured, browser requests only evict browser
      // jobs, never an API client's results.
      const terminalJobs = own.filter(
        (j) => (j.status === "succeeded" || j.status === "failed") && (!AUTH_REQUIRED || truthy(j.web)),
      );
      if ((!AUTH_REQUIRED || rq.web) && terminalJobs.length) {
        let oldest = terminalJobs[0];
        for (const j of terminalJobs) if (Number(j.created_at ?? 0) < Number(oldest.created_at ?? 0)) oldest = j;
        await deleteJob(oldest.id);
      } else {
        return reply(429, { error: "Retained job capacity reached; delete terminal jobs or retry later" });
      }
    }
    const lowOnDisk = () => {
      const fsStat = statfsSync(DATA);
      return fsStat.bavail * fsStat.bsize < 256 * 1024 * 1024;
    };
    if (lowOnDisk()) dropLocalOutputs();
    if (lowOnDisk()) return reply(503, { error: "Insufficient job storage" });

    const key = randomUUID().replaceAll("-", "");
    const t = now();
    const job: Job = {
      id: key,
      status: "uploading",
      preset: presetId,
      configuration_id: configId,
      configuration: configSnapshot,
      input_format: is3mf ? "3mf" : "stl",
      web: rq.web,
      ...(rq.owner ? { owner: rq.owner } : {}),
      created_at: new PyFloat(t),
      expires_at: new PyFloat(t + TTL),
      status_url: `/v1/jobs/${key}`,
      output_url: `/v1/jobs/${key}/gcode`,
    };
    const directory = join(DATA, key);
    mkdirSync(directory);
    try {
      await saveJob(job);
    } catch (exc) {
      rmSync(directory, { recursive: true, force: true });
      throw exc;
    }
    return { job, key, directory };
  });
  if (admitted instanceof Response) return admitted;
  let { job } = admitted;
  const { key, directory } = admitted;

  const inputPath = join(directory, is3mf ? "input.3mf" : "input.stl");
  try {
    let modelSha: string;
    if (stagedObjects !== null) {
      if (is3mf) assemble3mfFromStagedMeshes(stagedObjects, MESHES_DIR, CATALOG.restrictedKeys, inputPath);
      else writeTransformedStl(join(MESHES_DIR, `${stagedObjects[0].mesh_id}.stl`), stagedObjects[0], inputPath);
      modelSha = createHash("sha256").update(readFileSync(inputPath)).digest("hex");
    } else if (uploaded !== null) {
      writeFileSync(inputPath, uploaded);
      modelSha = createHash("sha256").update(uploaded).digest("hex");
    } else {
      const hasher = createHash("sha256");
      const fd = openSync(inputPath, "w");
      try {
        await readStream(rq, length, 45, "Upload exceeded 45 second deadline", (chunk) => {
          hasher.update(chunk);
          writeSync(fd, chunk);
        });
      } finally {
        closeSync(fd);
      }
      modelSha = hasher.digest("hex");
    }
    const dimensions = is3mf ? validate3mf(inputPath) : validateStl(inputPath, buildVolume, preserveXy);
    await LOCK.run(async () => {
      const queued: Job = { ...job, status: "queued", model_sha256: modelSha };
      if (dimensions !== null) queued.model_dimensions_mm = dimensions;
      await saveJob(queued);
      job = queued;
    });
  } catch (exc) {
    if (exc instanceof Error && exc.name === "SQLiteError") throw exc;
    await LOCK.run(() => deleteJob(key));
    return reply(422, { error: exc instanceof ValueError ? excStr(exc) : "Upload failed or exceeded deadline" });
  }
  return reply(202, publicJob(job));
}

app.post("/v1/jobs", (c) => {
  if (!DIRECT_API) {
    return reply(403, { error: "Fixed-preset uploads are disabled on this deployment; use /v2/configurations and /v2/jobs" });
  }
  return jobPost(c.get("rq"), 1);
});
app.post("/v2/jobs", (c) => jobPost(c.get("rq"), 2));

// ---- Fallbacks

function notFound(c: Context<Env>): Response {
  if (c.req.method === "GET" && STATIC_DIR) {
    const served = serveStatic(c.get("rq").path);
    if (served) return served;
  }
  return reply(404, { error: "Not found" });
}

app.notFound((c) => notFound(c));

// ---------------------------------------------------------------------------------------------
// Entry: what BaseHTTPRequestHandler did before dispatching to do_GET/do_POST/do_DELETE.

const HTML_ERROR = (code: number, message: string, explain: string) => `<!DOCTYPE HTML>
<html lang="en">
    <head>
        <meta charset="utf-8">
        <title>Error response</title>
    </head>
    <body>
        <h1>Error response</h1>
        <p>Error code: ${code}</p>
        <p>Message: ${message}.</p>
        <p>Error code explanation: ${code} - ${explain}.</p>
    </body>
</html>
`;

function htmlEscape(s: string): string {
  return s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

const OPEN_WEB_API_PREFIX = "/api/";

export async function handle(req: Request, openWebApi: boolean): Promise<Response> {
  const url = req.url;
  const pathStart = url.indexOf("/", url.indexOf("//") + 2);
  let target = pathStart === -1 ? "/" : url.slice(pathStart);
  if (!target.startsWith("/") || target.startsWith("//")) return reply(400, { error: "Use an origin-relative request path" });
  let web = false;
  if (openWebApi && !REQUIRE_KEY_EVERYWHERE && target.startsWith(OPEN_WEB_API_PREFIX)) {
    target = target.slice("/api".length);
    web = true;
  }
  if (!["GET", "POST", "DELETE", "OPTIONS"].includes(req.method)) {
    const body = new TextEncoder().encode(
      HTML_ERROR(501, htmlEscape(`Unsupported method ('${req.method}')`), "Server does not support this operation"),
    );
    return new Response(body, {
      status: 501,
      headers: { Connection: "close", "Content-Type": "text/html;charset=utf-8", "Content-Length": String(body.length) },
    });
  }
  const hash = target.indexOf("#");
  if (hash !== -1) target = target.slice(0, hash);
  const q = target.indexOf("?");
  const path = q === -1 ? target : target.slice(0, q);
  const query = q === -1 ? "" : target.slice(q + 1);
  const local = (r: Request) => Promise.resolve(app.fetch(r, { path, query, web }));
  if (DISPATCH_URL && req.method === "POST" && path === "/v2/jobs") {
    return req.headers.has(RUN_HEADER) ? run(req, local) : dispatch(req, url.slice(pathStart), local);
  }
  return local(req);
}
