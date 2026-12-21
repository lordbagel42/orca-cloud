// OrcaSlicer 2.5.0 profile catalog, inheritance resolver, and configuration validator.
// Port of backend/configuration.py.

import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import {
  KeyError,
  PyFloat,
  ValueError,
  canonicalJson,
  canonicalSha256,
  cmpStr,
  excStr,
  formatG,
  isDict,
  lower,
  parseFloatStr,
  pyEqual,
  pyFloat,
  pyRound,
  pyStr,
  repr,
  sortedStrings,
  split,
  strip,
  truthy,
} from "./py.ts";

type Json = any; // eslint-disable-line @typescript-eslint/no-explicit-any
type Dict = Record<string, Json>;
export type Issue = Dict;

export const ROOT = join(import.meta.dir, "..");

export const ALLOWED_BED_TYPES = new Set([
  "Cool Plate",
  "Engineering Plate",
  "High Temp Plate",
  "Textured PEI Plate",
  "Smooth PEI Plate",
  "Textured Cool Plate",
  "Supertack Plate",
]);

export const ALLOWED_PLACEMENTS = new Set(["arrange", "preserve_xy"]);

export const MAX_CONFIG_REQUEST_BYTES = 1024 * 1024;
export const MAX_EXPANDED_CONFIG_BYTES = 2 * 1024 * 1024;
const MAX_BUILD_DIMENSION_MM = 1000.0;
const KINDS = ["machine", "process", "filament"] as const;

function isOrcaValue(value: Json): boolean {
  if (typeof value === "string") return true;
  if (Array.isArray(value)) return value.every((item) => typeof item === "string");
  return false;
}

/** float(s) when it parses, else null. */
function tryFloat(s: string): number | null {
  try {
    return parseFloatStr(s);
  } catch {
    return null;
  }
}

function normalizeScalar(value: string): string {
  const stripped = strip(value);
  if (stripped.endsWith("%")) {
    const inner = strip(stripped.slice(0, -1));
    const num = tryFloat(inner);
    if (num !== null && Number.isFinite(num)) return `${formatG(num)}%`;
    return stripped;
  }
  const num = tryFloat(stripped);
  if (num !== null && Number.isFinite(num)) return formatG(num);
  return stripped;
}

export function valuesEquivalent(a: Json, b: Json): boolean {
  if (pyEqual(a, b)) return true;
  if (typeof a === "string" && typeof b === "string") return normalizeScalar(a) === normalizeScalar(b);
  if (Array.isArray(a) && Array.isArray(b) && a.length === b.length) {
    return a.every((x, i) => valuesEquivalent(x, b[i]));
  }
  if (typeof a === "string" && Array.isArray(b) && b.length === 1) return valuesEquivalent(a, b[0]);
  if (typeof b === "string" && Array.isArray(a) && a.length === 1) return valuesEquivalent(a[0], b);
  return false;
}

export function parsePolygonList(rawArea: Json): PyFloat[][] {
  const polygon: PyFloat[][] = [];
  if (Array.isArray(rawArea)) {
    for (const point of rawArea) {
      if (typeof point === "string" && point.includes("x")) {
        const at = point.indexOf("x");
        const x = tryFloat(point.slice(0, at));
        const y = tryFloat(point.slice(at + 1));
        if (x === null || y === null) continue;
        if (Number.isFinite(x) && Number.isFinite(y)) {
          polygon.push([new PyFloat(pyRound(x, 3)), new PyFloat(pyRound(y, 3))]);
        }
      }
    }
  }
  return polygon;
}

