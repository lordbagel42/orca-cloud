import { useEffect, useState } from "react";
import {
  ArrowDown,
  ArrowLeft,
  ArrowRight,
  ArrowUp,
  ChevronDown,
  ChevronUp,
  FileText,
  Home,
  Lightbulb,
  Play,
  RefreshCw,
  Send,
  Trash2,
  Upload,
} from "lucide-react";
import type { DevicesAPI } from "../store/useDevices";
import type { Axis, DeviceDriver, DeviceFile, DeviceHeater, DeviceSnapshot } from "../lib/devices/types";

interface PanelProps {
  devices: DevicesAPI;
  driver: DeviceDriver;
  snap: DeviceSnapshot;
}

export function Panel({ title, icon, actions, children }: { title: string; icon?: React.ReactNode; actions?: React.ReactNode; children: React.ReactNode }) {
  return (
    <section className="dev-panel">
      <header className="dev-panel-head">
        <span className="dev-panel-title">
          {icon}
          {title}
        </span>
        {actions}
      </header>
      {children}
    </section>
  );
}

const fmtTemp = (v: number | null) => (v === null ? "—" : `${Math.round(v)}`);

function HeaterRow({ heater, devices }: { heater: DeviceHeater; devices: DevicesAPI }) {
  const [draft, setDraft] = useState("");
  const apply = (value: number) => {
    setDraft("");
    void devices.run(`Set ${heater.label}`, (d) => d.setHeater!(heater.id, Math.max(0, Math.min(heater.max, value))));
  };
  const heating = (heater.target ?? 0) > 0;
  return (
    <div className="heater-row">
      <span className="heater-label">{heater.label}</span>
      <span className={`heater-value mono ${heating ? "heating" : ""}`}>
        {fmtTemp(heater.actual)}
        <span className="heater-target">{heater.target !== null ? ` / ${fmtTemp(heater.target)}` : ""} °C</span>
      </span>
      {heater.settable ? (
        <form
          className="heater-set"
          onSubmit={(e) => {
            e.preventDefault();
            if (draft.trim() !== "" && Number.isFinite(Number(draft))) apply(Number(draft));
          }}
        >
          <div className="input-num-wrap" style={{ width: 72 }}>
            <input
              type="number"
              min={0}
              max={heater.max}
              aria-label={`${heater.label} target temperature`}
              placeholder={heater.target !== null ? String(Math.round(heater.target)) : "0"}
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
            />
            <span className="input-unit">°C</span>
          </div>
          <button className="btn btn-sm" type="submit" disabled={draft.trim() === ""}>
            Set
          </button>
          <button className="btn btn-sm btn-ghost" type="button" disabled={!heating} onClick={() => apply(0)}>
            Off
          </button>
        </form>
      ) : (
        <span className="heater-readonly">read-only</span>
      )}
    </div>
  );
}

export function TemperaturePanel({ devices, driver, snap }: PanelProps) {
  if (!snap.heaters.length) return null;
  return (
    <Panel title="Temperature">
      <div className="dev-rows">
        {snap.heaters.map((h) => (
          <HeaterRow key={h.id} heater={{ ...h, settable: h.settable && !!driver.setHeater }} devices={devices} />
        ))}
      </div>
    </Panel>
  );
}

function FanRow({ id, label, percent, settable, devices }: { id: string; label: string; percent: number | null; settable: boolean; devices: DevicesAPI }) {
  const [value, setValue] = useState<number | null>(null);
  // Some hosts (OctoPrint) never report fan speed, so remember the last value sent.
  const [sent, setSent] = useState<number | null>(null);
  const shown = value ?? percent ?? sent ?? 0;
  const commit = () => {
    if (value === null) return;
    const v = value;
    setSent(v);
    void devices.run(`Set ${label}`, (d) => d.setFan!(id, v)).finally(() => setValue(null));
  };
  return (
    <div className="fan-row">
      <span className="heater-label">{label}</span>
      {settable ? (
        <input
          type="range"
          min={0}
          max={100}
          step={10}
          value={shown}
          aria-label={`${label} speed`}
          onChange={(e) => setValue(Number(e.target.value))}
          onPointerUp={commit}
          onKeyUp={commit}
        />
      ) : (
        <div className="fan-meter" aria-hidden="true">
          <span style={{ width: `${percent ?? 0}%` }} />
        </div>
      )}
      <span className="mono fan-value">{value !== null || percent !== null || sent !== null ? `${shown}%` : "—"}</span>
    </div>
  );
}

