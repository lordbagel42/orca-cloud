import { useEffect, useState } from "react";
import {
  AlertTriangle,
  Cloud,
  ExternalLink,
  ImageOff,
  Loader2,
  OctagonX,
  Pause,
  Pencil,
  Play,
  Plug,
  Plus,
  Printer,
  Send,
  Square,
  Trash2,
  Video,
  VideoOff,
} from "lucide-react";
import type { WorkspaceAPI } from "@lordbagel42/orca-react";
import type { BambuCloudAPI } from "../store/useBambuCloud";
import type { DevicesAPI } from "../store/useDevices";
import type { DeviceCamera, DeviceDriver, DeviceSnapshot, LocalDeviceConfig } from "../lib/devices/types";
import { LOCAL_DEVICE_KINDS } from "../lib/devices/types";
import { AddDeviceModal } from "./AddDeviceModal";
import { AmsPanel, ConsolePanel, FanLightPanel, FilesPanel, MotionPanel, OptionsPanel, Panel, TemperaturePanel } from "./DeviceControls";

interface Props {
  ws: WorkspaceAPI;
  bambu: BambuCloudAPI;
  devices: DevicesAPI;
  onOpenBambuCloud: () => void;
  onOpenPrintPlate: () => void;
}

export function fmtDuration(s: number | null): string {
  if (s === null || !Number.isFinite(s)) return "—";
  const m = Math.round(s / 60);
  if (m < 60) return `${m}m`;
  return `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, "0")}m`;
}

function kindLabel(kind: string): string {
  return kind === "bambu" ? "Bambu Cloud" : LOCAL_DEVICE_KINDS.find((k) => k.kind === kind)?.label || kind;
}

function CameraPanel({ driver, active }: { driver: DeviceDriver; active: boolean }) {
  const [on, setOn] = useState(true);
  const [cam, setCam] = useState<DeviceCamera | null | undefined>(undefined);
  const [failed, setFailed] = useState<string | null>(null);
  const [tick, setTick] = useState(0);

  useEffect(() => {
    setCam(undefined);
    setFailed(null);
    if (!on || !active || !driver.camera) return;
    let cancelled = false;
    driver
      .camera()
      .then((c) => !cancelled && setCam(c))
      .catch((err) => !cancelled && setFailed(err instanceof Error ? err.message : String(err)));
    return () => {
      cancelled = true;
    };
  }, [driver, on, active]);

  useEffect(() => {
    if (cam?.kind !== "snapshot") return;
    const t = setInterval(() => setTick((n) => n + 1), 2000);
    return () => clearInterval(t);
  }, [cam]);

  if (!driver.camera) return null;
  const src = cam ? (cam.kind === "snapshot" ? `${cam.url}${cam.url.includes("?") ? "&" : "?"}_=${tick}` : cam.url) : null;

  return (
    <div className="camera-frame">
      {on && src && !failed ? (
        <img
          src={src}
          alt="Printer camera"
          onError={() => setFailed("The camera stream did not load. Bambu X1 and H2 cameras send H.264, which this view cannot show yet.")}
        />
      ) : (
        <div className="camera-empty">
          {failed ? <ImageOff size={20} /> : on && cam === undefined ? <Loader2 size={20} className="spin" /> : <VideoOff size={20} />}
          <span>{failed || (!on ? "Camera off" : cam === null ? "No camera configured" : "Connecting to camera…")}</span>
        </div>
      )}
      <button className="camera-toggle icon-btn icon-btn-sm" onClick={() => setOn((v) => !v)} aria-label={on ? "Turn camera off" : "Turn camera on"} title={on ? "Turn camera off" : "Turn camera on"}>
        {on ? <VideoOff size={13} /> : <Video size={13} />}
      </button>
    </div>
  );
}