/** [width, depth, height] in mm and the bed polygon from printable_area and printable_height. */
export function parseBuildVolume(printerSettings: Dict): [PyFloat[], PyFloat[][]] {
  let polygon = parsePolygonList(printerSettings.printable_area);
  let width: number;
  let depth: number;
  if (polygon.length >= 3) {
    const xs = polygon.map((p) => p[0].value);
    const ys = polygon.map((p) => p[1].value);
    width = Math.max(...xs) - Math.min(...xs);
    depth = Math.max(...ys) - Math.min(...ys);
  } else {
    width = 256.0;
    depth = 256.0;
    polygon = [
      [new PyFloat(0), new PyFloat(0)],
      [new PyFloat(width), new PyFloat(0)],
      [new PyFloat(width), new PyFloat(depth)],
      [new PyFloat(0), new PyFloat(depth)],
    ];
  }

  const rawHeight = Object.hasOwn(printerSettings, "printable_height") ? printerSettings.printable_height : "256";
  let height: number;
  try {
    if (Array.isArray(rawHeight) && rawHeight.length === 0) throw new Error("IndexError");
    height = pyFloat(Array.isArray(rawHeight) ? rawHeight[0] : rawHeight);
    if (!Number.isFinite(height) || height <= 0) height = 256.0;
  } catch {
    height = 256.0;
  }

  width = Math.min(Math.max(width, 10.0), MAX_BUILD_DIMENSION_MM);
  depth = Math.min(Math.max(depth, 10.0), MAX_BUILD_DIMENSION_MM);
  height = Math.min(Math.max(height, 10.0), MAX_BUILD_DIMENSION_MM);
  return [[new PyFloat(pyRound(width, 3)), new PyFloat(pyRound(depth, 3)), new PyFloat(pyRound(height, 3))], polygon];
}

interface Entry {
  vendor: string;
  kind: string;
  name: string;
  path: string;
  instantiation?: boolean;
  data: Dict;
}

function get(d: Dict, key: string, fallback: Json = null): Json {
  return Object.hasOwn(d, key) ? d[key] : fallback;
}

/** str(value), where value is str or a list element. */
function firstStr(val: Json, fallback = ""): string {
  if (Array.isArray(val) && val.length) return pyStr(val[0]);
  return val !== null && val !== undefined ? pyStr(val) : fallback;
}

/** Python's (a, b, ...) tuple ordering for numbers and strings. */
function cmpTuple(a: (number | string)[], b: (number | string)[]): number {
  for (let i = 0; i < a.length; i++) {
    const x = a[i];
    const y = b[i];
    const c = typeof x === "string" ? cmpStr(x, y as string) : (x as number) < (y as number) ? -1 : (x as number) > (y as number) ? 1 : 0;
    if (c !== 0) return c;
  }
  return 0;
}

export class ProfileCatalog {
  readonly root: string;
  readonly assetsDir: string;
  readonly provenance: Dict;
  readonly vendors: Dict;
  readonly machineModels: Map<string, Dict>;
  readonly profiles: Map<string, Entry>;
  readonly listByKind: Record<string, Entry[]> = { machine: [], process: [], filament: [] };
  readonly settingsDoc: Dict;
  readonly settingsMeta: Map<string, Dict>;
  readonly restrictedKeys: Set<string>;
  readonly metadataKeys: Set<string>;
  readonly nativeDefaults: Dict;
  private byKindName = new Map<string, Entry[]>();
  private flattenCache = new Map<string, Dict>();
  private compatibleCache = new Map<string, Dict>();

  constructor(root: string = ROOT) {
    this.root = root;
    this.assetsDir = join(root, "assets");
    const gzPath = join(root, "catalog.json.gz");
    const defaultsPath = join(root, "native_defaults.json");
    let raw: Dict;
    if (isFile(gzPath)) {
      raw = JSON.parse(new TextDecoder().decode(gunzipSync(readFileSync(gzPath))));
    } else {
      raw = { provenance: {}, vendors: {}, machine_models: {}, profiles: {} };
    }
    this.provenance = raw.provenance ?? {};
    this.vendors = raw.vendors ?? {};
    this.machineModels = new Map(Object.entries(raw.machine_models ?? {}));
    this.profiles = new Map(Object.entries(raw.profiles ?? {}));

    for (const entry of this.profiles.values()) {
      const kind = entry.kind;
      const key = `${kind}\0${entry.name}`;
      const list = this.byKindName.get(key);
      if (list) list.push(entry);
      else this.byKindName.set(key, [entry]);
      if (Object.hasOwn(this.listByKind, kind)) this.listByKind[kind].push(entry);
    }

    if (isFile(defaultsPath)) {
      this.settingsDoc = JSON.parse(readFileSync(defaultsPath, "utf-8"));
    } else {
      this.settingsDoc = { provenance: this.provenance, settings: {}, limitations: [] };
    }
    this.settingsMeta = new Map(Object.entries(this.settingsDoc.settings ?? {}));
    this.restrictedKeys = new Set();
    this.metadataKeys = new Set();
    this.nativeDefaults = {};
    for (const [k, v] of this.settingsMeta) {
      if (v.classification === "restricted") this.restrictedKeys.add(k);
      if (v.classification === "metadata_not_toolpath") this.metadataKeys.add(k);
      if (v.classification === "native_exportable" && v.native_default !== null && v.native_default !== undefined) {
        this.nativeDefaults[k] = v.native_default;
      }
    }
  }

