// API keys kept in Vercel Global Config (formerly Edge Config), managed with scripts/keys.ts.
//
// Item "keys" maps the SHA-256 hex digest of each key to { name, created_at, revoked? }. A key is
// accepted while its digest is present and not revoked. Reads are cached for ten seconds, so a new
// or revoked key takes effect within that window on every instance. When the store cannot be
// read, these keys are refused (the HTTP layer answers 503); env keys keep working.

import { createClient } from "@vercel/global-config";
import { GLOBAL_CONFIG, monotonic } from "./config.ts";
import { excStr } from "./py.ts";

const CACHE_SECONDS = 10;
const READ_TIMEOUT_MS = 5000;

// No stale-if-error: a revoked key must not come back while the store is unreachable.
const client = GLOBAL_CONFIG ? createClient(GLOBAL_CONFIG, { staleIfError: false, cache: "no-store" }) : null;

let cached: { digests: Set<string>; until: number } | null = null;
let reading: Promise<Set<string> | null> | null = null;

async function read(): Promise<Set<string> | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const value = await Promise.race([
      client!.get("keys"),
      new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new Error("timed out")), READ_TIMEOUT_MS))),
    ]);
    const digests = new Set<string>();
    if (value && typeof value === "object" && !Array.isArray(value)) {
      for (const [digest, entry] of Object.entries(value)) {
        if (!/^[a-f0-9]{64}$/.test(digest) || !entry || typeof entry !== "object") continue;
        if ((entry as { revoked?: unknown }).revoked !== true) digests.add(digest);
      }
    }
    cached = { digests, until: monotonic() + CACHE_SECONDS };
    return digests;
  } catch (exc) {
    console.log(`Could not read API keys from Global Config: ${excStr(exc)}`);
    cached = null;
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/** Digests of the active Global Config keys, or null when the store is not configured or unreadable. */
export async function activeKeyDigests(): Promise<Set<string> | null> {
  if (!client) return null;
  if (cached && monotonic() < cached.until) return cached.digests;
  reading ??= read().finally(() => (reading = null));
  return reading;
}

export const ENABLED = client !== null;