export function FanLightPanel({ devices, driver, snap }: PanelProps) {
  const showSpeed = snap.speed && driver.setSpeed;
  if (!snap.fans.length && !snap.lights.length && !showSpeed) return null;
  return (
    <Panel title="Fans, lights & speed">
      <div className="dev-rows">
        {snap.fans.map((f) => (
          <FanRow key={f.id} {...f} settable={f.settable && !!driver.setFan} devices={devices} />
        ))}
        {snap.lights.map((l) => (
          <div key={l.id} className="fan-row">
            <span className="heater-label">
              <Lightbulb size={12} /> {l.label}
            </span>
            <span />
            <button
              className="toggle-btn"
              role="switch"
              aria-checked={l.on === true}
              aria-label={l.label}
              disabled={!driver.setLight}
              onClick={() => devices.run(`Toggle ${l.label}`, (d) => d.setLight!(l.id, !l.on))}
            >
              <span className="toggle-thumb" />
            </button>
          </div>
        ))}
        {showSpeed && snap.speed!.kind === "mode" && (
          <div className="fan-row">
            <span className="heater-label">Print speed</span>
            <div className="speed-modes" role="radiogroup" aria-label="Print speed">
              {snap.speed!.options.map((o) => (
                <button
                  key={o.value}
                  role="radio"
                  aria-checked={snap.speed!.value === o.value}
                  className={`segmented-btn ${snap.speed!.value === o.value ? "active" : ""}`}
                  onClick={() => devices.run("Set speed", (d) => d.setSpeed!(o.value))}
                >
                  {o.label}
                </button>
              ))}
            </div>
          </div>
        )}
        {showSpeed && snap.speed!.kind === "percent" && <SpeedPercent devices={devices} value={snap.speed!.value} />}
      </div>
    </Panel>
  );
}

function SpeedPercent({ devices, value }: { devices: DevicesAPI; value: number | null }) {
  const [draft, setDraft] = useState("");
  return (
    <form
      className="fan-row"
      onSubmit={(e) => {
        e.preventDefault();
        const v = Number(draft);
        if (draft && v > 0) void devices.run("Set speed", (d) => d.setSpeed!(v)).then(() => setDraft(""));
      }}
    >
      <span className="heater-label">Speed factor</span>
      <div className="input-num-wrap" style={{ width: 80 }}>
        <input type="number" min={10} max={500} value={draft} placeholder={value === null ? "100" : String(value)} onChange={(e) => setDraft(e.target.value)} aria-label="Speed factor" />
        <span className="input-unit">%</span>
      </div>
      <button className="btn btn-sm" type="submit" disabled={!draft}>
        Set
      </button>
    </form>
  );
}