  listVendors(): Dict[] {
    return Object.values(this.vendors).sort((a, b) => cmpStr(lower(a.id), lower(b.id)));
  }

  searchProfiles(opts: {
    kind: string | null;
    vendor: string | null;
    q: string | null;
    instantiableOnly: boolean;
    offset: number | bigint;
    limit: number | bigint;
  }): Dict {
    const { kind, vendor, q, instantiableOnly, offset, limit } = opts;
    if (kind !== null && !KINDS.includes(kind as (typeof KINDS)[number])) {
      throw new ValueError("kind must be machine, process, or filament");
    }
    if (offset < 0) throw new ValueError("offset must be >= 0");
    if (!(1 <= limit && limit <= 100)) throw new ValueError("limit must be between 1 and 100");

    const source = kind ? this.listByKind[kind] : KINDS.flatMap((k) => this.listByKind[k]);
    const qTokens = split(q ?? "").filter(Boolean).map(lower);
    const vendorNorm = vendor ? strip(vendor) : null;

    const matched: Entry[] = [];
    for (const entry of source) {
      if (vendorNorm && lower(entry.vendor) !== lower(vendorNorm)) continue;
      if (instantiableOnly && !entry.instantiation) continue;
      if (qTokens.length) {
        const hay = lower(`${entry.vendor} ${entry.name}`);
        if (!qTokens.every((tok) => hay.includes(tok))) continue;
      }
      matched.push(entry);
    }

    const start = Number(offset);
    const page = matched.slice(start, start + Number(limit));
    return {
      profiles: page.map((e) => ({
        vendor: e.vendor,
        kind: e.kind,
        name: e.name,
        path: e.path,
        instantiation: e.instantiation ?? false,
      })),
      total: matched.length,
      offset,
      limit,
      provenance: this.provenance,
    };
  }

  findEntry(vendor: string, kind: string, name: string): Entry | null {
    const direct = this.profiles.get(`${vendor}/${kind}/${name}`);
    if (direct) return direct;
    if (kind === "filament") {
      const shared = this.profiles.get(`OrcaFilamentLibrary/filament/${name}`);
      if (shared) return shared;
    }
    const candidates = this.byKindName.get(`${kind}\0${name}`);
    if (candidates && candidates.length) return candidates[0];
    return null;
  }

  flattenProfile(vendor: string, kind: string, name: string, seenIn?: Set<string>): Dict {
    const cacheKey = `${vendor}\0${kind}\0${name}`;
    const cached = this.flattenCache.get(cacheKey);
    if (cached) return { ...cached };

    const seen = new Set(seenIn ?? []);
    if (seen.has(cacheKey)) throw new ValueError(`Circular inheritance detected at ${vendor}/${kind}/${name}`);
    seen.add(cacheKey);

    const entry = this.findEntry(vendor, kind, name);
    if (!entry) throw new KeyError(`Profile not found: ${vendor}/${kind}/${name}`);

    const data = entry.data;
    const merged: Dict = {};
    const parentVendor = entry.vendor;

    const inherits = get(data, "inherits");
    if (truthy(inherits)) {
      if (typeof inherits === "string") {
        Object.assign(merged, this.flattenProfile(parentVendor, kind, inherits, seen));
      } else if (Array.isArray(inherits)) {
        for (const parentName of inherits) {
          if (typeof parentName === "string" && parentName) {
            Object.assign(merged, this.flattenProfile(parentVendor, kind, parentName, seen));
          }
        }
      }
    }

    const includes = get(data, "include");
    if (Array.isArray(includes)) {
      for (const inc of includes) {
        if (typeof inc === "string" && inc) Object.assign(merged, this.flattenProfile(parentVendor, kind, inc, seen));
      }
    }

    Object.assign(merged, data);
    delete merged.inherits;
    delete merged.include;
    if (!Object.hasOwn(merged, "type")) merged.type = kind;
    if (!Object.hasOwn(merged, "name")) merged.name = entry.name;
    if (!Object.hasOwn(merged, "from")) merged.from = get(data, "from", "system");
    merged.instantiation = "true";

    for (const rk of Object.keys(merged)) {
      if (this.restrictedKeys.has(rk)) delete merged[rk];
    }

    this.flattenCache.set(cacheKey, merged);
    return { ...merged };
  }

