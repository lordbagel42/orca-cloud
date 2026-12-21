import type { OrcaSettingsMap, PrepareTool, ProfileRef } from "./types";

/** The workspaces the library ships. Extra tabs from the host use their own ids. */
export type OrcaBuiltinTab = "prepare" | "preview" | "calibration";

/** The files the UI can save: plate or object STL, the project .3mf, G-code, and the sliced .gcode.3mf. */
export type OrcaExportKind = "stl" | "project3mf" | "gcode" | "sliced3mf";

/** Prepare tools that `features.tools` can show or hide. Select, undo and redo are always there. */
export type OrcaToolId =
  | Exclude<PrepareTool, "select">
  | "arrange"
  | "orient"
  | "clone"
  | "mirror"
  | "split"
  | "repair"
  | "overhangs";

export const ALL_TOOLS: readonly OrcaToolId[] = [
  "arrange",
  "orient",
  "move",
  "rotate",
  "scale",
  "lay_on_face",
  "cut",
  "paint_support",
  "paint_seam",
  "paint_color",
  "variable_layer",
  "measure",
  "text_emboss",
  "clone",
  "mirror",
  "split",
  "repair",
  "overhangs",
];

export interface OrcaFeatures {
  /** Tabs in order: built-in ids and `extraTabs` ids. Defaults to Prepare, Preview, Calibration, then the extra tabs. */
  tabs?: string[];
  /** false hides every download and export; an object turns single kinds off. Defaults to all on. */
  export?: boolean | Partial<Record<OrcaExportKind, boolean>>;
  /** Prepare tools to show. Defaults to all of them. */
  tools?: OrcaToolId[];
  /** false keeps the project to one plate: no add, duplicate or delete. */
  multiPlate?: boolean;
  /** false hides the engine endpoint and token popover. */
  backendSettings?: boolean;
  /** false hides file import (menu, toolbar, drop and Ctrl+I). */
  import?: boolean;
  /** false hides the built-in primitives, including "Load Test Boat". */
  primitives?: boolean;
  /** false turns off every keyboard shortcut. */
  shortcuts?: boolean;
}

export interface OrcaProfilesConfig {
  /** Printers the user can choose from. When set, the printer picker only offers these. */
  printers?: ProfileRef[];
  /** Keeps the printer fixed at `defaultPrinter` (or the first of `printers`). */
  lockPrinter?: boolean;
  defaultPrinter?: ProfileRef;
  defaultProcess?: ProfileRef;
  defaultFilament?: ProfileRef;
  /** Process profiles the user can choose from. */
  processes?: ProfileRef[];
  /** Filament profiles the user can choose from. */
  filaments?: ProfileRef[];
}

export interface OrcaSettingsConfig {
  /** Only these Orca process setting keys appear in the settings panel. */
  visible?: string[];
  /** Process settings sent with every slice that the user cannot change. */
  locked?: OrcaSettingsMap;
  /** Whether the Basic/Advanced toggle and the all-native-settings editor are available. Defaults to true unless `visible` is set. */
  advanced?: boolean;
}

/** Feature and profile configuration with every default filled in. */
export interface ResolvedOrcaConfig {
  tabs: string[];
  exports: Record<OrcaExportKind, boolean>;
  tools: ReadonlySet<OrcaToolId>;
  multiPlate: boolean;
  backendSettings: boolean;
  import: boolean;
  primitives: boolean;
  shortcuts: boolean;
  profiles: OrcaProfilesConfig;
  /** The printer every project uses, when `lockPrinter` is on. */
  lockedPrinter: ProfileRef | null;
  visibleSettings: ReadonlySet<string> | null;
  lockedSettings: OrcaSettingsMap;
  advancedSettings: boolean;
}

export const BUILTIN_TABS: readonly OrcaBuiltinTab[] = ["prepare", "preview", "calibration"];

export function sameProfile(a: ProfileRef, b: ProfileRef): boolean {
  return a.vendor === b.vendor && a.name === b.name;
}

export function resolveOrcaConfig(
  features: OrcaFeatures = {},
  profiles: OrcaProfilesConfig = {},
  settings: OrcaSettingsConfig = {},
  extraTabIds: string[] = []
): ResolvedOrcaConfig {
  const known = new Set<string>([...BUILTIN_TABS, ...extraTabIds]);
  const tabs = (features.tabs ?? [...BUILTIN_TABS, ...extraTabIds]).filter((t) => known.has(t));
  const exp = features.export ?? true;
  const exportOn = (kind: OrcaExportKind) => (typeof exp === "boolean" ? exp : exp[kind] ?? true);
  const lockedPrinter = profiles.lockPrinter ? profiles.defaultPrinter ?? profiles.printers?.[0] ?? null : null;
  return {
    tabs: tabs.length > 0 ? tabs : ["prepare"],
    exports: {
      stl: exportOn("stl"),
      project3mf: exportOn("project3mf"),
      gcode: exportOn("gcode"),
      sliced3mf: exportOn("sliced3mf"),
    },
    tools: new Set(features.tools ?? ALL_TOOLS),
    multiPlate: features.multiPlate ?? true,
    backendSettings: features.backendSettings ?? true,
    import: features.import ?? true,
    primitives: features.primitives ?? true,
    shortcuts: features.shortcuts ?? true,
    profiles,
    lockedPrinter,
    visibleSettings: settings.visible ? new Set(settings.visible) : null,
    lockedSettings: settings.locked ?? {},
    advancedSettings: settings.advanced ?? !settings.visible,
  };
}
