// Build the offline OrcaSlicer 2.5.0 profile catalog and native settings metadata.
// Port of backend/build_catalog.py. Produces, in --out-dir (default apps/server):
// - catalog.json.gz: all official vendor manifests and profiles pinned to OrcaSlicer v2.5.0 commit
//   40ecc66f78ed72dc368e0c1ebe40d77f00cc8a19.
// - native_defaults.json: native defaults exported by --orca-bin (default /opt/orca/AppRun)
//   alongside key classifications (native_exportable, official_not_native_exportable,
//   metadata_not_toolpath, restricted).
// Run: bun apps/server/scripts/build-catalog.ts [--profiles-dir DIR] [--orca-bin PATH] [--out-dir DIR]

import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { gzipSync } from "node:zlib";
import { JSONDecodeError, cmpStr, decodeUtf8Strict, dumps, formatFixed, loads, lower, pyStr } from "../src/py.ts";

type Dict = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

const ORCA_VERSION = "2.5.0";
const PROFILES_COMMIT = "40ecc66f78ed72dc368e0c1ebe40d77f00cc8a19";
const BINARY_SHA256 = "d13eb0a9cd618ed080ab6b82c64c0a60c4501aac91e88d5ac2c3b526fb141a7c";
const SOURCE_URL = `https://github.com/OrcaSlicer/OrcaSlicer/tree/${PROFILES_COMMIT}`;

const RESTRICTED_KEYS = new Set([
  "bbl_use_printhost",
  "bed_custom_model",
  "bed_custom_texture",
  "filename_format",
  "host_type",
  "output_filename_format",
  "post_process",
  "print_host",
  "print_host_webui",
  "printer_model_path",
  "printhost_apikey",
  "printhost_authorization_type",
  "printhost_cafile",
  "printhost_password",
  "printhost_port",
  "printhost_ssl_ignore_revoke",
  "printhost_user",
]);

const METADATA_KEYS = new Set([
  "compatible_printers",
  "compatible_printers_condition",
  "compatible_prints",
  "compatible_prints_condition",
  "description",
  "filament_id",
  "filament_settings_id",
  "from",
  "instantiation",
  "name",
  "print_settings_id",
  "printer_settings_id",
  "setting_id",
  "type",
  "version",
]);

function run(args: string[], cwd: string) {
  const result = spawnSync(args[0], args.slice(1), { cwd, stdio: "inherit" });
  if (result.status !== 0) throw new Error(`Command ${JSON.stringify(args)} returned non-zero exit status ${result.status}.`);
}

function cloneProfiles(targetDir: string): string {
  run(["git", "init", "-q"], targetDir);
  run(["git", "remote", "add", "origin", "https://github.com/OrcaSlicer/OrcaSlicer.git"], targetDir);
  run(["git", "config", "core.sparseCheckout", "true"], targetDir);
  writeFileSync(join(targetDir, ".git", "info", "sparse-checkout"), "resources/profiles/\n");
  run(["git", "fetch", "--depth=1", "-q", "origin", PROFILES_COMMIT], targetDir);
  run(["git", "checkout", "-q", "FETCH_HEAD"], targetDir);
  return join(targetDir, "resources", "profiles");
}

function exportNativeDefaults(orcaBin: string): Dict {
  const td = mkdtempSync(join(tmpdir(), "orca-export-"));
  try {
    const out = join(td, "native.json");
    const home = join(td, "home");
    mkdirSync(home);
    const proc = spawnSync(orcaBin, ["--export-settings", out], {
      cwd: td,
      env: { PATH: "/usr/bin:/bin", HOME: home, LC_ALL: "C" },
      encoding: "utf-8",
      timeout: 60_000,
    });
    if (proc.status !== 0 || !isFile(out)) {
      throw new Error(`Failed to export native settings (${proc.status}): ${(proc.stderr ?? "").slice(0, 400)}`);
    }
    return loads(readFileSync(out, "utf-8")) as Dict;
  } finally {
    rmSync(td, { recursive: true, force: true });
  }
}

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