  private assetUrl(vendor: string, filename: string): string | null {
    if (!filename) return null;
    // Path(filename).name must equal filename: a single path component.
    if (filename.includes("/") || filename === "." || filename === "..") return null;
    if (isFile(join(this.assetsDir, vendor, filename))) return `/v2/assets/${vendor}/${filename}`;
    return null;
  }

  getMachineModelInfo(vendor: string, printerModel: Json, flattenedMachine: Dict): Dict {
    // `printer_model or str(...)`: a truthy argument is used as is, even when it is not a str.
    const modelName = truthy(printerModel) ? printerModel : pyStr(truthy(flattenedMachine.printer_model) ? flattenedMachine.printer_model : "");
    const rawModel = this.machineModels.get(`${vendor}/${pyStr(modelName)}`) ?? {};
    const s = (key: string) => (truthy(rawModel[key]) ? pyStr(rawModel[key]) : "");
    const bedModel = s("bed_model");
    const bedTexture = s("bed_texture");
    let hotendModel = s("hotend_model");
    if (!hotendModel && vendor === "BBL") hotendModel = "bbl-3dp-hotend.stl";

    const parts = (key: string) => s(key).split(";").map(strip).filter(Boolean);
    return {
      name: modelName,
      vendor,
      family: s("family"),
      model_id: s("model_id"),
      bed_model: bedModel || null,
      bed_texture: bedTexture || null,
      hotend_model: hotendModel || null,
      bed_model_url: this.assetUrl(vendor, bedModel),
      bed_texture_url: this.assetUrl(vendor, bedTexture),
      hotend_model_url: this.assetUrl(vendor, hotendModel),
      default_bed_type: s("default_bed_type") || "Textured PEI Plate",
      not_support_bed_types: parts("not_support_bed_type"),
      nozzle_diameters: parts("nozzle_diameter"),
      default_materials: parts("default_materials"),
    };
  }

  getProfileDetail(vendor: string, kind: string, name: string): Dict {
    const entry = this.findEntry(vendor, kind, name);
    if (!entry) throw new KeyError(`Profile not found: ${vendor}/${kind}/${name}`);
    const flattened = this.flattenProfile(entry.vendor, kind, entry.name);
    const info: Dict = {
      vendor: entry.vendor,
      kind,
      name: entry.name,
      path: entry.path,
      instantiation: entry.instantiation ?? false,
      settings: flattened,
    };
    if (kind === "machine") {
      const [bv, poly] = parseBuildVolume(flattened);
      info.build_volume_mm = bv;
      info.printable_area_polygon = poly;
      info.bed_exclude_area_polygon = parsePolygonList(flattened.bed_exclude_area);
      info.machine_model = this.getMachineModelInfo(entry.vendor, get(flattened, "printer_model"), flattened);
    }
    return info;
  }