export function MotionPanel({ devices, driver, snap }: PanelProps) {
  const [step, setStep] = useState(10);
  const [extrudeMm, setExtrudeMm] = useState(10);
  const busy = snap.state === "printing" || snap.state === "paused" || snap.state === "offline";
  if (!driver.jog && !driver.home && !driver.extrude) return null;
  const jog = (axis: Axis, dir: 1 | -1) =>
    devices.run(`Move ${axis.toUpperCase()}`, (d) => d.jog!({ [axis]: dir * step }, axis === "z" ? 600 : 3000));
  const steps = driver.kind === "bambu" ? [1, 10] : [0.1, 1, 10, 50];
  return (
    <Panel
      title="Motion"
      actions={
        busy ? <span className="dev-hint">Locked while {snap.state === "offline" ? "offline" : "a job is active"}</span> : undefined
      }
    >
      <fieldset className="motion-grid" disabled={busy}>
        {driver.jog && (
          <div className="jog-pad" aria-label="XY jog">
            <button className="jog-btn jog-up" onClick={() => jog("y", 1)} aria-label="Y+">
              <ArrowUp size={14} />
            </button>
            <button className="jog-btn jog-left" onClick={() => jog("x", -1)} aria-label="X-">
              <ArrowLeft size={14} />
            </button>
            <button className="jog-btn jog-home" onClick={() => devices.run("Home XY", (d) => d.home!(["x", "y"]))} aria-label="Home XY" title="Home XY">
              <Home size={14} />
            </button>
            <button className="jog-btn jog-right" onClick={() => jog("x", 1)} aria-label="X+">
              <ArrowRight size={14} />
            </button>
            <button className="jog-btn jog-down" onClick={() => jog("y", -1)} aria-label="Y-">
              <ArrowDown size={14} />
            </button>
          </div>
        )}
        {driver.jog && (
          <div className="z-pad">
            <button className="jog-btn" onClick={() => jog("z", 1)} aria-label="Z+" title="Z+">
              <ChevronUp size={14} />
            </button>
            <span className="mono z-label">Z</span>
            <button className="jog-btn" onClick={() => jog("z", -1)} aria-label="Z-" title="Z-">
              <ChevronDown size={14} />
            </button>
          </div>
        )}
        <div className="motion-side">
          {driver.jog && (
            <div className="segmented step-seg" style={{ gridTemplateColumns: `repeat(${steps.length}, 1fr)` }} role="radiogroup" aria-label="Jog distance">
              {steps.map((s) => (
                <button key={s} role="radio" aria-checked={step === s} className={`segmented-btn ${step === s ? "active" : ""}`} onClick={() => setStep(s)}>
                  {s}
                </button>
              ))}
            </div>
          )}
          {driver.home && (
            <div className="motion-buttons">
              <button className="btn btn-sm" onClick={() => devices.run("Home all", (d) => d.home!(["x", "y", "z"]))}>
                <Home size={12} /> Home all
              </button>
              {driver.motorsOff && (
                <button className="btn btn-sm" onClick={() => devices.run("Motors off", (d) => d.motorsOff!())}>
                  Motors off
                </button>
              )}
            </div>
          )}
          {driver.extrude && (
            <div className="motion-buttons">
              <div className="input-num-wrap" style={{ width: 70 }}>
                <input type="number" min={1} max={100} value={extrudeMm} onChange={(e) => setExtrudeMm(Number(e.target.value))} aria-label="Extrude length" />
                <span className="input-unit">mm</span>
              </div>
              <button className="btn btn-sm" onClick={() => devices.run("Extrude", (d) => d.extrude!(Math.abs(extrudeMm), 300))}>
                Extrude
              </button>
              <button className="btn btn-sm" onClick={() => devices.run("Retract", (d) => d.extrude!(-Math.abs(extrudeMm), 1200))}>
                Retract
              </button>
            </div>
          )}
          {snap.position && (
            <span className="mono dev-hint">
              X {Number.isFinite(snap.position.x) ? snap.position.x.toFixed(1) : "—"} · Y{" "}
              {Number.isFinite(snap.position.y) ? snap.position.y.toFixed(1) : "—"} · Z {snap.position.z.toFixed(2)}
            </span>
          )}
        </div>
      </fieldset>
    </Panel>
  );
}

