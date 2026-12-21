import { createContext, useContext, type CSSProperties, type ReactNode } from "react";
import type { OrcaApiOptions } from "./lib/api";
import type { OrcaFeatures, OrcaProfilesConfig, OrcaSettingsConfig } from "./config";
import type { WorkspaceAPI, WorkspaceCallbacks } from "./useWorkspace";

/** Content a slot renders, either directly or from the instance's workspace. */
export type OrcaSlot = ReactNode | ((ws: WorkspaceAPI) => ReactNode);

/** A tab the host adds next to Prepare, Preview and Calibration. It fills the area below the top bar. */
export interface OrcaExtraTab {
  id: string;
  label: string;
  icon?: ReactNode;
  render: (ws: WorkspaceAPI) => ReactNode;
}

/**
 * Design tokens to override, by name with or without the leading "--", such as `{ accent: "#3b82f6" }`.
 * Any CSS color works, including `var(--host-token)` to follow the host page's own tokens.
 */
export interface OrcaTheme {
  /** The page behind the workspace, the top bar and tab strip, and the sidebars and panels. */
  "bg-stage"?: string;
  "bg-frame"?: string;
  "bg-panel"?: string;
  /** Inputs and cards, then their hover and pressed states. */
  "bg-surface"?: string;
  "bg-hover"?: string;
  "bg-active"?: string;
  /** Floating toolbars and popovers; derived from bg-panel and bg-frame. */
  "bg-overlay"?: string;
  "bg-popover"?: string;
  "border-subtle"?: string;
  "border-default"?: string;
  "border-strong"?: string;
  "border-overlay"?: string;
  "text-primary"?: string;
  "text-secondary"?: string;
  "text-muted"?: string;
  /** Primary buttons, the active tab, toggles and focus. The other accent tokens follow it. */
  accent?: string;
  "accent-hover"?: string;
  /** Text and icons on an accent fill. */
  "accent-fg"?: string;
  "accent-tint"?: string;
  "accent-line"?: string;
  /** Accent-colored text on the panels. */
  "accent-text"?: string;
  success?: string;
  warning?: string;
  danger?: string;
  "danger-text"?: string;
  info?: string;
  /** The dimmed layer behind dialogs, and the shadows of popovers, panels and dialogs. */
  scrim?: string;
  "shadow-sm"?: string;
  "shadow-md"?: string;
  "shadow-lg"?: string;
  /** The 3D view's background gradient, top to bottom. */
  "viewport-top"?: string;
  "viewport-middle"?: string;
  "viewport-bottom"?: string;
  "radius-sm"?: string;
  "radius-md"?: string;
  "radius-lg"?: string;
  "radius-xl"?: string;
  /**
   * The model color before slicing: the first filament's color in a new project, as "#rrggbb". It is
   * project data, so it is read once on mount, saved with the project and sent to Orca as filament_colour.
   */
  filament?: string;
  /** Font stacks; the defaults use Geist when the page loads it. */
  "orca-font-sans"?: string;
  "orca-font-mono"?: string;
  [token: string]: string | undefined;
}

export interface OrcaSlicerProps extends WorkspaceCallbacks {
  /** The slicing API, usually the host's own route that adds the API key server-side. */
  api: Pick<OrcaApiOptions, "baseUrl" | "fetch" | "headers">;
  features?: OrcaFeatures;
  profiles?: OrcaProfilesConfig;
  settings?: OrcaSettingsConfig;
  /** Where the project is saved in IndexedDB. false keeps it in memory. Give each instance on a page its own key. */
  persistence?: false | { key: string };
  theme?: OrcaTheme;
  className?: string;
  style?: CSSProperties;

  /** Extra buttons at the start of the top bar's right-hand cluster. */
  topBarActions?: OrcaSlot;
  /** Extra full-size tabs; place them with `features.tabs`. */
  extraTabs?: OrcaExtraTab[];
  /** Extra content at the top of the sidebar's printer section, such as a host's saved printers. */
  sidebarPrinterExtras?: OrcaSlot;
  /** Extra buttons in the sidebar's filament header, such as syncing filaments from a printer. */
  sidebarFilamentActions?: OrcaSlot;
  /**
   * Sends the sliced plate to a printer. When set, Preview's main button becomes "Print Plate" and the
   * export menu starts with "Print Plate…".
   */
  onPrintPlate?: (ws: WorkspaceAPI) => void;
  /** Rendered inside the instance, for the host's dialogs and overlays. `useOrcaSlicer()` works here. */
  children?: ReactNode;
}

interface OrcaSlicerContextValue {
  ws: WorkspaceAPI;
  props: OrcaSlicerProps;
}

export const OrcaSlicerContext = createContext<OrcaSlicerContextValue | null>(null);

/** The workspace of the `<OrcaSlicer>` this is rendered in, for slot content. */
export function useOrcaSlicer(): WorkspaceAPI {
  const value = useContext(OrcaSlicerContext);
  if (!value) throw new Error("useOrcaSlicer() must be used inside <OrcaSlicer>");
  return value.ws;
}

/** The props of the surrounding `<OrcaSlicer>`, for its own components. */
export function useOrcaSlicerProps(): OrcaSlicerProps {
  const value = useContext(OrcaSlicerContext);
  if (!value) throw new Error("useOrcaSlicerProps() must be used inside <OrcaSlicer>");
  return value.props;
}

export function renderSlot(slot: OrcaSlot | undefined, ws: WorkspaceAPI): ReactNode {
  return typeof slot === "function" ? slot(ws) : slot;
}