  getCompatibleProfiles(vendor: string, machineName: string): Dict {
    const entry = this.findEntry(vendor, "machine", machineName);
    if (!entry) throw new KeyError(`Machine profile not found: ${vendor}/${machineName}`);
    const realVendor = entry.vendor;
    const realName = entry.name;
    const cacheKey = `${realVendor}\0${realName}`;
    const cached = this.compatibleCache.get(cacheKey);
    if (cached) return cached;

    const flattened = this.flattenProfile(realVendor, "machine", realName);
    const [bv, poly] = parseBuildVolume(flattened);
    const excludePoly = parsePolygonList(flattened.bed_exclude_area);
    const printerModel = truthy(flattened.printer_model) ? pyStr(flattened.printer_model) : "";
    const printerVariant = truthy(flattened.printer_variant) ? pyStr(flattened.printer_variant) : "";
    const machineModel = this.getMachineModelInfo(realVendor, printerModel, flattened);
    const recommendedMaterials = new Set<string>(machineModel.default_materials ?? []);

    const firstOf = (raw: Json) =>
      Array.isArray(raw) && raw.length ? raw[0] : typeof raw === "string" ? raw : "";
    const defaultPrint = firstOf(get(flattened, "default_print_profile"));
    const defaultFilament = firstOf(get(flattened, "default_filament_profile"));

    const nozzleVariants: Dict[] = [];
    if (printerModel) {
      for (const m of this.listByKind.machine) {
        if (m.vendor !== realVendor || !m.instantiation) continue;
        let mf: Dict;
        try {
          mf = this.flattenProfile(m.vendor, "machine", m.name);
        } catch (exc) {
          if (exc instanceof KeyError) continue;
          throw exc;
        }
        if ((truthy(mf.printer_model) ? pyStr(mf.printer_model) : "") === printerModel) {
          const ndRaw = get(mf, "nozzle_diameter", ["0.4"]);
          const nd = pyStr(Array.isArray(ndRaw) && ndRaw.length ? ndRaw[0] : ndRaw);
          nozzleVariants.push({ vendor: m.vendor, name: m.name, nozzle_diameter: nd });
        }
      }
      const sortKey = (x: Dict): [number, string] => {
        const nd: string = x.nozzle_diameter;
        const isDigits = /^[0-9]+$/.test(nd.replace(".", "")) ;
        return [isDigits ? parseFloatStr(nd) : 99.0, x.name];
      };
      nozzleVariants.sort((a, b) => cmpTuple(sortKey(a), sortKey(b)));
    }

    const processes: Dict[] = [];
    for (const p of this.listByKind.process) {
      if (p.vendor !== realVendor || !p.instantiation) continue;
      let pf: Dict;
      try {
        pf = this.flattenProfile(p.vendor, "process", p.name);
      } catch (exc) {
        if (exc instanceof KeyError) continue;
        throw exc;
      }
      const cp = get(pf, "compatible_printers");
      if (Array.isArray(cp) && cp.length) {
        if (!cp.some((x: Json) => pyEqual(x, realName))) continue;
      } else if (cp !== null) {
        continue;
      }
      const lhRaw = get(pf, "layer_height", "0.2");
      let lh: number;
      try {
        lh = pyFloat(Array.isArray(lhRaw) ? lhRaw[0] : lhRaw);
      } catch {
        lh = 0.2;
      }
      processes.push({ vendor: p.vendor, name: p.name, layer_height: new PyFloat(lh), is_default: p.name === defaultPrint });
    }
    processes.sort((a, b) => cmpTuple([a.layer_height.value, a.name], [b.layer_height.value, b.name]));

    const filaments: Dict[] = [];
    for (const fl of this.listByKind.filament) {
      if ((fl.vendor !== realVendor && fl.vendor !== "OrcaFilamentLibrary") || !fl.instantiation) continue;
      let ff: Dict;
      try {
        ff = this.flattenProfile(fl.vendor, "filament", fl.name);
      } catch (exc) {
        if (exc instanceof KeyError) continue;
        throw exc;
      }
      const cp = get(ff, "compatible_printers");
      if (Array.isArray(cp) && cp.length) {
        if (!cp.some((x: Json) => pyEqual(x, realName))) continue;
      } else if (fl.vendor !== realVendor) {
        continue;
      } else if (cp !== null) {
        continue;
      }
      const bedTemp = [ff.textured_plate_temp, ff.hot_plate_temp, ff.cool_plate_temp].find(truthy);
      filaments.push({
        vendor: fl.vendor,
        name: fl.name,
        filament_type: firstStr(get(ff, "filament_type"), "PLA"),
        filament_vendor: firstStr(get(ff, "filament_vendor"), fl.vendor),
        nozzle_temp: firstStr(get(ff, "nozzle_temperature"), "220"),
        bed_temp: firstStr(bedTemp ?? get(ff, "cool_plate_temp"), "55"),
        is_default: fl.name === defaultFilament,
        is_recommended: recommendedMaterials.has(fl.name) || fl.name === defaultFilament,
      });
    }
    const rank = (x: Dict) => (x.is_default ? 0 : x.is_recommended ? 1 : 2);
    filaments.sort((a, b) => cmpTuple([rank(a), a.filament_type, a.name], [rank(b), b.filament_type, b.name]));

    const result: Dict = {
      vendor: realVendor,
      machine: realName,
      printer_model: printerModel,
      printer_variant: printerVariant,
      build_volume_mm: bv,
      printable_area_polygon: poly,
      bed_exclude_area_polygon: excludePoly,
      machine_model: machineModel,
      nozzle_variants: nozzleVariants,
      default_print_profile: defaultPrint,
      default_filament_profile: defaultFilament,
      settings: flattened,
      processes,
      filaments,
      provenance: this.provenance,
    };
    this.compatibleCache.set(cacheKey, result);
    return result;
  }