function JobPanel({ ws, devices, driver, snap, onSendPlate }: { ws: WorkspaceAPI; devices: DevicesAPI; driver: DeviceDriver; snap: DeviceSnapshot; onSendPlate: () => void }) {
  const job = snap.job;
  const active = snap.state === "printing" || snap.state === "paused";
  const canSend = snap.state === "idle" || snap.state === "finished";
  return (
    <Panel title="Print job">
      <div className="job-card">
        <div className="job-thumb">{job?.thumbnailUrl ? <img src={job.thumbnailUrl} alt="" /> : <Printer size={22} />}</div>
        <div className="job-info">
          <span className="job-name" title={job?.name || undefined}>
            {job?.name || (snap.state === "offline" ? "Printer offline" : "No active print")}
          </span>
          <span className="job-stage">{snap.stateText}</span>
          {job && (
            <>
              <div className="job-progress" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(job.progress ?? 0)}>
                <span style={{ width: `${Math.min(100, job.progress ?? 0)}%` }} />
              </div>
              <div className="job-stats mono">
                <span>{job.progress === null ? "—" : `${Math.round(job.progress)}%`}</span>
                {job.totalLayers ? (
                  <span>
                    Layer {job.layer ?? "—"}/{job.totalLayers}
                  </span>
                ) : null}
                <span>{fmtDuration(job.remainingS)} left</span>
                {job.elapsedS !== null && <span>{fmtDuration(job.elapsedS)} elapsed</span>}
              </div>
            </>
          )}
        </div>
      </div>
      <div className="job-actions">
        {snap.state === "paused" ? (
          <button className="btn btn-sm" onClick={() => devices.run("Resume", (d) => d.resume())}>
            <Play size={12} /> Resume
          </button>
        ) : (
          <button className="btn btn-sm" disabled={snap.state !== "printing"} onClick={() => devices.run("Pause", (d) => d.pause())}>
            <Pause size={12} /> Pause
          </button>
        )}
        <button
          className="btn btn-sm btn-danger"
          disabled={!active}
          onClick={() => {
            if (window.confirm("Stop this print? It cannot be resumed.")) void devices.run("Stop", (d) => d.cancel());
          }}
        >
          <Square size={11} /> Stop
        </button>
        <span style={{ flex: 1 }} />
        {(driver.upload || driver.kind === "bambu") && ws.currentJob?.status === "succeeded" && (
          <button className="btn btn-sm btn-primary" disabled={!canSend} title="Send the sliced plate to this printer" onClick={onSendPlate}>
            <Send size={12} /> Send sliced plate
          </button>
        )}
      </div>
    </Panel>
  );
}