function isDir(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

/** json.loads(path.read_text()), or null where build_catalog.py skipped the file (OSError, JSONDecodeError). */
function readJson(path: string): Dict | null {
  let raw: Uint8Array;
  try {
    raw = new Uint8Array(readFileSync(path));
  } catch {
    return null;
  }
  try {
    return loads(decodeUtf8Strict(raw)) as Dict;
  } catch (exc) {
    if (exc instanceof JSONDecodeError) return null;
    throw exc;
  }
}

function get(d: Dict, key: string, fallback: unknown): any { // eslint-disable-line @typescript-eslint/no-explicit-any
  return d !== null && typeof d === "object" && Object.hasOwn(d, key) ? d[key] : fallback;
}

function buildCatalog(profilesRoot: string, outDir: string, orcaBin: string) {
  const vendors: Dict = {};
  const profiles: Dict = {};
  const machineModels: Dict = {};
  const officialKeys = new Set<string>();

  const manifests = readdirSync(profilesRoot)
    .filter((name) => name.endsWith(".json"))
    .sort(cmpStr);
  for (const manifestName of manifests) {
    const manifestFile = join(profilesRoot, manifestName);
    if (!isFile(manifestFile)) continue;
    const vendorId = manifestName.slice(0, -".json".length);
    const vendorDir = join(profilesRoot, vendorId);
    if (!isDir(vendorDir)) continue;
    const manifest = readJson(manifestFile);
    if (manifest === null) continue;

    for (const entry of get(manifest, "machine_model_list", [])) {
      const name = get(entry, "name", null);
      const subPath = get(entry, "sub_path", null);
      if (!name || !subPath) continue;
      const modelFile = join(vendorDir, subPath);
      if (!isFile(modelFile)) continue;
      const mdata = readJson(modelFile);
      if (mdata === null) continue;
      machineModels[`${vendorId}/${name}`] = {
        vendor: vendorId,
        name,
        path: `${vendorId}/${subPath}`,
        bed_model: get(mdata, "bed_model", ""),
        bed_texture: get(mdata, "bed_texture", ""),
        hotend_model: get(mdata, "hotend_model", ""),
        default_bed_type: get(mdata, "default_bed_type", ""),
        not_support_bed_type: get(mdata, "not_support_bed_type", ""),
        nozzle_diameter: get(mdata, "nozzle_diameter", ""),
        default_materials: get(mdata, "default_materials", ""),
        family: get(mdata, "family", ""),
        model_id: get(mdata, "model_id", ""),
      };
    }

    const vendorCounts: Record<string, number> = { machine: 0, process: 0, filament: 0 };
    for (const kind of ["machine", "process", "filament"]) {
      for (const entry of get(manifest, `${kind}_list`, [])) {
        const name = get(entry, "name", null);
        const subPath = get(entry, "sub_path", null);
        if (!name || !subPath) continue;
        const profileFile = join(vendorDir, subPath);
        if (!isFile(profileFile)) continue;
        const data = readJson(profileFile);
        if (data === null) continue;
        for (const key of Object.keys(data)) officialKeys.add(key);
        const inst = lower(pyStr(get(data, "instantiation", ""))) === "true";
        const key = `${vendorId}/${kind}/${name}`;
        profiles[key] = { vendor: vendorId, kind, name, path: `${vendorId}/${subPath}`, instantiation: inst, data };
        vendorCounts[kind] += 1;
      }
    }

    if (vendorCounts.machine + vendorCounts.process + vendorCounts.filament > 0) {
      vendors[vendorId] = {
        id: vendorId,
        name: get(manifest, "name", vendorId),
        version: get(manifest, "version", ""),
        counts: vendorCounts,
      };
    }
  }

  const provenance = {
    slicer: "OrcaSlicer",
    version: ORCA_VERSION,
    binary_sha256: BINARY_SHA256,
    profiles_commit: PROFILES_COMMIT,
    source_url: SOURCE_URL,
  };

  const catalog = { provenance, vendors, machine_models: machineModels, profiles };
  const raw = new TextEncoder().encode(dumps(catalog, { separators: [",", ":"], ensureAscii: true }));
  const gzPath = join(outDir, "catalog.json.gz");
  writeFileSync(gzPath, gzipSync(raw, { level: 9 }));

  const nativeDefaults = exportNativeDefaults(orcaBin);
  const allKeys = [...new Set([...officialKeys, ...Object.keys(nativeDefaults), ...RESTRICTED_KEYS, ...METADATA_KEYS])].sort(cmpStr);
  const settingsMap: Dict = {};
  for (const key of allKeys) {
    let classification: string;
    let defaultVal: unknown;
    if (RESTRICTED_KEYS.has(key)) {
      classification = "restricted";
      defaultVal = null;
    } else if (METADATA_KEYS.has(key)) {
      classification = "metadata_not_toolpath";
      defaultVal = get(nativeDefaults, key, null);
    } else if (Object.hasOwn(nativeDefaults, key)) {
      classification = "native_exportable";
      defaultVal = nativeDefaults[key];
    } else {
      classification = "official_not_native_exportable";
      defaultVal = null;
    }
    settingsMap[key] = { classification, native_default: defaultVal };
  }

  const settingsDoc = {
    provenance,
    value_format: "Orca JSON string or array of strings (e.g. '0.20', '15%', ['220'])",
    limitations: [
      "Exported settings prove values loaded by Orca, not activation of conditional settings, physical nozzle/material identity or print safety.",
      "Official profiles can contain legacy/unsupported fields and native normalization; each is reported, not assumed applied.",
      "Custom G-code is output text only; no post-processing, filesystem routing or network/printer connectivity.",
      "Geometry is bounded by the resolved printer area/height and a 1000 mm service safety ceiling; native validation checks actual bed fit.",
      "Unspecified fields use pinned native defaults, never an implicit A1 preset; exported defaults and all effective values are reported.",
    ],
    settings: settingsMap,
  };
  writeFileSync(join(outDir, "native_defaults.json"), dumps(settingsDoc, { indent: 2, ensureAscii: true }) + "\n");

  console.log(
    `Built catalog: ${Object.keys(vendors).length} vendors, ${Object.keys(profiles).length} profiles ` +
      `(${formatFixed(statSync(gzPath).size / 1024, 1)} KiB gzipped), ` +
      `${Object.keys(settingsMap).length} settings (${Object.keys(nativeDefaults).length} native defaults)`,
  );
}

const { values } = parseArgs({
  options: {
    "profiles-dir": { type: "string" },
    "orca-bin": { type: "string", default: "/opt/orca/AppRun" },
    "out-dir": { type: "string", default: resolve(import.meta.dir, "..") },
  },
});

let tempDir: string | null = null;
try {
  let profilesRoot: string;
  if (values["profiles-dir"]) {
    profilesRoot = values["profiles-dir"];
  } else {
    tempDir = mkdtempSync(join(tmpdir(), "orca-profiles-"));
    profilesRoot = cloneProfiles(tempDir);
  }
  buildCatalog(profilesRoot, values["out-dir"]!, values["orca-bin"]!);
} finally {
  if (tempDir && existsSync(tempDir)) rmSync(tempDir, { recursive: true, force: true });
}

