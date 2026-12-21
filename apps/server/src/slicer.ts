// Native OrcaSlicer invocations: slicing jobs, mesh utilities, warm-up, and the job worker.

import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  closeSync,
  copyFileSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { BlobStoreError } from "./blobstore.ts";
import { CATALOG, DATA, LOG_TAIL_BYTES, MAX_OUTPUT, ORCA_BIN, ROOT, SLICE_WORKERS, TIMEOUT, monotonic, now } from "./config.ts";
import {
  PyFloat,
  RuntimeError,
  ValueError,
  canonicalSha256,
  decodeUtf8Replace,
  dumps,
  excStr,
  formatFixed,
  loads,
  pyRound,
  strip,
  truthy,
} from "./py.ts";
import { JOBS, LOCK, SHARED, type Job, type Owner, cleanWorkspace, jobOwner, expire, isFile, saveJob, sweepShared, uploadOutputs } from "./store.ts";
import { extractEntry, readZip } from "./zip.ts";

type Json = any; // eslint-disable-line @typescript-eslint/no-explicit-any
type Dict = Record<string, Json>;

const PRLIMIT = Bun.which("prlimit");

const TEMP_CHARS = "abcdefghijklmnopqrstuvwxyz0123456789_";

/** tempfile.mkdtemp(prefix=..., dir="/tmp"): eight random characters from Python's alphabet. */
function mkdtemp(prefix: string): string {
  for (;;) {
    const bytes = crypto.getRandomValues(new Uint8Array(8));
    const name = Array.from(bytes, (b) => TEMP_CHARS[b % TEMP_CHARS.length]).join("");
    const path = `/tmp/${prefix}${name}`;
    try {
      mkdirSync(path, { mode: 0o700 });
      return path;
    } catch (exc) {
      if ((exc as NodeJS.ErrnoException).code !== "EEXIST") throw exc;
    }
  }
}

/** Run OrcaSlicer in its own session with a clean environment; returns [rc, log tail, truncated]. */
export async function runOrca(command: string[], cwd: string, timeout = TIMEOUT): Promise<[number, string, boolean]> {
  const home = join(cwd, "home");
  mkdirSync(home, { recursive: true });
  const environment = {
    PATH: "/usr/bin:/bin",
    HOME: home,
    LC_ALL: "C",
    OMP_NUM_THREADS: process.env.OMP_NUM_THREADS ?? "2",
  };
  const logPath = join(cwd, "native.log");
  const log = openSync(logPath, "w");
  let rc: number;
  try {
    const child = spawn(command[0], command.slice(1), {
      cwd,
      env: environment,
      stdio: ["inherit", log, log],
      detached: true,
    });
    const killGroup = () => {
      try {
        if (child.pid) process.kill(-child.pid, "SIGKILL");
      } catch {
        // ProcessLookupError
      }
    };
    let timedOut = false;
    rc = await new Promise<number>((resolve, reject) => {
      const timer = setTimeout(() => {
        timedOut = true;
        killGroup();
      }, timeout * 1000);
      child.once("error", (err) => {
        clearTimeout(timer);
        reject(err);
      });
      child.once("exit", (code, signal) => {
        clearTimeout(timer);
        resolve(code ?? -(signalNumber(signal) ?? 0));
      });
    });
    killGroup();
    if (timedOut) throw new RuntimeError(`OrcaSlicer exceeded ${timeout} second runtime limit`);
  } finally {
    closeSync(log);
  }

  const raw = isFile(logPath) ? new Uint8Array(readFileSync(logPath)) : new Uint8Array();
  const truncated = raw.length > LOG_TAIL_BYTES;
  const tail = decodeUtf8Replace(raw.subarray(Math.max(0, raw.length - LOG_TAIL_BYTES)));
  return [rc, tail, truncated];
}

const SIGNALS: Record<string, number> = { SIGHUP: 1, SIGINT: 2, SIGQUIT: 3, SIGILL: 4, SIGTRAP: 5, SIGABRT: 6, SIGBUS: 7, SIGFPE: 8, SIGKILL: 9, SIGSEGV: 11, SIGPIPE: 13, SIGALRM: 14, SIGTERM: 15, SIGXCPU: 24, SIGXFSZ: 25 };

function signalNumber(signal: string | null): number | null {
  return signal ? (SIGNALS[signal] ?? null) : null;
}