  private validateSection(sectionName: string, kind: string, spec: Json, issues: Issue[]): [Dict, string[]] {
    if (!isDict(spec)) {
      issues.push({ section: sectionName, code: "invalid_section", message: `${sectionName} must be an object` });
      return [{}, []];
    }
    const hasProfile = Object.hasOwn(spec, "profile");
    const hasSettings = Object.hasOwn(spec, "settings");
    if (hasProfile === hasSettings) {
      issues.push({
        section: sectionName,
        code: "mutually_exclusive_source",
        message: `${sectionName} must provide either 'profile' or 'settings', not both`,
      });
      return [{}, []];
    }

    const allowed = hasProfile ? new Set(["profile", "overrides"]) : new Set(["settings"]);
    const extra = Object.keys(spec).filter((k) => !allowed.has(k));
    if (extra.length) {
      issues.push({
        section: sectionName,
        code: "unknown_section_keys",
        message: `Unexpected keys in ${sectionName}: ${repr(sortedStrings(extra))}`,
      });
      return [{}, []];
    }

    const explicitFields: string[] = [];

    if (hasProfile) {
      const prof: Json = spec.profile;
      if (!isDict(prof) || typeof get(prof, "vendor") !== "string" || typeof get(prof, "name") !== "string") {
        issues.push({
          section: sectionName,
          code: "invalid_profile_ref",
          message: `${sectionName}.profile requires string 'vendor' and 'name'`,
        });
        return [{}, []];
      }
      let resolved: Dict;
      try {
        resolved = this.flattenProfile(prof.vendor as string, kind, prof.name as string);
      } catch (exc) {
        if (exc instanceof KeyError || exc instanceof ValueError) {
          issues.push({ section: sectionName, code: "profile_not_found", message: excStr(exc) });
          return [{}, []];
        }
        throw exc;
      }

      const rawOverrides = get(spec, "overrides");
      const overrides = truthy(rawOverrides) ? rawOverrides : {};
      if (!isDict(overrides)) {
        issues.push({ section: sectionName, code: "invalid_overrides", message: "overrides must be an object" });
        return [{}, []];
      }

      for (const [key, val] of Object.entries(overrides)) {
        if (key === "inherits" || key === "include") {
          issues.push({ section: sectionName, field: key, code: "disallowed_inheritance", message: `Cannot override '${key}'` });
          continue;
        }
        if (this.restrictedKeys.has(key)) {
          issues.push({ section: sectionName, field: key, code: "restricted_field", message: `Setting '${key}' is restricted` });
          continue;
        }
        if (this.settingsMeta.size && !this.settingsMeta.has(key)) {
          issues.push({ section: sectionName, field: key, code: "unknown_field", message: `Unknown Orca setting '${key}'` });
          continue;
        }
        const meta = this.settingsMeta.get(key);
        if (meta && meta.classification === "official_not_native_exportable") {
          issues.push({
            section: sectionName,
            field: key,
            code: "not_native_exportable",
            message: `Setting '${key}' is not supported by native OrcaSlicer CLI`,
          });
          continue;
        }
        if (!isOrcaValue(val)) {
          issues.push({
            section: sectionName,
            field: key,
            code: "invalid_value_type",
            message: `Setting '${key}' must be a string or list of strings`,
          });
          continue;
        }
        setOwn(resolved, key, val);
        explicitFields.push(key);
      }
      return [resolved, explicitFields];
    }

    const rawSettings = spec.settings;
    if (!isDict(rawSettings) || !truthy(rawSettings)) {
      issues.push({ section: sectionName, code: "invalid_settings", message: "settings must be a non-empty object" });
      return [{}, []];
    }

    const resolved: Dict = {};
    for (const [key, val] of Object.entries(rawSettings)) {
      if (key === "inherits" || key === "include") {
        issues.push({ section: sectionName, field: key, code: "unresolved_inheritance", message: `settings cannot contain '${key}'` });
        continue;
      }
      if (this.restrictedKeys.has(key)) {
        issues.push({ section: sectionName, field: key, code: "restricted_field", message: `Setting '${key}' is restricted` });
        continue;
      }
      if (this.settingsMeta.size && !this.settingsMeta.has(key)) {
        issues.push({ section: sectionName, field: key, code: "unknown_field", message: `Unknown Orca setting '${key}'` });
        continue;
      }
      if (!isOrcaValue(val)) {
        issues.push({
          section: sectionName,
          field: key,
          code: "invalid_value_type",
          message: `Setting '${key}' must be a string or list of strings`,
        });
        continue;
      }
      setOwn(resolved, key, val);
      explicitFields.push(key);
    }

    if (!Object.hasOwn(resolved, "type")) resolved.type = kind;
    if (!Object.hasOwn(resolved, "name")) resolved.name = `Custom ${kind}`;
    if (!Object.hasOwn(resolved, "from")) resolved.from = "user";
    resolved.instantiation = "true";
    return [resolved, explicitFields];
  }

