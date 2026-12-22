import type {
  BackendHealth,
  BedType,
  CompatibleProfilesResponse,
  FilamentSlot,
  GeometryData,
  MachineModelInfo,
  OrcaSettingsMap,
  OrcaValue,
  ParsedGcode,
  Plate,
  ProfileRef,
  SceneObject,
  SliceJobRecord,
  SubPart,
  SubPartType,
} from "./types";
import { createOrcaApi, type OrcaApi, type OrcaApiOptions } from "./lib/api";
import {
  createPrimitiveGeometry,
  createTextGeometry,
  cutGeometryAtZ,
  exportBinarySTL,
  exportPlateToBinarySTL,
  getObjectMatrix,
  groundObjectPosition,
  mirrorGeometry,
  parseOBJ,
  parseSTL,
  type PrimitiveKind,
  splitDisconnectedShells,
  transformPositions,
  uid,
} from "./lib/geometry";
import { arrangeObjectsOnBed } from "./lib/arrange";
import { createSubPart, exportPlateTo3MF, parse3MF } from "./lib/threemf";
import { parseGcode } from "./lib/gcode";
import {
  deserializePlates,
  loadWorkspaceLocal,
  saveWorkspaceLocal,
  serializePlates,
  type PersistedWorkspace,
} from "./lib/storage";
import { FILAMENT_SWATCH_PALETTE } from "./lib/settingsSchema";
import { generateCalibrationModel, type CalibrationId } from "./lib/calibration";

const DEFAULT_BACKEND_URL = "/api";

const DEFAULT_PRINTER: ProfileRef = {
  vendor: "BBL",
  name: "Bambu Lab A1 mini 0.4 nozzle",
};
const DEFAULT_PROCESS: ProfileRef = {
  vendor: "BBL",
  name: "0.20mm Standard @BBL A1M",
};
const DEFAULT_FILAMENT: ProfileRef = {
  vendor: "BBL",
  name: "Bambu PLA Basic @BBL A1M",
};
const DEFAULT_A1M_MODEL: MachineModelInfo = {
  name: "Bambu Lab A1 mini",
  vendor: "BBL",
  family: "BBL-3DP",
  model_id: "N1",
  bed_model: "bbl-3dp-A1M.stl",
  bed_texture: "bbl-3dp-logo.svg",
  hotend_model: "bbl-3dp-hotend.stl",
  bed_model_url: "/v2/assets/BBL/bbl-3dp-A1M.stl",
  bed_texture_url: "/v2/assets/BBL/bbl-3dp-logo.svg",
  hotend_model_url: "/v2/assets/BBL/bbl-3dp-hotend.stl",
  default_bed_type: "Textured PEI Plate",
  not_support_bed_types: ["Cool Plate", "Engineering Plate"],
  nozzle_diameters: ["0.4", "0.2", "0.6", "0.8"],
  default_materials: [],
};

const PERSISTED_KEYS = [
  "printer",
  "printerOverrides",
  "process",
  "processOverrides",
  "bedType",
  "filaments",
  "flushMatrix",
  "plates",
  "activePlateId",
  "backendUrl",
] as const;

export interface OrcaSessionState {
  printer: ProfileRef;
  printerSettings: OrcaSettingsMap;
  printerOverrides: OrcaSettingsMap;
  buildVolume: [number, number, number];
  bedExcludeArea: [number, number][];
  machineModel: MachineModelInfo | null;
  compatibleProfiles: CompatibleProfilesResponse | null;
  process: ProfileRef;
  processSettings: OrcaSettingsMap;
  processOverrides: OrcaSettingsMap;
  bedType: BedType;
  filaments: FilamentSlot[];
  flushMatrix: number[][];
  plates: Plate[];
  activePlateId: string;
  selectedObjectId: string | null;
  selectedSubPartId: string | null;
  canUndo: boolean;
  canRedo: boolean;
  health: BackendHealth | null;
  backendOnline: boolean;
  backendUrl: string;
  bearerToken: string;
  api: OrcaApi;
  slicing: boolean;
  sliceStatusText: string;
  currentJob: SliceJobRecord | null;
  parsedGcode: ParsedGcode | null;
  sliceStale: boolean;
}

export type OrcaNoticeKind = "info" | "error" | "success";

export interface OrcaSessionOptions {
  /** Where the project is loaded from on start and autosaved to. Defaults to IndexedDB; false keeps it in memory. */
  persistence?: false | {
    load: () => Promise<PersistedWorkspace | null>;
    save: (data: PersistedWorkspace) => Promise<void>;
  };
  /** Where the slicing API is mounted, such as "/orca" for an app's own forwarding route. Defaults to "/api". */
  baseUrl?: string;
  /** Replaces the global fetch for API requests. */
  fetch?: typeof fetch;
  /** Extra headers sent with every API request. */
  headers?: OrcaApiOptions["headers"];
  /** Profiles a new project starts with. A printer without a process or filament gets that printer's defaults. */
  defaults?: { printer?: ProfileRef; process?: ProfileRef; filament?: ProfileRef };
  /** Process settings forced onto every slice; `setSettingValue` ignores these keys. */
  lockedProcessSettings?: OrcaSettingsMap;
  /** Color of a new project's first filament, as "#rrggbb". Other values are ignored. Defaults to green. */
  filamentColor?: string;
  /** Receives every user-facing message, such as to show it as a toast. */
  onNotify?: (message: string, kind: OrcaNoticeKind) => void;
  /** Called right before a finished slice's G-code becomes `parsedGcode`. */
  onSliced?: (parsed: ParsedGcode, job: SliceJobRecord) => void;
}

/** A file an export produced; the caller decides how to save it. */
export interface OrcaExport {
  blob: Blob;
  fileName: string;
}

interface HistorySnapshot {
  plates: Plate[];
  activePlateId: string;
  selectedObjectId: string | null;
  selectedSubPartId: string | null;
}

type Update<T> = T | ((prev: T) => T);

function makeDefaultPlate(): Plate {
  return {
    id: "plate-1",
    name: "Plate 1",
    locked: false,
    objects: [],
  };
}

function makeDefaultFilaments(filament: ProfileRef = DEFAULT_FILAMENT, color = "#22c55e"): FilamentSlot[] {
  return [
    {
      id: "fil-1",
      profile: { ...filament },
      color,
      overrides: {},
    },
  ];
}

/**
 * The slicer workspace without a UI: profiles, plates and objects, undo history, the backend
 * connection and slicing. Read it with `getState()` and `subscribe()`; change it with its methods.
 */
