// Manage the API keys the server reads from Vercel Global Config (formerly Edge Config).
//
//   pnpm keys create <name>   generate a key, print it once, store only its SHA-256 digest
//   pnpm keys list            names, creation times, revocation and digest prefixes
//   pnpm keys revoke <name>   keep the entry but refuse the key
//   pnpm keys delete <name>   remove the entry
//
// Needs VERCEL_TOKEN (a Vercel access token that can write the store), EDGE_CONFIG_ID (ecfg_...)
// and, for a team's store, VERCEL_TEAM_ID. Item "keys" holds
// { [sha256hex]: { name, created_at, revoked? } }; each change reads it and writes the whole object
// back with one upsert, so do not run two changes at once.

import { createHash, randomBytes } from "node:crypto";

type Entry = { name: string; created_at: string; revoked?: boolean };
type Keys = Record<string, Entry>;

const ITEM = "keys";
const env = process.env;

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}

const USAGE = "Usage: pnpm keys create <name> | list | revoke <name> | delete <name>";

function endpoint(path: string): string {
  const token = env.VERCEL_TOKEN?.trim();
  const id = (env.EDGE_CONFIG_ID || env.GLOBAL_CONFIG_ID || "").trim();
  if (!token || !id) fail("Set VERCEL_TOKEN and EDGE_CONFIG_ID (and VERCEL_TEAM_ID for a team's store).");
  // VERCEL_API_URL only exists so tests can point the script at a fake API.
  const url = new URL(`/v1/global-config/${encodeURIComponent(id)}/${path}`, env.VERCEL_API_URL || "https://api.vercel.com");
  const team = env.VERCEL_TEAM_ID?.trim();
  if (team) url.searchParams.set("teamId", team);
  return url.toString();
}

async function call(method: string, path: string, body?: unknown): Promise<unknown> {
  const res = await fetch(endpoint(path), {
    method,
    headers: { Authorization: `Bearer ${env.VERCEL_TOKEN!.trim()}`, "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let data: unknown = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    // not JSON
  }
  if (!res.ok) {
    const message = (data as { error?: { message?: string } } | null)?.error?.message ?? text.slice(0, 200);
    fail(`Vercel API ${method} ${path} failed with HTTP ${res.status}: ${message}`);
  }
  return data;
}

async function readKeys(): Promise<Keys> {
  const items = await call("GET", "items");
  if (!Array.isArray(items)) fail("Unexpected response listing Global Config items");
  const value = items.find((item) => item?.key === ITEM)?.value;
  if (value === undefined || value === null) return {};
  if (typeof value !== "object" || Array.isArray(value)) fail(`Global Config item "${ITEM}" is not an object`);
  return value as Keys;
}

async function writeKeys(keys: Keys) {
  await call("PATCH", "items", { items: [{ operation: "upsert", key: ITEM, value: keys }] });
}

function find(keys: Keys, name: string): string {
  const digest = Object.keys(keys).find((d) => keys[d]?.name === name);
  if (!digest) fail(`No key named "${name}"`);
  return digest;
}

function checkName(name: string | undefined): string {
  if (!name || !/^[A-Za-z0-9._-]{1,64}$/.test(name)) fail(`${USAGE}\nNames use 1-64 letters, digits, ".", "_" or "-".`);
  return name;
}

const [command, arg] = process.argv.slice(2);

switch (command) {
  case "create": {
    const name = checkName(arg);
    const keys = await readKeys();
    if (Object.values(keys).some((e) => e?.name === name)) fail(`A key named "${name}" already exists`);
    const key = `orca_${randomBytes(32).toString("base64url")}`;
    const digest = createHash("sha256").update(key).digest("hex");
    keys[digest] = { name, created_at: new Date().toISOString() };
    await writeKeys(keys);
    console.error(`Created "${name}" (digest ${digest.slice(0, 12)}). The key is shown only once; servers accept it within 10 s:`);
    console.log(key);
    break;
  }
  case "list": {
    const rows = Object.entries(await readKeys()).sort(([, a], [, b]) => (a?.created_at ?? "").localeCompare(b?.created_at ?? ""));
    if (!rows.length) console.log("No keys");
    for (const [digest, e] of rows) {
      console.log(`${e?.name ?? "?"}\t${e?.created_at ?? "?"}\t${e?.revoked === true ? "revoked" : "active"}\t${digest.slice(0, 12)}`);
    }
    break;
  }
  case "revoke": {
    const name = checkName(arg);
    const keys = await readKeys();
    const digest = find(keys, name);
    keys[digest] = { ...keys[digest], revoked: true };
    await writeKeys(keys);
    console.log(`Revoked "${name}"; servers refuse it within 10 s`);
    break;
  }
  case "delete": {
    const name = checkName(arg);
    const keys = await readKeys();
    delete keys[find(keys, name)];
    await writeKeys(keys);
    console.log(`Deleted "${name}"`);
    break;
  }
  default:
    fail(USAGE);
}