  resolveConfiguration(payload: Json): [Dict | null, Issue[]] {
    const issues: Issue[] = [];
    if (!isDict(payload)) {
      return [null, [{ code: "invalid_payload", message: "Configuration body must be a JSON object" }]];
    }
    const has = (k: string) => Object.hasOwn(payload, k);

    const allowedTop = new Set(["printer", "process", "filament", "filaments", "bed_type", "placement"]);
    const unknownTop = Object.keys(payload).filter((k) => !allowedTop.has(k));
    if (unknownTop.length) {
      issues.push({ code: "unknown_top_keys", message: `Unexpected top-level keys: ${repr(sortedStrings(unknownTop))}` });
    }

    for (const req of ["printer", "process", "bed_type"]) {
      if (!has(req)) issues.push({ field: req, code: "missing_required", message: `Missing required field '${req}'` });
    }
    if (!has("filament") && !has("filaments")) {
      issues.push({ field: "filament", code: "missing_required", message: "Provide 'filament' or 'filaments'" });
    }

    const bedType = get(payload, "bed_type");
    if (typeof bedType !== "string" || !ALLOWED_BED_TYPES.has(bedType)) {
      issues.push({
        field: "bed_type",
        code: "invalid_bed_type",
        message: `bed_type must be one of: ${repr(sortedStrings(ALLOWED_BED_TYPES))}`,
      });
    }

    const placement = get(payload, "placement", "arrange");
    if (typeof placement !== "string" || !ALLOWED_PLACEMENTS.has(placement)) {
      issues.push({
        field: "placement",
        code: "invalid_placement",
        message: `placement must be one of: ${repr(sortedStrings(ALLOWED_PLACEMENTS))}`,
      });
    }

    const [printerRes, printerExplicit] = has("printer")
      ? this.validateSection("printer", "machine", payload.printer, issues)
      : [{}, [] as string[]];
    const [processRes, processExplicit] = has("process")
      ? this.validateSection("process", "process", payload.process, issues)
      : [{}, [] as string[]];

    let filamentRes: Dict = {};
    let filamentExplicit: string[] = [];
    let filamentsList: Dict[] = [];
    let filamentsExplicit: string[][] = [];

    if (has("filaments")) {
      const rawList = payload.filaments;
      if (!Array.isArray(rawList) || !(rawList.length >= 1 && rawList.length <= 16)) {
        issues.push({ field: "filaments", code: "invalid_filaments", message: "filaments must be a list of 1 to 16 filament specs" });
      } else {
        rawList.forEach((fspec: Json, idx: number) => {
          const [fres, fexp] = this.validateSection(`filaments[${idx}]`, "filament", fspec, issues);
          filamentsList.push(fres);
          filamentsExplicit.push(fexp);
        });
        if (filamentsList.length) {
          filamentRes = filamentsList[0];
          filamentExplicit = filamentsExplicit[0];
        }
      }
    } else if (has("filament")) {
      [filamentRes, filamentExplicit] = this.validateSection("filament", "filament", payload.filament, issues);
      if (truthy(filamentRes)) {
        filamentsList = [filamentRes];
        filamentsExplicit = [filamentExplicit];
      }
    }

    if (issues.length) return [null, issues];

    const [buildVolumeMm, bedPolygon] = parseBuildVolume(printerRes);

    const resolvedBundle: Dict = {
      printer: printerRes,
      process: processRes,
      filament: filamentRes,
      filaments: filamentsList,
      bed_type: bedType,
    };
    const expandedBytes = canonicalJson(resolvedBundle).length;
    if (expandedBytes > MAX_EXPANDED_CONFIG_BYTES) {
      return [null, [{ code: "expanded_too_large", message: `Resolved configuration (${expandedBytes} bytes) exceeds 2 MiB limit` }]];
    }

    const uniqueSorted = (xs: string[]) => sortedStrings(new Set(xs));
    const result: Dict = {
      id: canonicalSha256(payload),
      requested: payload,
      resolved: resolvedBundle,
      resolved_sha256: canonicalSha256(resolvedBundle),
      explicit_fields: {
        printer: uniqueSorted(printerExplicit),
        process: uniqueSorted(processExplicit),
        filament: uniqueSorted(filamentExplicit),
        filaments: filamentsExplicit.map(uniqueSorted),
      },
      placement,
      build_volume_mm: buildVolumeMm,
      printable_area_polygon: bedPolygon,
      validation: { valid: true, stage: "static", issues: [] },
      defaults_policy: "pinned_native_defaults",
      provenance: this.provenance,
      limitations: this.settingsDoc.limitations ?? [],
    };
    return [result, []];
  }

