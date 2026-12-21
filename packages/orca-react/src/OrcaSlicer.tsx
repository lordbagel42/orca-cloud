import { useEffect, useMemo, useRef, type CSSProperties } from "react";
import { Box, FolderOpen } from "lucide-react";
import { DEFAULT_WORKSPACE_KEY, loadWorkspaceLocal, saveWorkspaceLocal } from "./lib/storage";
import type { OrcaSessionOptions } from "./session";
import { resolveOrcaConfig, sameProfile } from "./config";
import { useWorkspace, type WorkspaceAPI, type WorkspaceCallbacks } from "./useWorkspace";
import { OrcaSlicerContext, type OrcaSlicerProps, type OrcaTheme } from "./context";
import { TopBar } from "./components/TopBar";
import { LeftSidebar } from "./components/LeftSidebar";
import { PrepareToolbar } from "./components/PrepareToolbar";
import { Viewport3D } from "./components/Viewport3D";
import { ToolInspector } from "./components/ToolInspector";
import { PreviewOverlay } from "./components/PreviewOverlay";
import { CalibrationView } from "./components/CalibrationView";
import { PlateBar } from "./components/PlateBar";
import { ShortcutsModal } from "./components/ShortcutsModal";

function themeStyle(theme: OrcaTheme | undefined, style: CSSProperties | undefined): CSSProperties | undefined {
  if (!theme) return style;
  const vars: Record<string, string> = {};
  for (const [name, value] of Object.entries(theme)) {
    if (value !== undefined) vars[name.startsWith("--") ? name : `--${name}`] = value;
  }
  return { ...vars, ...style };
}