export function DeviceView({ ws, bambu, devices, onOpenBambuCloud, onOpenPrintPlate }: Props) {
  const [editing, setEditing] = useState<LocalDeviceConfig | null | "new">(null);
  const [view, setView] = useState<"controls" | "webui">("controls");
  const { selected, driver, snapshot: snap } = devices;

  useEffect(() => setView("controls"), [selected?.id]);

  const panelProps = driver && snap ? { devices, driver, snap } : null;

  return (
    <div className="device-view">
      <aside className="device-list" aria-label="Printers">
        <div className="device-list-head">
          <span>Printers</span>
          <button className="icon-btn icon-btn-sm" onClick={() => setEditing("new")} aria-label="Add LAN printer" title="Add LAN printer">
            <Plus size={14} />
          </button>
        </div>
        {devices.entries.map((e) => (
          <button key={e.id} className={`device-item ${selected?.id === e.id ? "active" : ""}`} onClick={() => devices.select(e.id)}>
            <span className={`status-dot ${e.online === false ? "offline" : e.online === null ? "unknown" : ""}`} />
            <span className="device-item-text">
              <span className="device-item-name">{e.name}</span>
              <span className="device-item-sub">{e.kind === "bambu" ? e.subtitle : `${kindLabel(e.kind)} · ${e.subtitle}`}</span>
            </span>
          </button>
        ))}
        {!bambu.isConnected && (
          <button className="device-item device-item-cta" onClick={onOpenBambuCloud}>
            <Cloud size={13} />
            <span className="device-item-text">
              <span className="device-item-name">Connect Bambu Cloud</span>
              <span className="device-item-sub">Control Bambu printers through bambu-api</span>
            </span>
          </button>
        )}
        <button className="device-item device-item-cta" onClick={() => setEditing("new")}>
          <Plug size={13} />
          <span className="device-item-text">
            <span className="device-item-name">Add LAN printer</span>
            <span className="device-item-sub">Klipper, OctoPrint, PrusaLink, Duet</span>
          </span>
        </button>
      </aside>

      <div className="device-main">
        {!selected ? (
          <div className="device-empty">
            <Printer size={28} />
            <h2>No printers yet</h2>
            <p>Connect your Bambu account, or add a Klipper, OctoPrint, PrusaLink or Duet printer on your network.</p>
            <div style={{ display: "flex", gap: 8 }}>
              <button className="btn" onClick={onOpenBambuCloud}>
                <Cloud size={13} /> Connect Bambu Cloud
              </button>
              <button className="btn btn-primary" onClick={() => setEditing("new")}>
                <Plus size={13} /> Add LAN printer
              </button>
            </div>
          </div>
        ) : (
          <>
            <header className="device-head">
              <select
                className="select device-picker"
                value={selected.id}
                onChange={(e) => (e.target.value === "__add" ? setEditing("new") : devices.select(e.target.value))}
                aria-label="Printer"
              >
                {devices.entries.map((e) => (
                  <option key={e.id} value={e.id}>
                    {e.name}
                  </option>
                ))}
                <option value="__add">+ Add LAN printer…</option>
              </select>
              <div className="device-title">
                <h1>{selected.name}</h1>
                <span>
                  {kindLabel(selected.kind)} · {selected.subtitle}
                </span>
              </div>
              {snap && <span className={`device-state state-${snap.state}`}>{snap.stateText}</span>}
              <span style={{ flex: 1 }} />
              {driver?.webUiUrl && (
                <div className="segmented" style={{ width: 170 }} role="tablist">
                  <button role="tab" aria-selected={view === "controls"} className={`segmented-btn ${view === "controls" ? "active" : ""}`} onClick={() => setView("controls")}>
                    Controls
                  </button>
                  <button role="tab" aria-selected={view === "webui"} className={`segmented-btn ${view === "webui" ? "active" : ""}`} onClick={() => setView("webui")}>
                    Web UI
                  </button>
                </div>
              )}
              {driver?.connect && (
                <button className="btn btn-sm" onClick={() => devices.run("Reconnect", (d) => d.connect!())} title={selected.kind === "moonraker" ? "FIRMWARE_RESTART" : "Connect to the printer"}>
                  <Plug size={12} /> {selected.kind === "moonraker" ? "Restart firmware" : "Reconnect"}
                </button>
              )}
              {driver?.emergencyStop && (
                <button
                  className="btn btn-sm btn-danger"
                  onClick={() => {
                    if (window.confirm("Emergency stop? The printer halts immediately and needs a restart.")) void devices.run("Emergency stop", (d) => d.emergencyStop!());
                  }}
                >
                  <OctagonX size={12} /> E-stop
                </button>
              )}
              {selected.local && (
                <>
                  <button className="icon-btn icon-btn-sm" onClick={() => setEditing(selected.local!)} aria-label="Edit printer" title="Edit printer">
                    <Pencil size={13} />
                  </button>
                  <button
                    className="icon-btn icon-btn-sm"
                    aria-label="Remove printer"
                    title="Remove printer"
                    onClick={() => {
                      if (window.confirm(`Remove ${selected.name} from this browser?`)) devices.removeLocalDevice(selected.local!.id);
                    }}
                  >
                    <Trash2 size={13} />
                  </button>
                </>
              )}
            </header>

            {devices.error && (
              <div className="device-banner error" role="alert">
                <AlertTriangle size={13} />
                <span>{devices.error}</span>
                <button className="btn btn-sm btn-ghost" onClick={devices.clearError}>
                  Dismiss
                </button>
              </div>
            )}
            {snap?.alerts.map((a, i) => (
              <div key={i} className="device-banner warn" role="status">
                <AlertTriangle size={13} />
                <span>{a.message}</span>
                {a.clearable && driver?.clearError && (
                  <button className="btn btn-sm btn-ghost" onClick={() => devices.run("Clear error", (d) => d.clearError!())}>
                    Clear
                  </button>
                )}
              </div>
            ))}

            {view === "webui" && driver?.webUiUrl ? (
              <div className="webui-frame">
                <div className="webui-bar">
                  <span>
                    <span className="mono">{driver.webUiUrl}</span> · A blank page means the printer forbids embedding (OctoPrint does by default).
                  </span>
                  <a className="btn btn-sm btn-ghost" href={driver.webUiUrl} target="_blank" rel="noreferrer">
                    <ExternalLink size={12} /> Open in new tab
                  </a>
                </div>
                {location.protocol === "https:" && driver.webUiUrl.startsWith("http:") ? (
                  <div className="device-empty">
                    <p>Browsers block a plain-HTTP printer page inside this HTTPS page. Open it in a new tab, or run Orca Cloud locally.</p>
                  </div>
                ) : (
                  <iframe src={driver.webUiUrl} title={`${selected.name} web interface`} />
                )}
              </div>
            ) : !snap || !driver || !panelProps ? (
              <div className="device-empty">
                {devices.error ? <AlertTriangle size={22} /> : <Loader2 size={22} className="spin" />}
                <p>{devices.error ? "Waiting for the printer to respond…" : "Connecting…"}</p>
              </div>
            ) : (
              <div className="device-grid">
                <div className="device-col">
                  <CameraPanel driver={driver} active={ws.tab === "device"} />
                  <JobPanel
                    ws={ws}
                    devices={devices}
                    driver={driver}
                    snap={snap}
                    onSendPlate={onOpenPrintPlate}
                  />
                  <AmsPanel {...panelProps} />
                  <FilesPanel {...panelProps} />
                  <ConsolePanel {...panelProps} />
                </div>
                <div className="device-col">
                  <TemperaturePanel {...panelProps} />
                  <FanLightPanel {...panelProps} />
                  <MotionPanel {...panelProps} />
                  <OptionsPanel {...panelProps} />
                  {snap.details.length > 0 && (
                    <Panel title="Details">
                      <dl className="device-details">
                        {snap.details.map((d) => (
                          <div key={d.label}>
                            <dt>{d.label}</dt>
                            <dd className="mono">{d.value}</dd>
                          </div>
                        ))}
                      </dl>
                    </Panel>
                  )}
                </div>
              </div>
            )}
          </>
        )}
      </div>

      <AddDeviceModal
        open={editing !== null}
        initial={editing === "new" ? null : editing}
        viaProxy={devices.viaProxy === true}
        onClose={() => setEditing(null)}
        onSave={devices.saveLocalDevice}
      />
      {devices.pending && (
        <div className="toast toast-fixed info" role="status" aria-live="polite">
          <Loader2 size={12} className="spin" /> {devices.pending}…
        </div>
      )}
    </div>
  );
}
