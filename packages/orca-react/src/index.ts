// The embeddable Orca workspace. Import the stylesheet once as well: "@lordbagel42/orca-react/styles.css".
export { OrcaSlicer } from "./OrcaSlicer";
export { useOrcaSlicer } from "./context";
export type { OrcaExtraTab, OrcaSlicerProps, OrcaSlot, OrcaTheme } from "./context";
export type {
  OrcaBuiltinTab,
  OrcaExportKind,
  OrcaFeatures,
  OrcaProfilesConfig,
  OrcaSettingsConfig,
  OrcaToolId,
} from "./config";
export type {
  CameraPresetId,
  OrcaExportFile,
  OrcaSliceResult,
  ToastNotice,
  WorkspaceAPI,
  WorkspaceAPI as OrcaWorkspace,
} from "./useWorkspace";

// The framework-free pieces, for hosts that build their own UI or need them next to the component.
export { OrcaSession } from "./session";
export type { OrcaExport, OrcaNoticeKind, OrcaSessionOptions, OrcaSessionState } from "./session";
export { createOrcaApi } from "./lib/api";
export type { NativeSettingsCatalog, OrcaApi, OrcaApiOptions, SliceConfigurationPayload } from "./lib/api";
export type { PersistedWorkspace } from "./lib/storage";
export { exportPlateTo3MF } from "./lib/threemf";
export * from "./types";