function readSlice(path: string, start: number, length: number): Uint8Array {
  const fd = openSync(path, "r");
  try {
    const buf = new Uint8Array(length);
    const n = readSync(fd, buf, 0, length, start);
    return buf.subarray(0, n);
  } finally {
    closeSync(fd);
  }
}

const GCODE_PATTERNS: [string, RegExp][] = [
  ["estimated_print_time", /(?:total estimated time: |estimated printing time \(normal mode\) = )([^;\n]+)/],
  ["filament_used_grams", /(?<=^|\n); (?:total )?filament used \[g\] = ([^\n]+)(?=\n|$)/],
  ["filament_used_mm", /(?<=^|\n); (?:total )?filament used \[mm\] = ([^\n]+)(?=\n|$)/],
  ["filament_used_cm3", /(?<=^|\n); (?:total )?filament used \[cm3\] = ([^\n]+)(?=\n|$)/],
  ["filament_cost", /(?<=^|\n); (?:total )?filament cost = ([^\n]+)(?=\n|$)/],
  ["layer_count", /(?<=^|\n); (?:total layer number|total layers count)[:=] ?([^\n]+)(?=\n|$)/],
];

function inspectGcodeHeaderFooter(gcodePath: string): Dict {
  const size = statSync(gcodePath).size;
  const head = decodeUtf8Replace(readSlice(gcodePath, 0, 65536));
  const tail = decodeUtf8Replace(readSlice(gcodePath, Math.max(0, size - 65536), 65536));
  const combined = head + "\n" + tail;
  const info: Dict = {};
  for (const [key, pattern] of GCODE_PATTERNS) {
    const match = pattern.exec(combined);
    if (match) info[key] = strip(match[1]);
  }
  return info;
}

function readJson(path: string): Json | undefined {
  try {
    return loads(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(readFileSync(path)));
  } catch {
    return undefined;
  }
}