export function AmsPanel({ devices, driver, snap }: PanelProps) {
  const trays = snap.ams || [];
  if (!trays.length) return null;
  const busy = snap.state === "printing" || snap.state === "offline";
  return (
    <Panel
      title="Filament"
      actions={
        driver.amsUnload && (
          <button className="btn btn-sm" disabled={busy} onClick={() => devices.run("Unload filament", (d) => d.amsUnload!())}>
            Unload
          </button>
        )
      }
    >
      <div className="ams-grid">
        {trays.map((t) => {
          const isActive = snap.activeTray !== null && snap.activeTray !== undefined && (t.isExternal ? snap.activeTray === 254 : snap.activeTray === t.globalSlot);
          return (
            <button
              key={`${t.amsUnitId}-${t.trayIndex}`}
              className={`ams-tray ${isActive ? "active" : ""}`}
              disabled={busy || t.empty || !driver.amsLoad}
              title={t.empty ? "Empty" : `Load ${t.subBrand}`}
              onClick={() => devices.run(`Load ${t.isExternal ? "external spool" : `A${t.globalSlot + 1}`}`, (d) => d.amsLoad!(t.isExternal ? 255 : t.amsUnitId, t.isExternal ? 254 : t.trayIndex))}
            >
              <span className="ams-swatch" style={{ background: t.empty ? "transparent" : t.colorHex }} />
              <span className="ams-slot mono">{t.isExternal ? "Ext" : `A${t.globalSlot + 1}`}</span>
              <span className="ams-mat">{t.empty ? "Empty" : t.material}</span>
              {t.remainPct !== null && !t.isExternal && <span className="ams-remain mono">{t.remainPct}%</span>}
            </button>
          );
        })}
      </div>
    </Panel>
  );
}

export function OptionsPanel({ devices, driver, snap }: PanelProps) {
  const [cali, setCali] = useState<string[]>([]);
  const opts = (snap.options || []).filter((o) => o.on !== null);
  if (!opts.length && !driver.calibrationItems?.length) return null;
  return (
    <Panel title="Printer options">
      <div className="dev-rows">
        {opts.map((o) => (
          <div key={o.id} className="fan-row option-row">
            <span className="heater-label">{o.label}</span>
            <button
              className="toggle-btn"
              role="switch"
              aria-checked={o.on === true}
              aria-label={o.label}
              onClick={() => devices.run(o.label, (d) => d.setOption!(o.id, !o.on))}
            >
              <span className="toggle-thumb" />
            </button>
          </div>
        ))}
        {driver.calibrationItems && driver.calibrate && (
          <div className="cali-box">
            <span className="heater-label">Calibration</span>
            <div className="cali-items">
              {driver.calibrationItems.map((c) => (
                <label key={c.id}>
                  <input
                    type="checkbox"
                    checked={cali.includes(c.id)}
                    onChange={(e) => setCali((prev) => (e.target.checked ? [...prev, c.id] : prev.filter((x) => x !== c.id)))}
                  />
                  {c.label}
                </label>
              ))}
            </div>
            <button
              className="btn btn-sm"
              disabled={!cali.length || snap.state !== "idle"}
              onClick={() => {
                if (window.confirm("Start calibration now? The printer will move and heat.")) {
                  void devices.run("Calibration", (d) => d.calibrate!(cali));
                }
              }}
            >
              Start calibration
            </button>
          </div>
        )}
      </div>
    </Panel>
  );
}

const fmtSize = (n: number | null) => (n === null ? "" : n > 1048576 ? `${(n / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`);

