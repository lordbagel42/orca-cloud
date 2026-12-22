// Environment, limits and the shared catalog. Every variable and default matches backend/server.py.

import { existsSync, readFileSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { MAX_CONFIG_REQUEST_BYTES, MAX_EXPANDED_CONFIG_BYTES, ProfileCatalog, ROOT } from "./catalog.ts";
import { lower, strip } from "./py.ts";

export { ROOT };

const env = process.env;

export const DATA = env.DATA_DIR ?? "/data";
export const ORCA_BIN = env.ORCA_BIN ?? "/opt/orca/AppRun";
export const SOCKET = env.HTTP_SOCKET ?? "/alloc/orca.sock";
export const HTTP_BIND = strip(env.HTTP_BIND ?? "");
export const STATIC_DIR = env.STATIC_DIR ? resolve(env.STATIC_DIR) : null;
export const CORS_ORIGIN = env.CORS_ORIGIN ?? "*";
// The browser workspace has no accounts or keys. With OPEN_WEB_API=1 it calls this same API under
// /api without a bearer key.
export const OPEN_WEB_API = env.OPEN_WEB_API === "1";
// REQUIRE_KEY_EVERYWHERE=1: every route but GET /healthz needs a key, and the /api alias is off.
export const REQUIRE_KEY_EVERYWHERE = env.REQUIRE_KEY_EVERYWHERE === "1";
// This service's own public URL. When set, each slice runs inside a request the service sends to
// itself, so a host that scales on open requests starts more instances (src/dispatch.ts).
export const DISPATCH_URL = strip(env.DISPATCH_URL ?? "").replace(/\/+$/, "");
// DIRECT_API=0 turns off what only direct callers use: the fixed-preset POST /v1/jobs?preset=.
export const DIRECT_API = env.DIRECT_API !== "0";
// Markdown shown at the top of the API reference (GET /), such as how to get a key.
export const API_DOCS_NOTICE = strip(env.API_DOCS_NOTICE ?? "");
// Vercel Global Config (formerly Edge Config) connection string; its item "keys" lists more
// accepted keys by SHA-256 digest (src/apikeys.ts, scripts/keys.ts).
export const GLOBAL_CONFIG = strip(env.GLOBAL_CONFIG || env.EDGE_CONFIG || "");

function countFrom(name: string, fallback: number, max: number): number {
  const raw = strip(env[name] ?? "");
  if (!raw) return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > max) throw new Error(`${name} must be a whole number from 1 to ${max}`);
  return n;
}

function readKeyFile(path: string, message: string): string {
  const token = strip(readFileSync(path, "utf-8"));
  if (token.length < 32) throw new Error(message);
  return token;
}

function loadToken(): string | null {
  const authMode = lower(strip(env.AUTH_MODE ?? ""));
  if (authMode === "none") return null;
  const envKey = strip(env.ORCA_API_KEY ?? "");
  if (envKey) {
    if (envKey.length < 32) throw new Error("ORCA_API_KEY must be at least 32 characters");
    return envKey;
  }
  const tokenFile = env.TOKEN_FILE;
  if (tokenFile) return readKeyFile(tokenFile, "API key must be at least 32 characters");
  const defaultSecret = "/run/secrets/api-key";
  if (existsSync(defaultSecret) && statSync(defaultSecret).isFile()) {
    return readKeyFile(defaultSecret, "API key must be at least 32 characters");
  }
  if (authMode === "required") throw new Error("AUTH_MODE=required but no ORCA_API_KEY or TOKEN_FILE provided");
  return null;
}

export const TOKEN = loadToken();
// More accepted keys, given only as SHA-256 hex digests so the keys themselves never need to be
// copied into this host's configuration, such as the key clients used before moving here.
export const KEY_DIGESTS = (env.ORCA_API_KEY_SHA256 ?? "")
  .split(",")
  .map((d) => lower(strip(d)))
  .filter(Boolean);
export const AUTH_REQUIRED = TOKEN !== null || KEY_DIGESTS.length > 0 || GLOBAL_CONFIG !== "";
if (REQUIRE_KEY_EVERYWHERE && !AUTH_REQUIRED) {
  throw new Error("REQUIRE_KEY_EVERYWHERE=1 needs ORCA_API_KEY, ORCA_API_KEY_SHA256 or EDGE_CONFIG");
}

export const MAX_INPUT = 50 * 1024 * 1024; // 50 MiB (supports rich 3MF & high-poly STL)
export const MAX_STL_V1 = 20 * 1024 * 1024;
export const MAX_OUTPUT = 64 * 1024 * 1024;
// Jobs sliced at the same time on this instance; one per vCPU is the most that gains anything.
export const SLICE_WORKERS = countFrom("SLICE_WORKERS", 1, 8);
// Per key (env keys, keyless callers and the /api alias share one identity): MAX_PENDING running,
// queued or uploading jobs on this instance, MAX_RETAINED kept jobs and 64 configuration handles.
export const MAX_PENDING = countFrom("MAX_PENDING", 5, 16);
export const MAX_RETAINED = countFrom("MAX_RETAINED", 16, 64);
export const MAX_CONFIG_HANDLES = 64;
// Safety caps across all keys: pending jobs on this instance, retained jobs and handles overall.
export const MAX_PENDING_TOTAL = 16;
export const MAX_RETAINED_TOTAL = 64;
export const MAX_CONFIG_HANDLES_TOTAL = 256;
export const TTL = 86400;
export const UPLOAD_SLOT_SECONDS = 900;
export const TIMEOUT = 300;
export const LOG_TAIL_BYTES = 65536;
export const MESH_CACHE_TTL = 4 * 3600;
export const MESH_CACHE_MAX_BYTES = 256 * 1024 * 1024;
export const SWEEP_INTERVAL = 300;

export const API_VERSION = "2.1.0";

export const PRESET = {
  id: "bambu-a1-mini-0.4-pla",
  printer: "Bambu Lab A1 mini",
  nozzle_mm: 0.4,
  material: "Generic PLA",
  process: "0.20mm Standard @BBL A1M",
  bed: "Textured PEI Plate",
  build_volume_mm: [180, 180, 180],
  units: "millimeters",
};

export const LIMITS = {
  max_upload_bytes: MAX_STL_V1,
  max_3mf_upload_bytes: MAX_INPUT,
  max_output_bytes: MAX_OUTPUT,
  max_running: SLICE_WORKERS,
  max_queued: Math.max(0, MAX_PENDING - SLICE_WORKERS),
  runtime_seconds: TIMEOUT,
  retention_seconds: TTL,
  max_retained_jobs: MAX_RETAINED,
  max_configuration_request_bytes: MAX_CONFIG_REQUEST_BYTES,
  max_expanded_configuration_bytes: MAX_EXPANDED_CONFIG_BYTES,
  max_configuration_handles: MAX_CONFIG_HANDLES,
  configuration_retention_seconds: TTL,
};

export const CATALOG = new ProfileCatalog(ROOT);

/** time.time(), with sub-millisecond precision. */
export function now(): number {
  return (performance.timeOrigin + performance.now()) / 1000;
}

/** time.monotonic() in seconds. */
export function monotonic(): number {
  return performance.now() / 1000;
}