export async function sliceJob(job: Job): Promise<[Dict, Dict, Dict[]]> {
  const retained = join(DATA, job.id);
  const work = mkdtemp(`orca-work-${job.id.slice(0, 8)}-`);
  try {
    const inputFormat = job.input_format ?? "stl";
    const inputName = inputFormat === "3mf" ? "input.3mf" : "input.stl";
    copyFileSync(join(retained, inputName), join(work, inputName));

    const cfg = job.configuration;
    let settingsArg: string;
    let filamentsArg: string;
    let bedType: string;
    let placement: string;
    if (truthy(cfg)) {
      const resolved = cfg.resolved;
      const procPath = join(work, "process.json");
      const printerPath = join(work, "printer.json");
      writeFileSync(procPath, dumps(resolved.process, { indent: 2 }));
      writeFileSync(printerPath, dumps(resolved.printer, { indent: 2 }));

      const filamentsList: Dict[] = truthy(resolved.filaments) ? resolved.filaments : [resolved.filament];
      const filPaths = filamentsList.map((fdata, idx) => {
        const fp = join(work, `filament_${idx}.json`);
        writeFileSync(fp, dumps(fdata, { indent: 2 }));
        return fp;
      });
      settingsArg = `${procPath};${printerPath}`;
      filamentsArg = filPaths.join(";");
      bedType = resolved.bed_type;
      placement = Object.hasOwn(cfg, "placement") ? cfg.placement : "arrange";
    } else {
      settingsArg = `${ROOT}/presets/process.json;${ROOT}/presets/printer.json`;
      filamentsArg = `${ROOT}/presets/filament.json`;
      bedType = "Textured PEI Plate";
      placement = "arrange";
    }

    const effectivePath = join(work, "effective.json");
    const orcaArgs = [ORCA_BIN, "--load-settings", settingsArg, "--load-filaments", filamentsArg, "--curr-bed-type", bedType];
    if (placement === "preserve_xy") orcaArgs.push("--arrange", "0", "--orient", "0");
    else orcaArgs.push("--arrange", "1");
    orcaArgs.push(
      "--slice",
      "0",
      "--export-statistics",
      "--export-settings",
      effectivePath,
      "--export-3mf",
      "output.3mf",
      "--outputdir",
      work,
      join(work, inputName),
    );
    const command = PRLIMIT
      ? [PRLIMIT, `--fsize=${MAX_OUTPUT}`, `--cpu=${TIMEOUT}`, "--core=0", "--", ...orcaArgs]
      : orcaArgs;

    const started = monotonic();
    const [rc, logTail, logTruncated] = await runOrca(command, work, TIMEOUT);
    const duration = pyRound(monotonic() - started, 3);

    const resultJson = join(work, "result.json");
    let nativeResult: Json = null;
    if (isFile(resultJson)) nativeResult = readJson(resultJson) ?? null;

    let exportedSettings: Dict = {};
    if (isFile(effectivePath)) exportedSettings = readJson(effectivePath) ?? {};

    const nativeStatistics: Dict = {};
    const statFiles = readdirSync(work)
      .filter((name) => name.startsWith("plate_") && name.endsWith(".statistics.json"))
      .sort();
    for (const name of statFiles) {
      const st = readJson(join(work, name));
      if (st === undefined) continue;
      const stem = name.slice(0, -".json".length);
      nativeStatistics[stem.replace(".statistics", "")] = st && typeof st === "object" && Object.hasOwn(st, "summary") ? st.summary : st;
    }
    const statCount = Object.keys(nativeStatistics).length;

    const feedback: Dict = {
      stage: "native_slice",
      physical_safety: "not_assessed",
      model_sha256: job.model_sha256 ?? null,
      effective_sha256: truthy(exportedSettings) ? canonicalSha256(exportedSettings) : null,
      effective_settings: exportedSettings,
      native_result: nativeResult,
      native_statistics: statCount === 1 ? (nativeStatistics.plate_1 ?? null) : nativeStatistics,
      native_statistics_by_plate: nativeStatistics,
      native_statistics_status: statCount ? "available" : "unavailable",
      native_log_tail: logTail,
      native_log_truncated: logTruncated,
      provenance: CATALOG.provenance,
    };

    let explicitMismatches: Dict[] = [];
    if (truthy(cfg) && truthy(exportedSettings)) {
      const [fieldEvidence, mismatches] = CATALOG.compareEffectiveSettings(
        cfg.resolved,
        cfg.explicit_fields ?? {},
        exportedSettings,
      );
      feedback.field_evidence = fieldEvidence;
      explicitMismatches = mismatches;
    }

    if (rc !== 0) {
      const err =
        nativeResult && typeof nativeResult === "object" && !Array.isArray(nativeResult) && truthy(nativeResult.error_string)
          ? nativeResult.error_string
          : `OrcaSlicer exited with status ${rc}`;
      throw new RuntimeError(err);
    }

    const output3mf = join(work, "output.3mf");
    if (!isFile(output3mf)) throw new RuntimeError("OrcaSlicer did not produce output.3mf");

    const plates: Dict[] = [];
    const archive = new Uint8Array(readFileSync(output3mf));
    const plateNum = (name: string) => Number(/plate_(\d+)\.gcode/.exec(name)![1]);
    const gcodeEntries = readZip(archive)
      .entries.filter((e) => /^Metadata\/plate_\d+\.gcode$/.test(e.name))
      .sort((a, b) => plateNum(a.name) - plateNum(b.name));
    if (!gcodeEntries.length) throw new RuntimeError("No sliced G-code plates produced");

    for (const entry of gcodeEntries) {
      const num = plateNum(entry.name);
      if (!(0 < entry.fileSize && entry.fileSize <= MAX_OUTPUT)) {
        throw new RuntimeError(`Plate ${num} G-code exceeds 64 MiB output limit`);
      }
      const localName = `plate_${num}.gcode`;
      const dest = join(work, localName);
      const bytes = extractEntry(archive, entry);
      writeFileSync(dest, bytes);
      const plateBytes = statSync(dest).size;
      const plateSha = createHash("sha256").update(readFileSync(dest)).digest("hex");
      const meta = inspectGcodeHeaderFooter(dest);
      const plateStats = Object.hasOwn(nativeStatistics, `plate_${num}`) ? nativeStatistics[`plate_${num}`] : null;

      copyFileSync(dest, join(retained, `${localName}.partial`));
      renameSync(join(retained, `${localName}.partial`), join(retained, localName));
      if (num === 1) {
        copyFileSync(dest, join(retained, "output.partial"));
        renameSync(join(retained, "output.partial"), join(retained, "output.gcode"));
      }

      plates.push({
        plate_index: num,
        gcode_file: localName,
        gcode_url: `/v1/jobs/${job.id}/gcode?plate=${num}`,
        gcode_bytes: plateBytes,
        sha256: plateSha,
        statistics: plateStats,
        ...meta,
      });
    }

    // Retain sliced 3MF for download
    if (statSync(output3mf).size <= MAX_OUTPUT) {
      copyFileSync(output3mf, join(retained, "output.3mf.partial"));
      renameSync(join(retained, "output.3mf.partial"), join(retained, "output.3mf"));
    }

    const primary = plates[0];
    const summary: Dict = {
      gcode_bytes: primary.gcode_bytes,
      sha256: primary.sha256,
      slice_duration_seconds: new PyFloat(duration),
      plate_count: plates.length,
      has_3mf: isFile(join(retained, "output.3mf")),
    };
    for (const field of [
      "estimated_print_time",
      "filament_used_grams",
      "filament_used_mm",
      "filament_used_cm3",
      "filament_cost",
      "layer_count",
    ]) {
      if (Object.hasOwn(primary, field)) summary[field] = primary[field];
    }
    if (truthy(primary.statistics)) summary.statistics = primary.statistics;

    if (explicitMismatches.length) feedback.explicit_mismatches = explicitMismatches;

    return [summary, feedback, plates];
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

/** Sorted recursive *.stl listing, like sorted(Path.rglob("*.stl")). */
function findStls(dir: string): string[][] {
  const out: string[][] = [];
  const walk = (parts: string[]) => {
    for (const entry of readdirSync(join(dir, ...parts), { withFileTypes: true })) {
      const next = [...parts, entry.name];
      if (entry.isDirectory()) walk(next);
      if (entry.name.endsWith(".stl")) out.push(next);
    }
  };
  walk([]);
  return out.sort((a, b) => {
    for (let i = 0; i < Math.min(a.length, b.length); i++) {
      if (a[i] !== b[i]) return a[i] < b[i] ? -1 : 1;
    }
    return a.length - b.length;
  });
}

/** Run a native OrcaSlicer mesh utility (--repair, --orient 1, --inspect-mesh). */
export async function runMeshUtility(action: string, stlBytes: Uint8Array): Promise<[Uint8Array | Dict, string]> {
  const work = mkdtemp(`orca-mesh-${action}-`);
  try {
    const inp = join(work, "input.stl");
    writeFileSync(inp, stlBytes);
    if (action === "inspect") {
      const [rc, logTail] = await runOrca([ORCA_BIN, "--inspect-mesh", inp], work, 60);
      if (rc !== 0) throw new RuntimeError(`OrcaSlicer --inspect-mesh failed (${rc}): ${lastChars(logTail, 300)}`);
      // Parse the JSON object from the output (Orca may print non-JSON warning lines before it)
      const start = logTail.indexOf("{");
      const end = logTail.lastIndexOf("}");
      if (start === -1 || end === -1 || end <= start) throw new RuntimeError("OrcaSlicer --inspect-mesh produced no JSON");
      return [loads(logTail.slice(start, end + 1)) as Dict, "application/json"];
    }

    const outDir = join(work, "out");
    mkdirSync(outDir);
    let cmd: string[];
    if (action === "repair") cmd = [ORCA_BIN, "--repair", "--export-stl", "--outputdir", outDir, inp];
    else if (action === "auto-orient") {
      cmd = [ORCA_BIN, "--orient", "1", "--ensure-on-bed", "--export-stl", "--outputdir", outDir, inp];
    } else throw new ValueError(`Unknown mesh action: ${action}`);

    const [rc, logTail] = await runOrca(cmd, work, 90);
    if (rc !== 0) throw new RuntimeError(`OrcaSlicer ${action} failed (${rc}): ${lastChars(logTail, 300)}`);
    const stls = findStls(outDir);
    if (!stls.length) throw new RuntimeError(`OrcaSlicer ${action} produced no output STL`);
    return [new Uint8Array(readFileSync(join(outDir, ...stls[0]))), "model/stl"];
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

/** s[-n:] in code points. */
function lastChars(s: string, n: number): string {
  const chars = Array.from(s);
  return chars.slice(Math.max(0, chars.length - n)).join("");
}

/**
 * Slice a 10 mm cube once at boot so the first real job finds OrcaSlicer's files already
 * loaded. A browser opening the workspace polls /healthz, which is what boots a cold instance.
 */
export async function warmUpOrca() {
  const work = mkdtemp("orca-warmup-");
  try {
    const c: number[][] = [];
    for (const x of [90.0, 100.0]) for (const y of [90.0, 100.0]) for (const z of [0.0, 10.0]) c.push([x, y, z]);
    const faces = [
      [0, 2, 1], [1, 2, 3], [4, 5, 6], [5, 7, 6], [0, 1, 4], [1, 5, 4],
      [2, 6, 3], [3, 6, 7], [0, 4, 2], [2, 4, 6], [1, 3, 5], [3, 7, 5],
    ];
    const stl = new Uint8Array(84 + 50 * faces.length);
    const view = new DataView(stl.buffer);
    view.setUint32(80, faces.length, true);
    faces.forEach(([a, b, d], i) => {
      [0, 0, 0, ...c[a], ...c[b], ...c[d]].forEach((v, j) => view.setFloat32(84 + 50 * i + 4 * j, v, true));
    });
    writeFileSync(join(work, "cube.stl"), stl);
    const started = monotonic();
    const [rc] = await runOrca(
      [
        ORCA_BIN,
        "--load-settings", `${ROOT}/presets/process.json;${ROOT}/presets/printer.json`,
        "--load-filaments", `${ROOT}/presets/filament.json`,
        "--curr-bed-type", "Textured PEI Plate",
        "--arrange", "0", "--orient", "0",
        "--slice", "0", "--outputdir", work, join(work, "cube.stl"),
      ],
      work,
      120,
    );
    console.log(`OrcaSlicer warm-up exited ${rc} after ${formatFixed(monotonic() - started, 1)}s`);
  } catch (exc) {
    console.log(`OrcaSlicer warm-up failed: ${excStr(exc)}`);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

let lastOwner: Owner = null;

async function workerLoop(): Promise<never> {
  for (;;) {
    await sweepShared();
    const job = await LOCK.run(async () => {
      try {
        await expire();
      } catch (exc) {
        if (!(exc instanceof BlobStoreError)) throw exc;
        console.log(`Shared storage expiry failed: ${exc.message}`);
      }
      // Take turns between keys, so one key's queue does not hold up another's jobs.
      const waiting = [...JOBS.values()].filter((j) => j.status === "queued");
      const queued = waiting.find((j) => jobOwner(j) !== lastOwner) ?? waiting[0];
      if (queued) {
        lastOwner = jobOwner(queued);
        queued.status = "running";
        queued.started_at = new PyFloat(now());
        try {
          await saveJob(queued);
        } catch (exc) {
          if (!(exc instanceof BlobStoreError)) throw exc;
          console.log(`job ${queued.id} running state not shared: ${exc.message}`);
          await saveJob(queued, false);
        }
      }
      return queued;
    });
    if (!job) {
      await Bun.sleep(250);
      continue;
    }
    let terminal: Job = { ...job };
    try {
      const [summary, feedback, plates] = await sliceJob(job);
      terminal = {
        ...terminal,
        status: "succeeded",
        summary,
        feedback,
        plates,
        output_bytes: summary.gcode_bytes,
        output_sha256: summary.sha256,
        output_3mf_url: summary.has_3mf ? `/v1/jobs/${job.id}/3mf` : null,
      };
    } catch (exc) {
      console.log(`job ${job.id} failed: ${excStr(exc)}`);
      terminal = {
        ...terminal,
        status: "failed",
        error: exc instanceof RuntimeError ? excStr(exc) : `Slicing failed: ${excStr(exc)}`,
      };
    }
    if (SHARED && terminal.status === "succeeded") {
      try {
        await uploadOutputs(terminal);
      } catch (exc) {
        console.log(`job ${job.id} output upload failed: ${excStr(exc)}`);
        terminal = { ...terminal, status: "failed", error: `Could not store sliced output: ${excStr(exc)}` };
      }
    }
    await LOCK.run(async () => {
      terminal.finished_at = new PyFloat(now());
      cleanWorkspace(terminal);
      try {
        await saveJob(terminal);
      } catch (exc) {
        if (!(exc instanceof BlobStoreError)) throw exc;
        console.log(`job ${job.id} final state not shared: ${exc.message}`);
        await saveJob(terminal, false);
      }
    });
  }
}

let workerAlive = false;

export function isWorkerAlive(): boolean {
  return workerAlive;
}

/** Warm up before the workers start, so a job that boots the instance waits for it instead of running alongside it. */
export function startWorker() {
  workerAlive = true;
  void (async () => {
    await warmUpOrca();
    try {
      await Promise.all(Array.from({ length: SLICE_WORKERS }, workerLoop));
    } catch (exc) {
      console.log("Fatal job worker bookkeeping failure; restarting service");
      console.error(exc);
      process.exit(1);
    }
  })();
}