export function FilesPanel({ devices, driver, snap }: PanelProps) {
  const [files, setFiles] = useState<DeviceFile[] | null>(null);
  const [loading, setLoading] = useState(false);
  const refresh = async () => {
    setLoading(true);
    const res = await devices.run("List files", (d) => d.listFiles!());
    if (res) setFiles(res);
    setLoading(false);
  };
  useEffect(() => {
    setFiles(null);
    if (driver.listFiles) void refresh();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [driver]);
  if (!driver.listFiles) return null;
  const canStart = snap.state === "idle" || snap.state === "finished";
  return (
    <Panel
      title="Files"
      actions={
        <span style={{ display: "inline-flex", gap: 4 }}>
          {driver.upload && (
            <label className="btn btn-sm btn-ghost" title="Upload G-code to the printer">
              <Upload size={12} /> Upload
              <input
                type="file"
                accept=".gcode,.gco,.g,.bgcode"
                hidden
                onChange={(e) => {
                  const f = e.target.files?.[0];
                  e.target.value = "";
                  if (f) void devices.run(`Upload ${f.name}`, (d) => d.upload!(f, f.name, false)).then(refresh);
                }}
              />
            </label>
          )}
          <button className="icon-btn icon-btn-sm" onClick={refresh} aria-label="Refresh files" title="Refresh">
            <RefreshCw size={12} className={loading ? "spin" : ""} />
          </button>
        </span>
      }
    >
      <div className="file-list">
        {files === null ? (
          <span className="dev-hint">{loading ? "Loading…" : "No file list"}</span>
        ) : files.length === 0 ? (
          <span className="dev-hint">No G-code files on the printer</span>
        ) : (
          files.slice(0, 100).map((f) => (
            <div key={f.path} className="file-row">
              <FileText size={12} className="file-icon" />
              <span className="file-name" title={f.path}>
                {f.name}
              </span>
              <span className="mono file-meta">{fmtSize(f.size)}</span>
              <button
                className="icon-btn icon-btn-sm"
                disabled={!canStart || !driver.printFile}
                aria-label={`Print ${f.name}`}
                title="Print"
                onClick={() => {
                  if (window.confirm(`Start printing ${f.name}?`)) void devices.run(`Print ${f.name}`, (d) => d.printFile!(f.path));
                }}
              >
                <Play size={12} />
              </button>
              {driver.deleteFile && (
                <button
                  className="icon-btn icon-btn-sm"
                  aria-label={`Delete ${f.name}`}
                  title="Delete"
                  onClick={() => {
                    if (window.confirm(`Delete ${f.name} from the printer?`)) void devices.run(`Delete ${f.name}`, (d) => d.deleteFile!(f.path)).then(refresh);
                  }}
                >
                  <Trash2 size={12} />
                </button>
              )}
            </div>
          ))
        )}
      </div>
    </Panel>
  );
}

export function ConsolePanel({ devices, driver }: PanelProps) {
  const [line, setLine] = useState("");
  const [log, setLog] = useState<{ dir: "out" | "in" | "err"; text: string }[]>([]);
  useEffect(() => setLog([]), [driver]);
  if (!driver.sendGcode) return null;
  const send = async () => {
    const cmd = line.trim();
    if (!cmd) return;
    setLine("");
    setLog((l) => [...l.slice(-60), { dir: "out", text: cmd }]);
    try {
      const reply = await driver.sendGcode!(cmd);
      setLog((l) => [...l.slice(-60), { dir: "in", text: typeof reply === "string" && reply.trim() ? reply.trim() : "ok" }]);
    } catch (err) {
      setLog((l) => [...l.slice(-60), { dir: "err", text: err instanceof Error ? err.message : String(err) }]);
    }
  };
  return (
    <Panel title="G-code console">
      <div className="console-log mono" aria-live="polite">
        {log.length === 0 ? <span className="dev-hint">Commands you send and their replies appear here.</span> : null}
        {log.map((e, i) => (
          <div key={i} className={`console-line ${e.dir}`}>
            {e.dir === "out" ? "› " : ""}
            {e.text}
          </div>
        ))}
      </div>
      <form
        className="console-input"
        onSubmit={(e) => {
          e.preventDefault();
          void send();
        }}
      >
        <input className="input mono" value={line} onChange={(e) => setLine(e.target.value)} placeholder="G28, M115, SET_PIN …" aria-label="G-code command" />
        <button className="btn btn-sm" type="submit" disabled={!line.trim()}>
          <Send size={12} /> Send
        </button>
      </form>
    </Panel>
  );
}