export class OrcaSession {
  private state: OrcaSessionState;
  private listeners = new Set<() => void>();
  private readonly persistence: false | { load: () => Promise<PersistedWorkspace | null>; save: (data: PersistedWorkspace) => Promise<void> };
  private readonly fetchImpl?: typeof fetch;
  private readonly headers?: OrcaApiOptions["headers"];
  private readonly baseUrl: string;
  private readonly defaults: { printer: ProfileRef; process: ProfileRef };
  private lockedProcessSettings: OrcaSettingsMap;
  private readonly onNotify?: OrcaSessionOptions["onNotify"];
  private readonly onSliced?: OrcaSessionOptions["onSliced"];

  private undoStack: HistorySnapshot[] = [];
  private redoStack: HistorySnapshot[] = [];
  // After a printer change, which of its default profiles the next printer load applies.
  private autoApplyDefaults: false | { process: boolean; filament: boolean } = false;
  private hydrated = false;
  // Eager background STL staging into native OrcaSlicer (/v2/meshes) keyed by geometry positions array
  private stagedMeshPromises = new WeakMap<Float32Array, Promise<string | null>>();
  private stagedMeshIds = new WeakMap<Float32Array, string>();
  // Meshes whose last staging failed. Background staging skips them, because marking a failure
  // changes `plates`, which would start staging again at once; slicing still retries them.
  private stagingFailed = new WeakSet<Float32Array>();

  // Reactions to state changes run once per microtask against the state they last saw, like effects.
  private seen: OrcaSessionState;
  private reactionsQueued = false;
  private disposed = false;
  private generation = 0;
  private printerLoad = 0;
  private processLoad = 0;
  private healthTimer: ReturnType<typeof setInterval> | undefined;
  private healthDelayTimer: ReturnType<typeof setTimeout> | undefined;
  private saveTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(options: OrcaSessionOptions = {}) {
    this.persistence =
      options.persistence === undefined
        ? { load: () => loadWorkspaceLocal(), save: (data) => saveWorkspaceLocal(data) }
        : options.persistence;
    this.fetchImpl = options.fetch;
    this.headers = options.headers;
    this.baseUrl = options.baseUrl?.trim() || DEFAULT_BACKEND_URL;
    this.lockedProcessSettings = options.lockedProcessSettings ?? {};
    this.onNotify = options.onNotify;
    this.onSliced = options.onSliced;
    const defaults = options.defaults ?? {};
    this.defaults = { printer: defaults.printer ?? DEFAULT_PRINTER, process: defaults.process ?? DEFAULT_PROCESS };
    if (defaults.printer && (!defaults.process || !defaults.filament)) {
      this.autoApplyDefaults = { process: !defaults.process, filament: !defaults.filament };
    }
    this.state = {
      printer: this.defaults.printer,
      printerSettings: {},
      printerOverrides: {},
      buildVolume: [180, 180, 180],
      bedExcludeArea: [],
      machineModel: defaults.printer ? null : DEFAULT_A1M_MODEL,
      compatibleProfiles: null,
      process: this.defaults.process,
      processSettings: {},
      processOverrides: {},
      bedType: "Textured PEI Plate",
      filaments: makeDefaultFilaments(
        defaults.filament,
        /^#[0-9a-f]{6}$/i.test(options.filamentColor ?? "") ? options.filamentColor : undefined
      ),
      flushMatrix: [[0]],
      plates: [makeDefaultPlate()],
      activePlateId: "plate-1",
      selectedObjectId: null,
      selectedSubPartId: null,
      canUndo: false,
      canRedo: false,
      health: null,
      backendOnline: false,
      backendUrl: this.baseUrl,
      bearerToken: "",
      api: this.makeApi(this.baseUrl, ""),
      slicing: false,
      sliceStatusText: "",
      currentJob: null,
      parsedGcode: null,
      sliceStale: false,
    };
    this.seen = this.state;
  }

  getState = (): OrcaSessionState => this.state;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  /** Loads the saved project and the current profiles, and polls backend health every 20 s until `dispose()`. */
  start = () => {
    this.disposed = false;
    const generation = ++this.generation;
    this.seen = this.state;
    void this.refreshHealth();
    clearInterval(this.healthTimer);
    this.healthTimer = setInterval(this.refreshHealth, 20000);
    void this.hydrate(generation);
    void this.loadPrinter();
    void this.loadProcess();
  };

  /** Stops polling, pending autosaves and profile loads. */
  dispose = () => {
    this.disposed = true;
    this.generation++;
    this.printerLoad++;
    this.processLoad++;
    clearInterval(this.healthTimer);
    clearTimeout(this.healthDelayTimer);
    clearTimeout(this.saveTimer);
    this.healthTimer = undefined;
    this.healthDelayTimer = undefined;
    this.saveTimer = undefined;
  };

  // ---- State plumbing

  private makeApi(baseUrl: string, token: string): OrcaApi {
    const trimmed = token.trim();
    const extra = this.headers;
    return createOrcaApi({
      baseUrl,
      fetch: this.fetchImpl,
      headers:
        extra || trimmed
          ? () => ({
              ...(typeof extra === "function" ? extra() : extra),
              ...(trimmed ? { Authorization: `Bearer ${trimmed}` } : {}),
            })
          : undefined,
    });
  }

  private setState(patch: Partial<OrcaSessionState>) {
    const keys = Object.keys(patch) as Array<keyof OrcaSessionState>;
    if (keys.every((k) => Object.is(this.state[k], patch[k]))) return;
    this.state = { ...this.state, ...patch };
    for (const listener of [...this.listeners]) listener();
    if (!this.reactionsQueued) {
      this.reactionsQueued = true;
      queueMicrotask(() => {
        this.reactionsQueued = false;
        this.runReactions();
      });
    }
  }

  private assign<K extends keyof OrcaSessionState>(key: K, value: Update<OrcaSessionState[K]>) {
    const next =
      typeof value === "function"
        ? (value as (prev: OrcaSessionState[K]) => OrcaSessionState[K])(this.state[key])
        : value;
    this.setState({ [key]: next } as Partial<OrcaSessionState>);
  }

  private notify(message: string, kind: OrcaNoticeKind = "info") {
    this.onNotify?.(message, kind);
  }

  private runReactions() {
    const prev = this.seen;
    const s = this.state;
    this.seen = s;
    if (this.disposed) return;
    if (s.printer !== prev.printer) void this.loadPrinter();
    if (s.process !== prev.process) void this.loadProcess();
    const staged = Boolean(s.health?.capabilities?.staged_meshes);
    if (staged && (s.plates !== prev.plates || staged !== Boolean(prev.health?.capabilities?.staged_meshes))) {
      this.stageNewGeometry();
    }
    if (this.hydrated && PERSISTED_KEYS.some((k) => s[k] !== prev[k])) this.scheduleSave();
  }

