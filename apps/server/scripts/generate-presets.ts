// Flatten the three trusted v2.5.0 presets from pinned upstream JSON sources into presets/.
// Run: bun apps/server/scripts/generate-presets.ts (port of backend/generate_presets.py)
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { decodeUtf8Strict, dumps, loads } from "../src/py.ts";

type Dict = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

const COMMIT = "40ecc66f78ed72dc368e0c1ebe40d77f00cc8a19";
const BASE = `https://raw.githubusercontent.com/OrcaSlicer/OrcaSlicer/${COMMIT}/resources/profiles/`;

const cache = new Map<string, Promise<Dict>>();
function read(path: string): Promise<Dict> {
  if (!cache.has(path)) {
    const url = BASE + encodeURIComponent(path).replaceAll("%2F", "/").replace(/[!'()*]/g, (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`);
    cache.set(
      path,
      (async () => {
        const response = await fetch(url, { signal: AbortSignal.timeout(30_000) });
        if (!response.ok) throw new Error(`HTTP ${response.status} for ${url}`);
        return loads(decodeUtf8Strict(new Uint8Array(await response.arrayBuffer()))) as Dict;
      })(),
    );
  }
  return cache.get(path)!;
}

const manifest = new Map<string, string>();
for (const vendor of ["OrcaFilamentLibrary", "BBL"]) {
  const data = await read(vendor + ".json");
  for (const kind of ["machine", "process", "filament"]) {
    for (const entry of data[kind + "_list"] ?? []) manifest.set(`${kind}\0${entry.name}`, vendor + "/" + entry.sub_path);
  }
}

async function flatten(kind: string, name: string): Promise<Dict> {
  const path = manifest.get(`${kind}\0${name}`);
  if (path === undefined) throw new Error(`KeyError: (${kind}, ${name})`);
  const data = await read(path);
  const result: Dict = {};
  if (data.inherits) Object.assign(result, await flatten(kind, data.inherits));
  for (const include of data.include ?? []) Object.assign(result, await flatten(kind, include));
  Object.assign(result, data);
  delete result.inherits;
  delete result.include;
  return result;
}

for (const [filename, kind, name] of [
  ["printer", "machine", "Bambu Lab A1 mini 0.4 nozzle"],
  ["process", "process", "0.20mm Standard @BBL A1M"],
  ["filament", "filament", "Generic PLA @BBL A1M"],
]) {
  const result = await flatten(kind, name);
  writeFileSync(join(import.meta.dir, "..", "presets", filename + ".json"), dumps(result, { indent: 2 }) + "\n");
  console.log(`Generated ${filename}: ${name} (${Object.keys(result).length} keys)`);
}
