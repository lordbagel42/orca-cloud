import { useEffect, useRef, useState, type ReactNode } from "react";
import {
  ChevronDown,
  Download,
  FilePlus,
  FolderOpen,
  Gauge,
  HelpCircle,
  Layers,
  Loader2,
  Menu,
  PanelLeft,
  Play,
  Save,
  Send,
  Server,
  SlidersHorizontal,
} from "lucide-react";
import type { WorkspaceAPI } from "../useWorkspace";
import { renderSlot, useOrcaSlicerProps } from "../context";

const BUILTIN_TABS: Record<string, { label: string; icon: ReactNode }> = {
  prepare: { label: "Prepare", icon: <SlidersHorizontal size={13} /> },
  preview: { label: "Preview", icon: <Layers size={13} /> },
  calibration: { label: "Calibration", icon: <Gauge size={13} /> },
};

export function TopBar({ ws }: { ws: WorkspaceAPI }) {
  const { topBarActions, extraTabs, onPrintPlate } = useOrcaSlicerProps();
  const config = ws.config;
  const { exports } = config;
  const onOpenPrintPlate = onPrintPlate ? () => onPrintPlate(ws) : null;
  const hasSlicedExport = exports.gcode || exports.sliced3mf || exports.project3mf;
  const [fileMenuOpen, setFileMenuOpen] = useState(false);
  const [serverPopOpen, setServerPopOpen] = useState(false);
  const [exportMenuOpen, setExportMenuOpen] = useState(false);
  const [urlDraft, setUrlDraft] = useState(ws.backendUrl);
  const [tokenDraft, setTokenDraft] = useState(ws.bearerToken);

  const fileRef = useRef<HTMLDivElement>(null);
  const serverRef = useRef<HTMLDivElement>(null);
  const exportRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const close = (e: PointerEvent) => {
      if (fileRef.current && !fileRef.current.contains(e.target as Node)) setFileMenuOpen(false);
      if (serverRef.current && !serverRef.current.contains(e.target as Node)) setServerPopOpen(false);
      if (exportRef.current && !exportRef.current.contains(e.target as Node)) setExportMenuOpen(false);
    };
    window.addEventListener("pointerdown", close);
    return () => window.removeEventListener("pointerdown", close);
  }, []);

  const tabs = config.tabs.flatMap((id) => {
    const builtin = BUILTIN_TABS[id];
    const extra = extraTabs?.find((t) => t.id === id);
    if (builtin) return [{ id, label: builtin.label, icon: builtin.icon }];
    return extra ? [{ id, label: extra.label, icon: extra.icon }] : [];
  });

  const fileExports = exports.project3mf || exports.stl;
  const slicedFileExports = exports.gcode || exports.sliced3mf;
  const exportMenu = Boolean(ws.parsedGcode) && (Boolean(onOpenPrintPlate) || hasSlicedExport);

  return (
    <header className="topbar">
      <div className="topbar-left">
        <button
          className="icon-btn"
          title={ws.sidebarOpen ? "Hide sidebar" : "Show sidebar"}
          aria-label={ws.sidebarOpen ? "Hide sidebar" : "Show sidebar"}
          onClick={() => ws.setSidebarOpen((v) => !v)}
        >
          <PanelLeft size={16} />
        </button>

        <div className="brand-mark">
          <span className="brand-logo" aria-hidden="true">
            <Layers size={14} strokeWidth={2.4} />
          </span>
          <span>Orca Cloud</span>
        </div>

        {/* Without import or exports, only "New Project" would be left, which only clears the plate. */}
        {(config.import || fileExports || slicedFileExports) && (
        <div ref={fileRef} style={{ position: "relative" }}>
          <button
            className="btn btn-ghost"
            onClick={() => setFileMenuOpen((v) => !v)}
            aria-expanded={fileMenuOpen}
            aria-label="File menu"
          >
            <Menu size={14} />
            <span className="topbar-file-label">File</span>
            <ChevronDown size={12} className="topbar-file-label" />
          </button>
          {fileMenuOpen && (
            <div className="menu-popover" style={{ top: 42, left: 10, width: 236 }}>
              <button
                className="menu-item"
                onClick={() => {
                  ws.newProject();
                  setFileMenuOpen(false);
                }}
              >
                <span style={{ display: "inline-flex", alignItems: "center", gap: 8 }}>
                  <FilePlus size={14} /> New Project
                </span>
              </button>
              {config.import && (
                <button
                  className="menu-item"
                  onClick={() => {
                    ws.openImportDialog();
                    setFileMenuOpen(false);
                  }}
                >
                  <span style={{ display: "inline-flex", alignItems: "center", gap: 8 }}>
                    <FolderOpen size={14} /> Import STL / OBJ / 3MF…
                  </span>
                </button>
              )}
              {fileExports && <div className="menu-sep" />}
              {exports.project3mf && (
                <button
                  className="menu-item"
                  onClick={() => {
                    ws.exportProject3MFFile();
                    setFileMenuOpen(false);
                  }}
                >
                  <span style={{ display: "inline-flex", alignItems: "center", gap: 8 }}>
                    <Save size={14} /> Save Project (.3mf)
                  </span>
                </button>
              )}
              {exports.stl && (
                <button
                  className="menu-item"
                  onClick={() => {
                    ws.exportPlateSTLFile();
                    setFileMenuOpen(false);
                  }}
                >
                  <span style={{ display: "inline-flex", alignItems: "center", gap: 8 }}>
                    <Download size={14} /> Export Plate as STL
                  </span>
                </button>
              )}
              {ws.parsedGcode && slicedFileExports && (
                <>
                  <div className="menu-sep" />
                  {exports.gcode && (
                    <button
                      className="menu-item"
                      onClick={() => {
                        ws.exportSlicedGcodeFile();
                        setFileMenuOpen(false);
                      }}
                    >
                      <span style={{ display: "inline-flex", alignItems: "center", gap: 8 }}>
                        <Download size={14} /> Export G-code (.gcode)
                      </span>
                    </button>
                  )}
                  {exports.sliced3mf && (
                    <button
                      className="menu-item"
                      onClick={() => {
                        ws.exportSliced3MFFile();
                        setFileMenuOpen(false);
                      }}
                    >
                      <span style={{ display: "inline-flex", alignItems: "center", gap: 8 }}>
                        <Download size={14} /> Export Sliced 3MF (.gcode.3mf)
                      </span>
                    </button>
                  )}
                </>
              )}
            </div>
          )}
        </div>
        )}
      </div>

      {/* Center workspace tabs: Prepare, Preview, Calibration and the host's extra tabs */}
      <nav className="workspace-tabs" aria-label="Workspace mode">
        {tabs.map((t) => (
          <button
            key={t.id}
            className={`workspace-tab ${ws.tab === t.id ? "active" : ""}`}
            onClick={() => ws.setTab(t.id)}
          >
            {t.icon}
            <span>{t.label}</span>
            {t.id === "preview" && ws.parsedGcode && (
              <span className={`tab-dot ${ws.sliceStale ? "stale" : ""}`} title={ws.sliceStale ? "Model or settings changed since last slice" : "Up to date"} />
            )}
          </button>
        ))}
      </nav>

      {/* Right Action Cluster: host actions + Engine Status + Export + Print/Slice CTA */}
      <div className="topbar-right">
        {renderSlot(topBarActions, ws)}

        {config.backendSettings ? (
          <div ref={serverRef} style={{ position: "relative" }}>
            <button
              className="status-pill"
              onClick={() => {
                setUrlDraft(ws.backendUrl);
                setTokenDraft(ws.bearerToken);
                setServerPopOpen((v) => !v);
              }}
              title="Slicing engine status & endpoint"
            >
              <EngineStatus ws={ws} />
            </button>

            {serverPopOpen && (
              <div className="menu-popover" style={{ top: 42, right: 120, width: 310, padding: 12, gap: 10 }}>
                <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
                  <span style={{ fontWeight: 600, fontSize: 12.5, display: "inline-flex", alignItems: "center", gap: 6 }}>
                    <Server size={14} /> Native Engine Endpoint
                  </span>
                  <span className="mono" style={{ fontSize: 11, color: ws.backendOnline ? "var(--accent-text)" : "var(--danger)" }}>
                    {ws.backendOnline ? "Connected" : "Unreachable"}
                  </span>
                </div>
                {ws.health?.capabilities && (
                  <div style={{ fontSize: 11, color: "var(--text-muted)" }}>
                    {ws.health.capabilities.profiles_count?.toLocaleString()} official profiles · {ws.health.capabilities.vendors_count} vendors · {ws.health.auth_required ? "Bearer key required" : "No account required"}
                  </div>
                )}
                <label style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                  <span style={{ fontSize: 11, color: "var(--text-secondary)" }}>API Base URL</span>
                  <input
                    className="input mono"
                    value={urlDraft}
                    onChange={(e) => setUrlDraft(e.target.value)}
                    placeholder="/api"
                  />
                </label>
                {ws.health?.auth_required && (
                  <label style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                    <span style={{ fontSize: 11, color: "var(--text-secondary)" }}>Optional Bearer Token (in-memory only)</span>
                    <input
                      className="input mono"
                      type="password"
                      value={tokenDraft}
                      onChange={(e) => setTokenDraft(e.target.value)}
                      placeholder="Optional service key"
                    />
                  </label>
                )}
                <div style={{ display: "flex", justifyContent: "flex-end", gap: 6 }}>
                  <button className="btn btn-sm" onClick={() => setServerPopOpen(false)}>
                    Cancel
                  </button>
                  <button
                    className="btn btn-sm btn-primary"
                    onClick={() => {
                      ws.updateBackendConnection(urlDraft, tokenDraft);
                      setServerPopOpen(false);
                    }}
                  >
                    Apply
                  </button>
                </div>
              </div>
            )}
          </div>
        ) : (
          <span className="status-pill" title="Slicing engine status">
            <EngineStatus ws={ws} />
          </span>
        )}

        {config.shortcuts && (
          <button
            className="icon-btn topbar-help-btn"
            title="Keyboard shortcuts (?)"
            aria-label="Keyboard shortcuts"
            onClick={() => ws.setShortcutsOpen(true)}
          >
            <HelpCircle size={15} />
          </button>
        )}

        {exportMenu && (
          <div ref={exportRef} className="topbar-export-btn" style={{ position: "relative" }}>
            <button
              className="btn"
              onClick={() => setExportMenuOpen((v) => !v)}
              title="Export sliced files"
            >
              <Download size={14} />
              <span>Export</span>
              <ChevronDown size={12} />
            </button>
            {exportMenuOpen && (
              <div className="menu-popover" style={{ top: 42, right: 112, width: 230 }}>
                {onOpenPrintPlate && (
                  <>
                    <button
                      className="menu-item"
                      onClick={() => {
                        setExportMenuOpen(false);
                        onOpenPrintPlate();
                      }}
                    >
                      <span style={{ display: "inline-flex", alignItems: "center", gap: 7, color: "var(--accent-text)", fontWeight: 600 }}>
                        <Send size={13} /> Print Plate…
                      </span>
                    </button>
                    {hasSlicedExport && <div className="menu-sep" />}
                  </>
                )}
                {exports.gcode && (
                  <button
                    className="menu-item"
                    onClick={() => {
                      ws.exportSlicedGcodeFile();
                      setExportMenuOpen(false);
                    }}
                  >
                    Export G-code (.gcode)
                  </button>
                )}
                {exports.sliced3mf && (
                  <button
                    className="menu-item"
                    onClick={() => {
                      ws.exportSliced3MFFile();
                      setExportMenuOpen(false);
                    }}
                  >
                    Export Sliced 3MF (.gcode.3mf)
                  </button>
                )}
                {exports.project3mf && (
                  <>
                    {slicedFileExports && <div className="menu-sep" />}
                    <button
                      className="menu-item"
                      onClick={() => {
                        ws.exportProject3MFFile();
                        setExportMenuOpen(false);
                      }}
                    >
                      Save Project (.3mf)
                    </button>
                  </>
                )}
              </div>
            )}
          </div>
        )}

        {onOpenPrintPlate && ws.parsedGcode && ws.tab === "preview" && !ws.sliceStale && !ws.slicing ? (
          <button
            className="btn btn-primary topbar-slice-btn"
            onClick={onOpenPrintPlate}
            title="Send sliced plate to a printer"
          >
            <Send size={13} />
            <span>Print Plate</span>
          </button>
        ) : (
          <button
            className="btn btn-primary topbar-slice-btn"
          style={{ height: 32, padding: "0 14px" }}
          disabled={ws.slicing || !ws.activePlate.objects.some((o) => o.visible)}
          onClick={ws.sliceActivePlate}
          title="Slice active plate with native OrcaSlicer 2.5.0 (Ctrl+R)"
        >
          {ws.slicing ? (
            <>
              <Loader2 size={14} className="spin" />
              <span>{ws.sliceStatusText || "Slicing…"}</span>
            </>
          ) : (
            <>
              <Play size={13} fill="currentColor" />
              <span>Slice<span className="topbar-slice-suffix"> Plate</span></span>
            </>
          )}
        </button>
        )}
      </div>
    </header>
  );
}

function EngineStatus({ ws }: { ws: WorkspaceAPI }) {
  return (
    <>
      <span className={`status-dot ${ws.backendOnline ? "" : "offline"}`} />
      <span className="mono">
        {ws.backendOnline ? `Orca ${ws.health?.version || "2.5.0"}` : "Engine Offline"}
      </span>
    </>
  );
}