  private async hydrate(generation: number) {
    if (!this.persistence) return;
    const saved = await this.persistence.load();
    if (generation !== this.generation) return;
    this.hydrated = true;
    if (saved && saved.plates?.length) {
      // A saved project keeps its own profiles instead of the configured defaults.
      this.autoApplyDefaults = false;
      const restoredPlates = deserializePlates(saved.plates);
      const patch: Partial<OrcaSessionState> = {
        printer: saved.printer || this.defaults.printer,
        printerOverrides: saved.printerOverrides || {},
        process: saved.process || this.defaults.process,
        processOverrides: saved.processOverrides || {},
        bedType: saved.bedType || "Textured PEI Plate",
        plates: restoredPlates,
        activePlateId: saved.activePlateId || restoredPlates[0].id,
      };
      if (saved.filaments?.length) patch.filaments = saved.filaments;
      if (saved.flushMatrix?.length) patch.flushMatrix = saved.flushMatrix;
      if (saved.backendUrl) {
        patch.backendUrl = saved.backendUrl;
        patch.api = this.makeApi(saved.backendUrl, "");
      }
      this.setState(patch);
    }
  }

  // Autosave (debounced)
  private scheduleSave() {
    const persistence = this.persistence;
    if (!persistence) return;
    clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => {
      this.saveTimer = undefined;
      const s = this.state;
      void persistence.save({
        version: 1,
        savedAt: Date.now(),
        printer: s.printer,
        printerOverrides: s.printerOverrides,
        process: s.process,
        processOverrides: s.processOverrides,
        bedType: s.bedType,
        filaments: s.filaments.map((f) => ({ ...f, resolvedSettings: undefined })),
        flushMatrix: s.flushMatrix,
        plates: serializePlates(s.plates),
        activePlateId: s.activePlateId,
        backendUrl: s.backendUrl,
      });
    }, 600);
  }

  // Load compatible profiles, machine model assets, build volume, and exclusion area for the printer
  private async loadPrinter() {
    const load = ++this.printerLoad;
    const { printer, api } = this.state;
    try {
      const compat = await api.getCompatibleProfiles({ vendor: printer.vendor, machine: printer.name });
      if (load !== this.printerLoad) return;
      const patch: Partial<OrcaSessionState> = {
        compatibleProfiles: compat,
        printerSettings: compat.settings,
        buildVolume: compat.build_volume_mm,
        bedExcludeArea: compat.bed_exclude_area_polygon || [],
        machineModel: compat.machine_model || null,
      };

      const apply = this.autoApplyDefaults;
      if (apply) {
        this.autoApplyDefaults = false;
        if (!apply.process) {
          // Keep the configured process.
        } else if (compat.default_print_profile) {
          patch.process = { vendor: compat.vendor, name: compat.default_print_profile };
          patch.processOverrides = {};
        } else if (compat.processes.length > 0) {
          patch.process = { vendor: compat.processes[0].vendor, name: compat.processes[0].name };
          patch.processOverrides = {};
        }
        const defFil = compat.default_filament_profile || compat.filaments[0]?.name;
        if (apply.filament && defFil) {
          const filMatch = compat.filaments.find((f) => f.name === defFil);
          const filVendor = filMatch?.vendor || compat.vendor;
          patch.filaments = this.state.filaments.map((slot) => ({
            ...slot,
            profile: { vendor: filVendor, name: defFil },
            overrides: {},
          }));
        }
        const defBed = compat.machine_model?.default_bed_type as BedType | undefined;
        if (defBed) patch.bedType = defBed;
        patch.sliceStale = true;
      }
      this.setState(patch);
    } catch {
      // Fallback to getProfileDetail if compatible endpoint unavailable
      try {
        const detail = await this.state.api.getProfileDetail({ vendor: printer.vendor, kind: "machine", name: printer.name });
        if (load !== this.printerLoad) return;
        const patch: Partial<OrcaSessionState> = { printerSettings: detail.settings };
        if (detail.build_volume_mm) patch.buildVolume = detail.build_volume_mm;
        if (detail.bed_exclude_area_polygon) patch.bedExcludeArea = detail.bed_exclude_area_polygon;
        if (detail.machine_model) patch.machineModel = detail.machine_model;
        this.setState(patch);
      } catch {
        // Keep current defaults if offline
      }
    }
  }

  // Load flattened process profile detail
  private async loadProcess() {
    const load = ++this.processLoad;
    const { process, api } = this.state;
    try {
      const detail = await api.getProfileDetail({ vendor: process.vendor, kind: "process", name: process.name });
      if (load !== this.processLoad) return;
      this.setState({ processSettings: detail.settings });
    } catch {
      // Keep current
    }
  }

  private markMeshes(pos: Float32Array, patch: Partial<SceneObject>, onlyIf?: (o: SceneObject) => boolean) {
    this.setState({
      plates: this.state.plates.map((p) =>
        p.objects.some((o) => o.geometry.positions === pos && (!onlyIf || onlyIf(o)))
          ? {
              ...p,
              objects: p.objects.map((o) => (o.geometry.positions === pos ? { ...o, ...patch } : o)),
            }
          : p
      ),
    });
  }

  private ensureGeometryStaged(geometry: GeometryData): Promise<string | null> {
    if (!this.state.health?.capabilities?.staged_meshes) return Promise.resolve(null);
    const pos = geometry.positions;
    const existingId = this.stagedMeshIds.get(pos);
    if (existingId) return Promise.resolve(existingId);
    const inFlight = this.stagedMeshPromises.get(pos);
    if (inFlight) return inFlight;

    this.stagingFailed.delete(pos);
    this.markMeshes(pos, { meshSyncState: "syncing" }, (o) => o.meshSyncState !== "syncing");

    const promise = (async (): Promise<string | null> => {
      try {
        const stlBytes = exportBinarySTL(pos);
        const res = await this.state.api.stageMeshSTL(stlBytes);
        this.stagedMeshIds.set(pos, res.mesh_id);
        this.markMeshes(pos, { remoteMeshId: res.mesh_id, meshSyncState: "synced" });
        return res.mesh_id;
      } catch {
        this.stagedMeshPromises.delete(pos);
        this.stagingFailed.add(pos);
        this.markMeshes(pos, { meshSyncState: "local" });
        return null;
      }
    })();

    this.stagedMeshPromises.set(pos, promise);
    return promise;
  }

  // Stage any newly imported, added, repaired, split, or restored geometry in the background
  private stageNewGeometry() {
    for (const plate of this.state.plates) {
      for (const obj of plate.objects) {
        const pos = obj.geometry.positions;
        if (!this.stagedMeshIds.has(pos) && !this.stagedMeshPromises.has(pos)) {
          if (!this.stagingFailed.has(pos)) void this.ensureGeometryStaged(obj.geometry);
        } else {
          const knownId = this.stagedMeshIds.get(pos);
          if (knownId && obj.remoteMeshId !== knownId) {
            this.setState({
              plates: this.state.plates.map((p) => ({
                ...p,
                objects: p.objects.map((o) =>
                  o.geometry.positions === pos ? { ...o, remoteMeshId: knownId, meshSyncState: "synced" } : o
                ),
              })),
            });
          }
        }
      }
    }
  }

  private activePlate(): Plate {
    const { plates, activePlateId } = this.state;
    return plates.find((p) => p.id === activePlateId) || plates[0];
  }

  private selectedObject(): SceneObject | null {
    return this.activePlate()?.objects.find((o) => o.id === this.state.selectedObjectId) || null;
  }

  private selectedSubPart(): SubPart | null {
    return this.selectedObject()?.subParts.find((s) => s.id === this.state.selectedSubPartId) || null;
  }

  // ---- Undo / Redo (up to 50 snapshots)

  private snapshot(): HistorySnapshot {
    const { plates, activePlateId, selectedObjectId, selectedSubPartId } = this.state;
    return { plates, activePlateId, selectedObjectId, selectedSubPartId };
  }

  private pushHistory() {
    this.undoStack.push(this.snapshot());
    if (this.undoStack.length > 50) this.undoStack.shift();
    this.redoStack = [];
    this.setState({ canUndo: true, canRedo: false, sliceStale: true });
  }

  undo = () => {
    const prev = this.undoStack.pop();
    if (!prev) return;
    this.redoStack.push(this.snapshot());
    this.setState({ ...prev, canUndo: this.undoStack.length > 0, canRedo: true, sliceStale: true });
  };

  redo = () => {
    const next = this.redoStack.pop();
    if (!next) return;
    this.undoStack.push(this.snapshot());
    this.setState({ ...next, canUndo: true, canRedo: this.redoStack.length > 0, sliceStale: true });
  };

  // ---- Backend

  refreshHealth = async () => {
    try {
      const h = await this.state.api.getHealth();
      this.setState({ health: h, backendOnline: h.status === "ok" });
    } catch {
      this.setState({ backendOnline: false });
    }
  };

  updateBackendConnection = (url: string, token: string) => {
    const clean = url.trim() || this.baseUrl;
    this.setState({ backendUrl: clean, bearerToken: token, api: this.makeApi(clean, token) });
    this.stagedMeshIds = new WeakMap();
    this.stagedMeshPromises = new WeakMap();
    this.stagingFailed = new WeakSet();
    clearTimeout(this.healthDelayTimer);
    this.healthDelayTimer = setTimeout(() => {
      this.healthDelayTimer = undefined;
      void this.refreshHealth();
    }, 50);
  };

  // ---- Profiles & settings

  selectPrinter = (next: ProfileRef) => {
    this.autoApplyDefaults = { process: true, filament: true };
    this.setState({ printer: next, printerOverrides: {} });
  };

  setPrinterOverrides = (value: Update<OrcaSettingsMap>) => this.assign("printerOverrides", value);
  setBuildVolume = (value: Update<[number, number, number]>) => this.assign("buildVolume", value);
  setProcess = (value: Update<ProfileRef>) => this.assign("process", value);
  setProcessOverrides = (value: Update<OrcaSettingsMap>) => this.assign("processOverrides", value);
  setBedType = (value: Update<BedType>) => this.assign("bedType", value);
  setFlushMatrix = (value: Update<number[][]>) => this.assign("flushMatrix", value);
  setActivePlateId = (value: Update<string>) => this.assign("activePlateId", value);
  setSelectedObjectId = (value: Update<string | null>) => this.assign("selectedObjectId", value);
  setSelectedSubPartId = (value: Update<string | null>) => this.assign("selectedSubPartId", value);

  /** Sets a process setting globally, or on the selected object or sub-part when `scope` is "objects". */
  setSettingValue = (key: string, value: OrcaValue | undefined, scope: "global" | "objects") => {
    if (key in this.lockedProcessSettings) return;
    this.setState({ sliceStale: true });
    const selectedObject = this.selectedObject();
    const selectedSubPart = this.selectedSubPart();
    if (scope === "objects" && selectedObject) {
      if (selectedSubPart) {
        const next = { ...selectedSubPart.overrides };
        if (value === undefined) delete next[key];
        else next[key] = value;
        this.updateSubPart(selectedObject.id, selectedSubPart.id, { overrides: next });
      } else {
        const next = { ...selectedObject.overrides };
        if (value === undefined) delete next[key];
        else next[key] = value;
        this.updateObject(selectedObject.id, { overrides: next }, false);
      }
      return;
    }
    const next = { ...this.state.processOverrides };
    if (value === undefined) delete next[key];
    else next[key] = value;
    this.setState({ processOverrides: next });
  };

  /** Replaces the process settings forced onto every slice. */
  setLockedProcessSettings = (locked: OrcaSettingsMap) => {
    const changed = JSON.stringify(locked) !== JSON.stringify(this.lockedProcessSettings);
    this.lockedProcessSettings = locked;
    if (changed) this.setState({ sliceStale: true });
  };

  // ---- Filaments

  addFilamentSlot = () => {
    const { filaments, flushMatrix } = this.state;
    if (filaments.length >= 8) return;
    const idx = filaments.length;
    const slot: FilamentSlot = {
      id: uid("fil"),
      profile: { ...filaments[0].profile },
      color: FILAMENT_SWATCH_PALETTE[idx % FILAMENT_SWATCH_PALETTE.length],
      overrides: {},
    };
    const n = flushMatrix.length + 1;
    this.setState({
      filaments: [...filaments, slot],
      flushMatrix: Array.from({ length: n }, (_, r) =>
        Array.from({ length: n }, (_, c) => (r === c ? 0 : flushMatrix[r]?.[c] ?? 280))
      ),
    });
  };

  removeFilamentSlot = (slotId: string) => {
    const { filaments, flushMatrix } = this.state;
    if (filaments.length <= 1) return;
    const idx = filaments.findIndex((f) => f.id === slotId);
    this.setState({
      filaments: filaments.filter((f) => f.id !== slotId),
      flushMatrix: flushMatrix.filter((_, r) => r !== idx).map((row) => row.filter((_, c) => c !== idx)),
    });
  };

  updateFilamentSlot = (slotId: string, patch: Partial<FilamentSlot>) => {
    this.setState({
      filaments: this.state.filaments.map((f) => (f.id === slotId ? { ...f, ...patch } : f)),
      sliceStale: true,
    });
  };

  syncFilamentsFromAms = (trays: Array<{ material: string; subBrand: string; colorHex: string; empty?: boolean }>) => {
    const loaded = trays.filter((t) => !t.empty).slice(0, 8);
    if (loaded.length === 0) {
      this.notify("No loaded AMS or external spool filaments found on this printer", "info");
      return;
    }
    const compatList = this.state.compatibleProfiles?.filaments || [];
    const fallbackProfile = this.state.filaments[0]?.profile || { vendor: "BBL", name: "Bambu PLA Basic @BBL A1M" };

    const matchProfile = (subBrand: string, material: string) => {
      const sub = subBrand.trim().toLowerCase();
      const mat = material.trim().toLowerCase();
      if (compatList.length > 0) {
        const exactBrand = compatList.find((p) => sub && p.name.toLowerCase().includes(sub));
        if (exactBrand) return { vendor: exactBrand.vendor, name: exactBrand.name };
        const bambuMat = compatList.find(
          (p) => mat && p.name.toLowerCase().includes("bambu") && p.name.toLowerCase().includes(mat)
        );
        if (bambuMat) return { vendor: bambuMat.vendor, name: bambuMat.name };
        const anyMat = compatList.find((p) => mat && p.name.toLowerCase().includes(mat));
        if (anyMat) return { vendor: anyMat.vendor, name: anyMat.name };
      }
      return { ...fallbackProfile };
    };

    const nextSlots: FilamentSlot[] = loaded.map((tray, idx) => ({
      id: `fil-ams-${idx + 1}`,
      profile: matchProfile(tray.subBrand, tray.material),
      color: tray.colorHex,
      overrides: {},
    }));
    this.setState({
      filaments: nextSlots,
      flushMatrix: Array.from({ length: nextSlots.length }, (_, r) =>
        Array.from({ length: nextSlots.length }, (_, c) => (r === c ? 0 : 280))
      ),
      sliceStale: true,
    });
    this.notify(`Synced ${nextSlots.length} filament slot${nextSlots.length === 1 ? "" : "s"} from AMS`, "success");
  };

  // ---- Plates

  addPlate = () => {
    const p: Plate = { id: uid("plate"), name: `Plate ${this.state.plates.length + 1}`, locked: false, objects: [] };
    this.setState({
      plates: [...this.state.plates, p],
      activePlateId: p.id,
      selectedObjectId: null,
      selectedSubPartId: null,
    });
  };

  duplicateActivePlate = () => {
    const activePlate = this.activePlate();
    const copy: Plate = {
      id: uid("plate"),
      name: `${activePlate.name} Copy`,
      locked: false,
      objects: activePlate.objects.map((o) => ({
        ...o,
        id: uid("obj"),
        overrides: { ...o.overrides },
        subParts: o.subParts.map((sp) => ({ ...sp, id: uid("sub"), overrides: { ...sp.overrides } })),
      })),
    };
    this.setState({ plates: [...this.state.plates, copy], activePlateId: copy.id });
  };

  deletePlate = (plateId: string) => {
    const { plates, activePlateId } = this.state;
    if (plates.length <= 1) return;
    const next = plates.filter((p) => p.id !== plateId);
    if (activePlateId === plateId) {
      this.setState({ plates: next, activePlateId: next[0].id, selectedObjectId: null, selectedSubPartId: null });
    } else {
      this.setState({ plates: next });
    }
  };

  newProject = () => {
    this.pushHistory();
    const p = makeDefaultPlate();
    this.setState({
      plates: [p],
      activePlateId: p.id,
      selectedObjectId: null,
      selectedSubPartId: null,
      parsedGcode: null,
      currentJob: null,
      processOverrides: {},
    });
    this.notify("Started a new empty project", "info");
  };

  // ---- Objects

  private updateActivePlateObjects(updater: (objs: SceneObject[]) => SceneObject[], recordHistory = true) {
    if (recordHistory) this.pushHistory();
    else this.setState({ sliceStale: true });
    const activeId = this.activePlate().id;
    this.setState({
      plates: this.state.plates.map((p) => (p.id === activeId ? { ...p, objects: updater(p.objects) } : p)),
    });
  }

  // Add a GeometryData as a new SceneObject on the active plate
  private addObjectFromGeometry(name: string, geometry: GeometryData, preferredXY?: [number, number], filamentIdx = 0) {
    const { buildVolume, filaments } = this.state;
    const cx = preferredXY ? preferredXY[0] : buildVolume[0] / 2;
    const cy = preferredXY ? preferredXY[1] : buildVolume[1] / 2;
    const newObj: SceneObject = {
      id: uid("obj"),
      name,
      geometry,
      position: [Number(cx.toFixed(2)), Number(cy.toFixed(2)), 0],
      rotation: [0, 0, 0],
      scale: [1, 1, 1],
      visible: true,
      filamentIndex: Math.min(filamentIdx, Math.max(0, filaments.length - 1)),
      overrides: {},
      subParts: [],
    };
    this.updateActivePlateObjects((objs) => [...objs, newObj]);
    this.setState({ selectedObjectId: newObj.id, selectedSubPartId: null });
    return newObj;
  }

  /** Adds a primitive to the active plate and selects it. */
  addPrimitive = (kind: PrimitiveKind, size = 25): SceneObject => {
    const names: Record<PrimitiveKind, string> = {
      cube: "Cube",
      cylinder: "Cylinder",
      sphere: "Sphere",
      cone: "Cone",
      torus: "Torus",
      disc: "Disc",
      calibration_cube: "Calibration Cube 20mm",
      benchy_test: "Overhang Boat Test",
    };
    const plateName = this.activePlate().name;
    const geom = createPrimitiveGeometry(kind, size);
    const obj = this.addObjectFromGeometry(names[kind], geom);
    this.notify(`Added ${names[kind]} to ${plateName}`, "success");
    return obj;
  };

  addTextEmboss = (text: string, heightMm: number, depthMm: number): SceneObject => {
    const geom = createTextGeometry(text, heightMm, depthMm);
    const obj = this.addObjectFromGeometry(`Text "${text.trim() || "ORCA"}"`, geom);
    this.notify(`Added embossed text "${text.trim() || "ORCA"}"`, "success");
    return obj;
  };

  /** Imports STL, OBJ and 3MF files onto the active plate and returns the objects it added. */
  importFiles = async (files: FileList | File[]): Promise<SceneObject[]> => {
    const list = Array.from(files);
    const added: SceneObject[] = [];
    for (const file of list) {
      const lower = file.name.toLowerCase();
      try {
        if (lower.endsWith(".stl")) {
          const buf = await file.arrayBuffer();
          const geom = parseSTL(buf);
          added.push(this.addObjectFromGeometry(file.name.replace(/\.stl$/i, ""), geom));
        } else if (lower.endsWith(".obj")) {
          const txt = await file.text();
          const geom = parseOBJ(txt);
          added.push(this.addObjectFromGeometry(file.name.replace(/\.obj$/i, ""), geom));
        } else if (lower.endsWith(".3mf")) {
          const buf = await file.arrayBuffer();
          const items = parse3MF(buf, file.name.replace(/\.3mf$/i, ""));
          for (const item of items) {
            const buildVolume = this.state.buildVolume;
            const withinBed =
              item.worldCenterXY[0] >= 5 &&
              item.worldCenterXY[0] <= buildVolume[0] - 5 &&
              item.worldCenterXY[1] >= 5 &&
              item.worldCenterXY[1] <= buildVolume[1] - 5;
            added.push(
              this.addObjectFromGeometry(
                item.name,
                item.geometry,
                withinBed ? item.worldCenterXY : undefined,
                item.filamentIndex
              )
            );
          }
        } else {
          this.notify(`Unsupported file format: ${file.name} (use STL, OBJ, or 3MF)`, "error");
        }
      } catch (err) {
        this.notify(`Failed to import ${file.name}: ${err instanceof Error ? err.message : String(err)}`, "error");
      }
    }
    if (added.length > 0) {
      this.notify(`Imported ${added.length} model${added.length > 1 ? "s" : ""}`, "success");
    }
    return added;
  };

  updateObject = (objectId: string, patch: Partial<SceneObject>, recordHistory = true) => {
    this.updateActivePlateObjects(
      (objs) => objs.map((o) => (o.id === objectId ? { ...o, ...patch } : o)),
      recordHistory
    );
  };

  deleteSelected = () => {
    const { selectedObjectId, selectedSubPartId } = this.state;
    if (!selectedObjectId) return;
    if (selectedSubPartId) {
      this.updateActivePlateObjects((objs) =>
        objs.map((o) =>
          o.id === selectedObjectId ? { ...o, subParts: o.subParts.filter((s) => s.id !== selectedSubPartId) } : o
        )
      );
      this.setState({ selectedSubPartId: null });
      return;
    }
    this.updateActivePlateObjects((objs) => objs.filter((o) => o.id !== selectedObjectId));
    this.setState({ selectedObjectId: null });
  };

  deleteAllObjectsOnPlate = () => {
    const activePlate = this.activePlate();
    if (activePlate.objects.length === 0) return;
    this.updateActivePlateObjects(() => []);
    this.setState({ selectedObjectId: null, selectedSubPartId: null });
    this.notify(`Cleared all objects from ${activePlate.name}`, "info");
  };

  cloneSelected = (copies = 1) => {
    const selectedObject = this.selectedObject();
    if (!selectedObject) return;
    const buildVolume = this.state.buildVolume;
    const newObjs: SceneObject[] = [];
    for (let i = 0; i < copies; i++) {
      const offset = (selectedObject.geometry.bounds.size[0] + 8) * (i + 1);
      newObjs.push({
        ...selectedObject,
        id: uid("obj"),
        name: `${selectedObject.name} (${i + 2})`,
        position: [
          Math.min(buildVolume[0] - 10, selectedObject.position[0] + offset),
          selectedObject.position[1],
          selectedObject.position[2],
        ],
        overrides: { ...selectedObject.overrides },
        subParts: selectedObject.subParts.map((sp) => ({ ...sp, id: uid("sub"), overrides: { ...sp.overrides } })),
        paintSupport: selectedObject.paintSupport ? new Uint8Array(selectedObject.paintSupport) : undefined,
        paintSeam: selectedObject.paintSeam ? new Uint8Array(selectedObject.paintSeam) : undefined,
        paintColor: selectedObject.paintColor ? new Uint8Array(selectedObject.paintColor) : undefined,
      });
    }
    this.updateActivePlateObjects((objs) => [...objs, ...newObjs]);
    this.setState({ selectedObjectId: newObjs[newObjs.length - 1].id });
    this.notify(`Cloned ${selectedObject.name}`, "success");
  };

  mirrorSelected = (axis: "x" | "y" | "z") => {
    const selectedObject = this.selectedObject();
    if (!selectedObject) return;
    const mirrored = mirrorGeometry(selectedObject.geometry, axis);
    this.updateObject(selectedObject.id, { geometry: mirrored });
    this.notify(`Mirrored ${selectedObject.name} along ${axis.toUpperCase()}`, "info");
  };

  splitSelectedToObjects = () => {
    const selectedObject = this.selectedObject();
    if (!selectedObject) return;
    const worldPos = transformPositions(selectedObject.geometry.positions, getObjectMatrix(selectedObject));
    const shells = splitDisconnectedShells(worldPos);
    if (shells.length <= 1) {
      this.notify("Selected model is a single connected shell", "info");
      return;
    }
    const created: SceneObject[] = shells.map((sh, i) => ({
      id: uid("obj"),
      name: `${selectedObject.name} part ${i + 1}`,
      geometry: sh.geometry,
      position: [Number(sh.centerXY[0].toFixed(2)), Number(sh.centerXY[1].toFixed(2)), 0],
      rotation: [0, 0, 0],
      scale: [1, 1, 1],
      visible: true,
      filamentIndex: selectedObject.filamentIndex,
      overrides: { ...selectedObject.overrides },
      subParts: [],
    }));
    this.updateActivePlateObjects((objs) => [...objs.filter((o) => o.id !== selectedObject.id), ...created]);
    this.setState({ selectedObjectId: created[0].id });
    this.notify(`Split into ${created.length} separate objects`, "success");
  };

  /** Cuts the selected object at `zMm`; returns whether anything was cut. */
  cutSelectedAtZ = (zMm: number, mode: "both" | "upper" | "lower"): boolean => {
    const selectedObject = this.selectedObject();
    if (!selectedObject) return false;
    // Bake current rotation/scale into world coordinates centered at object XY
    const worldPos = transformPositions(selectedObject.geometry.positions, getObjectMatrix(selectedObject));
    const shifted = new Float32Array(worldPos.length);
    for (let i = 0; i < worldPos.length; i += 3) {
      shifted[i] = worldPos[i] - selectedObject.position[0];
      shifted[i + 1] = worldPos[i + 1] - selectedObject.position[1];
      shifted[i + 2] = worldPos[i + 2];
    }
    const { upper, lower } = cutGeometryAtZ({ ...selectedObject.geometry, positions: shifted, triangleCount: Math.floor(shifted.length / 9) }, zMm);
    const next: SceneObject[] = [];
    if ((mode === "both" || mode === "lower") && lower) {
      next.push({
        ...selectedObject,
        id: uid("obj"),
        name: `${selectedObject.name} (Lower)`,
        geometry: lower,
        position: [selectedObject.position[0] - (mode === "both" ? lower.bounds.size[0] * 0.55 + 4 : 0), selectedObject.position[1], 0],
        rotation: [0, 0, 0],
        scale: [1, 1, 1],
        subParts: [],
        paintSupport: undefined,
        paintSeam: undefined,
        paintColor: undefined,
      });
    }
    if ((mode === "both" || mode === "upper") && upper) {
      next.push({
        ...selectedObject,
        id: uid("obj"),
        name: `${selectedObject.name} (Upper)`,
        geometry: upper,
        position: [selectedObject.position[0] + (mode === "both" ? upper.bounds.size[0] * 0.55 + 4 : 0), selectedObject.position[1], 0],
        rotation: [0, 0, 0],
        scale: [1, 1, 1],
        subParts: [],
        paintSupport: undefined,
        paintSeam: undefined,
        paintColor: undefined,
      });
    }
    if (next.length === 0) {
      this.notify("Cut plane did not intersect the model", "error");
      return false;
    }
    this.updateActivePlateObjects((objs) => [...objs.filter((o) => o.id !== selectedObject.id), ...next]);
    this.setState({ selectedObjectId: next[0].id });
    this.notify(`Cut complete (${next.length} part${next.length > 1 ? "s" : ""})`, "success");
    return true;
  };

  arrangeActivePlate = () => {
    const { buildVolume, bedExcludeArea } = this.state;
    const { objects } = this.activePlate();
    if (!objects.length) return;
    const { objects: arranged, changed, turned, unplaced } = arrangeObjectsOnBed(objects, buildVolume, { excludeArea: bedExcludeArea });
    const models = (n: number) => `${n} model${n === 1 ? "" : "s"}`;
    if (changed) this.updateActivePlateObjects(() => arranged);
    if (unplaced) this.notify(`${models(unplaced)} ${unplaced === 1 ? "does" : "do"} not fit on the plate`, "error");
    else if (!changed) this.notify(objects.length === 1 ? "The model is already in place" : "The models are already arranged", "info");
    else this.notify(`Arranged ${models(objects.length)}${turned ? `, turned ${turned} to fit closer` : ""}`, "success");
  };

  centerSelected = () => {
    const selectedObject = this.selectedObject();
    if (!selectedObject) return;
    const buildVolume = this.state.buildVolume;
    const moved = { ...selectedObject, position: [buildVolume[0] / 2, buildVolume[1] / 2, selectedObject.position[2]] as [number, number, number] };
    this.updateObject(selectedObject.id, { position: groundObjectPosition(moved) });
  };

  dropSelectedToBed = () => {
    const selectedObject = this.selectedObject();
    if (!selectedObject) return;
    this.updateObject(selectedObject.id, { position: groundObjectPosition(selectedObject) });
  };

  repairSelectedNative = async () => {
    const selectedObject = this.selectedObject();
    if (!selectedObject) return;
    try {
      this.notify("Repairing mesh with native OrcaSlicer...", "info");
      const stl = exportBinarySTL(selectedObject.geometry.positions);
      const fixed = await this.state.api.nativeMeshRepair(stl);
      const geom = parseSTL(fixed.buffer as ArrayBuffer);
      this.updateObject(selectedObject.id, { geometry: geom });
      this.notify(`Mesh repaired (${geom.triangleCount.toLocaleString()} triangles)`, "success");
    } catch (err) {
      this.notify(`Repair failed: ${err instanceof Error ? err.message : String(err)}`, "error");
    }
  };

  autoOrientSelectedNative = async () => {
    const selectedObject = this.selectedObject();
    if (!selectedObject) return;
    try {
      this.notify("Running native OrcaSlicer auto-orient...", "info");
      const stl = exportBinarySTL(selectedObject.geometry.positions);
      const oriented = await this.state.api.nativeMeshAutoOrient(stl);
      const geom = parseSTL(oriented.buffer as ArrayBuffer);
      this.updateObject(selectedObject.id, { geometry: geom, rotation: [0, 0, 0] });
      this.notify("Auto-oriented for optimal printing", "success");
    } catch (err) {
      this.notify(`Auto-orient failed: ${err instanceof Error ? err.message : String(err)}`, "error");
    }
  };

  /** Adds a modifier or other sub-part to the selected object, selects it and returns it. */
  addSubPartToSelected = (subtype: SubPartType, shape: "cube" | "cylinder" | "sphere" = "cube"): SubPart | null => {
    const selectedObject = this.selectedObject();
    if (!selectedObject) return null;
    const sub = createSubPart(subtype, shape, 16);
    this.updateObject(selectedObject.id, { subParts: [...selectedObject.subParts, sub] });
    this.setState({ selectedSubPartId: sub.id });
    this.notify(`Added ${sub.name} to ${selectedObject.name}`, "success");
    return sub;
  };

  updateSubPart = (objectId: string, subPartId: string, patch: Partial<SubPart>) => {
    this.updateActivePlateObjects((objs) =>
      objs.map((o) =>
        o.id === objectId
          ? { ...o, subParts: o.subParts.map((s) => (s.id === subPartId ? { ...s, ...patch } : s)) }
          : o
      )
    );
  };

  // ---- Calibration

  applyCalibration = (id: CalibrationId, params: Record<string, number | string>): SceneObject => {
    const generated = generateCalibrationModel(id, params);
    this.setState({ processOverrides: { ...this.state.processOverrides, ...generated.recommendedOverrides } });
    const obj = this.addObjectFromGeometry(generated.name, generated.geometry);
    this.notify(generated.note, "success");
    return obj;
  };

  // ---- Exports (the caller saves the returned file)

  exportPlateSTLFile = (): OrcaExport | null => {
    const activePlate = this.activePlate();
    if (!activePlate.objects.some((o) => o.visible)) {
      this.notify("Add a visible model before exporting STL", "error");
      return null;
    }
    const bytes = exportPlateToBinarySTL(activePlate.objects);
    return {
      blob: new Blob([bytes.buffer as ArrayBuffer], { type: "model/stl" }),
      fileName: `${activePlate.name.replace(/\s+/g, "_")}.stl`,
    };
  };

  exportSelectedObjectSTL = (): OrcaExport | null => {
    const selectedObject = this.selectedObject();
    if (!selectedObject) {
      this.notify("Select an object first", "error");
      return null;
    }
    const mat = getObjectMatrix(selectedObject);
    const transformed = transformPositions(selectedObject.geometry.positions, mat);
    const bytes = exportBinarySTL(transformed);
    const safeName = selectedObject.name.replace(/[^a-zA-Z0-9._-]+/g, "_") || "object";
    return { blob: new Blob([bytes.buffer as ArrayBuffer], { type: "model/stl" }), fileName: `${safeName}.stl` };
  };

  exportProject3MFFile = (): OrcaExport | null => {
    const activePlate = this.activePlate();
    if (!activePlate.objects.some((o) => o.visible)) {
      this.notify("Add a visible model before saving 3MF", "error");
      return null;
    }
    const bytes = exportPlateTo3MF(activePlate);
    this.notify("Exported OrcaSlicer .3mf project", "success");
    return {
      blob: new Blob([bytes.buffer as ArrayBuffer], { type: "model/3mf" }),
      fileName: `${activePlate.name.replace(/\s+/g, "_")}.3mf`,
    };
  };

  exportSlicedGcodeFile = (): OrcaExport | null => {
    const { parsedGcode, printer } = this.state;
    if (!parsedGcode) return null;
    return {
      blob: new Blob([parsedGcode.rawText], { type: "text/x.gcode" }),
      fileName: `${this.activePlate().name.replace(/\s+/g, "_")}_${printer.name.replace(/\s+/g, "_")}.gcode`,
    };
  };

  exportSliced3MFFile = async (): Promise<OrcaExport | null> => {
    const currentJob = this.state.currentJob;
    if (!currentJob || currentJob.status !== "succeeded") return null;
    const plateName = this.activePlate().name;
    try {
      const blob = await this.state.api.download3mf(currentJob.id);
      return { blob, fileName: `${plateName.replace(/\s+/g, "_")}.gcode.3mf` };
    } catch (err) {
      this.notify(`Failed to download sliced 3MF: ${err instanceof Error ? err.message : String(err)}`, "error");
      return null;
    }
  };

  getSliced3MFBytes = async (): Promise<Uint8Array> => {
    const currentJob = this.state.currentJob;
    if (!currentJob || currentJob.status !== "succeeded") {
      throw new Error("Slice the active plate before sending to a printer");
    }
    const blob = await this.state.api.download3mf(currentJob.id);
    return new Uint8Array(await blob.arrayBuffer());
  };

  // ---- Slicing with native OrcaSlicer 2.5.0

  sliceActivePlate = async () => {
    const activePlate = this.activePlate();
    const { filaments, printer, printerOverrides, process, processOverrides, bedType, health } = this.state;
    const api = () => this.state.api;
    const visible = activePlate.objects.filter((o) => o.visible);
    if (visible.length === 0) {
      this.notify("Add at least one visible model to the build plate before slicing", "error");
      return;
    }
    // Cleared now and not when the G-code arrives, so an edit made while slicing still marks the result stale.
    this.setState({ slicing: true, sliceStale: false, sliceStatusText: "Configuring OrcaSlicer 2.5.0..." });
    try {
      // Build full configuration payload
      const hasMultiFilament = filaments.length > 1;
      const hasPerObjectFeatures =
        visible.length > 1 ||
        visible.some(
          (o) =>
            o.subParts.length > 0 ||
            Object.keys(o.overrides).length > 0 ||
            o.filamentIndex > 0 ||
            Boolean(o.paintSupport) ||
            Boolean(o.paintSeam) ||
            Boolean(o.paintColor)
        );

      const effectiveProcessOverrides = { ...processOverrides, ...this.lockedProcessSettings };
      const filamentSpecs = filaments.map((f) => ({
        profile: f.profile,
        overrides: {
          ...f.overrides,
          filament_colour: [f.color],
        },
      }));

      const configPayload = {
        printer: {
          profile: printer,
          ...(Object.keys(printerOverrides).length ? { overrides: printerOverrides } : {}),
        },
        process: {
          profile: process,
          ...(Object.keys(effectiveProcessOverrides).length ? { overrides: effectiveProcessOverrides } : {}),
        },
        ...(hasMultiFilament ? { filaments: filamentSpecs } : { filament: filamentSpecs[0] }),
        bed_type: bedType,
        placement: "preserve_xy" as const,
      };

      const cfg = await api().createConfiguration(configPayload);

      // Zero-upload fast path: if meshes were already eagerly staged on import/add and there are no
      // painted faces or sub-parts requiring custom 3MF attributes, submit a tiny JSON job referencing
      // the pre-staged mesh IDs (automatically falling back to direct STL/3MF upload on 404 cache miss).
      const hasComplex3mfOnly = visible.some(
        (o) =>
          o.subParts.length > 0 ||
          Boolean(o.paintSupport) ||
          Boolean(o.paintSeam) ||
          Boolean(o.paintColor)
      );

      let job: SliceJobRecord | null = null;
      if (health?.capabilities?.staged_meshes && !hasComplex3mfOnly) {
        const needsAwait = visible.some((o) => !this.stagedMeshIds.has(o.geometry.positions));
        if (needsAwait) {
          this.setState({ sliceStatusText: "Finishing background sync..." });
        }
        const meshIds = await Promise.all(visible.map((o) => this.ensureGeometryStaged(o.geometry)));
        if (meshIds.every((id): id is string => Boolean(id))) {
          this.setState({ sliceStatusText: "Submitting slice job..." });
          job = await api().submitStagedSliceJob(
            cfg.id,
            visible.map((o, idx) => ({
              mesh_id: meshIds[idx],
              name: o.name,
              position: o.position,
              rotation: o.rotation,
              scale: o.scale,
              filament_index: o.filamentIndex,
              ...(Object.keys(o.overrides).length ? { overrides: o.overrides } : {}),
            }))
          );
          if (!job) {
            // Backend cache evicted or restarted; clear stale IDs and fall back cleanly
            for (const o of visible) {
              this.stagedMeshIds.delete(o.geometry.positions);
              this.stagedMeshPromises.delete(o.geometry.positions);
            }
          }
        }
      }

      if (!job) {
        const use3mf = Boolean(health?.capabilities?.threemf) && hasPerObjectFeatures;
        this.setState({ sliceStatusText: use3mf ? "Packaging 3MF plate..." : "Exporting plate geometry..." });
        const payloadBytes = use3mf ? exportPlateTo3MF(activePlate) : exportPlateToBinarySTL(visible);

        this.setState({ sliceStatusText: "Uploading to native OrcaSlicer..." });
        job = await api().submitSliceJob(cfg.id, payloadBytes, use3mf ? "3mf" : "stl");
      }
      this.setState({ currentJob: job, sliceStatusText: "Slicing toolpaths..." });

      const deadline = Date.now() + 240_000;
      while ((job.status === "queued" || job.status === "running" || job.status === "uploading") && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 350));
        job = await api().getJob(job.id);
        this.setState({ currentJob: job });
        if (job.status === "queued") this.setState({ sliceStatusText: "Queued in OrcaSlicer..." });
        else if (job.status === "running") this.setState({ sliceStatusText: "Slicing with OrcaSlicer 2.5.0..." });
      }

      if (job.status !== "succeeded") {
        throw new Error(job.error || `Slicing ended with status: ${job.status}`);
      }

      this.setState({ sliceStatusText: "Parsing G-code preview..." });
      const gcodeText = await api().downloadGcode(job.id, 1);
      const parsed = parseGcode(gcodeText);
      this.onSliced?.(parsed, job);
      this.setState({ parsedGcode: parsed });

      const timeStr = job.summary?.estimated_print_time || parsed.stats.estimatedTimeLabel;
      const gramsStr = job.summary?.filament_used_grams || parsed.stats.filamentGrams.toFixed(2);
      this.notify(`Sliced ${parsed.layers.length} layers · ${timeStr} · ${gramsStr} g`, "success");
    } catch (err) {
      this.setState({ sliceStale: true });
      this.notify(`Slice failed: ${err instanceof Error ? err.message : String(err)}`, "error");
    } finally {
      this.setState({ slicing: false, sliceStatusText: "" });
    }
  };
}