/** The Orca workspace as one embeddable component. Everything but `api` is optional. */
export function OrcaSlicer(props: OrcaSlicerProps) {
  const { features, profiles, settings, extraTabs, persistence } = props;
  const extraTabIds = (extraTabs ?? []).map((t) => t.id);
  // Hosts often pass these objects inline, so they are compared by content.
  const configKey = JSON.stringify([features, profiles, settings, extraTabIds]);
  const config = useMemo(
    () => resolveOrcaConfig(features, profiles, settings, extraTabIds),
    [configKey]
  );

  const rootRef = useRef<HTMLDivElement>(null);
  const callbacks = useRef<WorkspaceCallbacks>(props);
  callbacks.current = props;

  const sessionOptions = useMemo((): Omit<OrcaSessionOptions, "onNotify" | "onSliced"> => {
    const key = persistence ? persistence.key : DEFAULT_WORKSPACE_KEY;
    return {
      baseUrl: props.api.baseUrl,
      fetch: props.api.fetch,
      headers: props.api.headers,
      defaults: {
        printer: config.lockedPrinter ?? profiles?.defaultPrinter ?? profiles?.printers?.[0],
        process: profiles?.defaultProcess,
        filament: profiles?.defaultFilament,
      },
      lockedProcessSettings: config.lockedSettings,
      filamentColor: props.theme?.filament,
      persistence:
        persistence === false
          ? false
          : {
              load: async () => {
                const saved = await loadWorkspaceLocal(key);
                // Without the endpoint popover, the host's api.baseUrl always wins over a saved one.
                if (saved && !config.backendSettings) delete saved.backendUrl;
                return saved;
              },
              save: (data) => saveWorkspaceLocal(data, key),
            },
    };
  }, []); // Read once: the session is created on mount.

  const ws = useWorkspace({ config, rootRef, session: sessionOptions, callbacks });
  useProfileRestrictions(ws);

  const value = { ws, props };
  const extraTab = extraTabs?.find((t) => t.id === ws.tab);
  const stageTab = ws.tab === "prepare" || ws.tab === "preview";

  return (
    <OrcaSlicerContext.Provider value={value}>
      <div
        ref={rootRef}
        className={`orca-slicer${props.className ? ` ${props.className}` : ""}`}
        style={themeStyle(props.theme, props.style)}
        tabIndex={-1}
        onPointerDownCapture={() => {
          // Clicking anywhere in the instance moves focus into it, so its shortcuts apply.
          const root = rootRef.current;
          if (root && !root.contains(document.activeElement)) root.focus({ preventScroll: true });
        }}
      >
        <div className="app-shell">
          {config.import && (
            <input
              ref={ws.fileInputRef}
              type="file"
              accept=".stl,.obj,.3mf"
              multiple
              style={{ display: "none" }}
              onChange={(e) => {
                if (e.target.files?.length) {
                  ws.importFiles(e.target.files);
                  e.target.value = "";
                }
              }}
            />
          )}

          <TopBar ws={ws} />

          <main className="workspace-body">
            {ws.sidebarOpen && stageTab && (
              <>
                <div className="mobile-backdrop" aria-hidden="true" onClick={() => ws.setSidebarOpen(false)} />
                <LeftSidebar ws={ws} />
              </>
            )}

            {extraTab ? (
              extraTab.render(ws)
            ) : ws.tab === "calibration" ? (
              <CalibrationView ws={ws} />
            ) : (
              <div className="stage-wrap">
                {ws.tab === "prepare" && <PrepareToolbar ws={ws} />}

                <Viewport3D ws={ws} />

                {ws.tab === "prepare" && <ToolInspector ws={ws} />}

                {ws.tab === "prepare" && ws.activePlate.objects.length === 0 && (config.import || config.primitives) && (
                  <div className="empty-stage-hint">
                    {config.import && (
                      <>
                        <span className="empty-stage-label">Drop STL, OBJ, or 3MF</span>
                        <button className="btn btn-sm btn-primary" onClick={ws.openImportDialog}>
                          <FolderOpen size={12} /> Import Model
                        </button>
                      </>
                    )}
                    {config.primitives && (
                      <button className="btn btn-sm" onClick={() => ws.addPrimitive("benchy_test")}>
                        <Box size={12} /> Load Test Boat
                      </button>
                    )}
                  </div>
                )}

                {ws.tab === "preview" && <PreviewOverlay ws={ws} />}

                {ws.toast && (
                  <div
                    className={`toast ${ws.toast.kind} ${ws.tab === "preview" ? "toast-preview" : ""}`}
                    role="status"
                    aria-live="polite"
                  >
                    {ws.toast.message}
                  </div>
                )}

                <PlateBar ws={ws} />
              </div>
            )}
          </main>

          {ws.shortcutsOpen && <ShortcutsModal onClose={() => ws.setShortcutsOpen(false)} ownsEvent={ws.ownsEvent} addKeyListener={ws.addKeyListener} />}

          {props.children}

          {!stageTab && ws.toast && (
            <div className={`toast toast-fixed ${ws.toast.kind}`} role="status" aria-live="polite">
              {ws.toast.message}
            </div>
          )}
        </div>
      </div>
    </OrcaSlicerContext.Provider>
  );
}

/** Keeps the printer, process and filaments within `profiles` when the host restricts them. */
function useProfileRestrictions(ws: WorkspaceAPI) {
  const { profiles, lockedPrinter } = ws.config;
  const { printer, process, filaments, setPrinter, setProcess, updateFilamentSlot } = ws;

  useEffect(() => {
    const allowed = lockedPrinter ? [lockedPrinter] : profiles.printers;
    if (allowed?.length && !allowed.some((p) => sameProfile(p, printer))) setPrinter(allowed[0]);
  }, [lockedPrinter, profiles.printers, printer, setPrinter]);

  useEffect(() => {
    const allowed = profiles.processes;
    if (allowed?.length && !allowed.some((p) => sameProfile(p, process))) setProcess(allowed[0]);
  }, [profiles.processes, process, setProcess]);

  useEffect(() => {
    const allowed = profiles.filaments;
    if (!allowed?.length) return;
    for (const slot of filaments) {
      if (!allowed.some((p) => sameProfile(p, slot.profile))) updateFilamentSlot(slot.id, { profile: allowed[0], overrides: {} });
    }
  }, [profiles.filaments, filaments, updateFilamentSlot]);
}