  /** field_evidence comparing resolved and explicit settings against Orca's exported settings. */
  compareEffectiveSettings(resolvedBundle: Dict, explicitFields: Dict, exported: Dict): [Dict, Dict[]] {
    const fieldsReport: Dict = {};
    const explicitMismatches: Dict[] = [];

    for (const section of ["printer", "process", "filament"]) {
      const sectionResolved: Dict = truthy(resolvedBundle[section]) ? resolvedBundle[section] : {};
      const sectionExplicit = new Set<string>(truthy(explicitFields[section]) ? explicitFields[section] : []);
      for (const [key, expected] of Object.entries(sectionResolved)) {
        const isExplicit = sectionExplicit.has(key);
        const meta = this.settingsMeta.get(key) ?? {};
        const classification = Object.hasOwn(meta, "classification") ? meta.classification : "unknown";

        let status: string;
        let actual: Json;
        if (classification === "metadata_not_toolpath" || this.metadataKeys.has(key)) {
          status = "metadata_not_toolpath";
          actual = get(exported, key);
        } else if (!Object.hasOwn(exported, key)) {
          status = "not_exported";
          actual = null;
        } else {
          actual = exported[key];
          status = valuesEquivalent(expected, actual) ? "loaded_value_matches" : "native_value_changed";
        }

        setOwn(fieldsReport, `${section}.${key}`, {
          section,
          key,
          explicit: isExplicit,
          expected,
          exported: actual,
          status,
        });
        if (isExplicit && (status === "not_exported" || status === "native_value_changed")) {
          explicitMismatches.push({ section, key, expected, exported: actual, status });
        }
      }
    }
    return [{ fields: fieldsReport, explicit_mismatch_count: explicitMismatches.length }, explicitMismatches];
  }
}

function setOwn(obj: Dict, key: string, value: Json) {
  if (key === "__proto__") Object.defineProperty(obj, key, { value, enumerable: true, writable: true, configurable: true });
  else obj[key] = value;
}

function isFile(path: string): boolean {
  try {
    return existsSync(path) && statSync(path).isFile();
  } catch {
    return false;
  }
}
