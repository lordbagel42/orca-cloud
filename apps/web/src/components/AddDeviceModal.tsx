import { useEffect, useRef, useState } from "react";
import { CheckCircle2, Loader2, Plug, X } from "lucide-react";
import { createLocalDriver } from "../lib/devices";
import { normalizeHostUrl } from "../lib/devices/http";
import { LOCAL_DEVICE_KINDS, type LocalDeviceConfig, type LocalDeviceKind } from "../lib/devices/types";

interface Props {
  open: boolean;
  initial: LocalDeviceConfig | null;
  viaProxy: boolean;
  onClose: () => void;
  onSave: (cfg: Omit<LocalDeviceConfig, "id"> & { id?: string }) => void;
}

export function AddDeviceModal({ open, initial, viaProxy, onClose, onSave }: Props) {
  const [kind, setKind] = useState<LocalDeviceKind>("moonraker");
  const [name, setName] = useState("");
  const [url, setUrl] = useState("");
  const [apiKey, setApiKey] = useState("");
  const [username, setUsername] = useState("maker");
  const [password, setPassword] = useState("");
  const [testing, setTesting] = useState(false);
  const [result, setResult] = useState<{ ok: boolean; message: string } | null>(null);

  useEffect(() => {
    if (!open) return;
    setKind(initial?.kind || "moonraker");
    setName(initial?.name || "");
    setUrl(initial?.url || "");
    setApiKey(initial?.apiKey || "");
    setUsername(initial?.username || "maker");
    setPassword(initial?.password || "");
    setResult(null);
  }, [open, initial]);

  // Read through a ref so a re-render during the Escape press does not swap the listener out.
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onCloseRef.current();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open]);

  if (!open) return null;

  const meta = LOCAL_DEVICE_KINDS.find((k) => k.kind === kind)!;
  const config = (): Omit<LocalDeviceConfig, "id"> & { id?: string } => ({
    id: initial?.id,
    kind,
    name: name.trim() || meta.label,
    url: normalizeHostUrl(url),
    apiKey: apiKey.trim() || undefined,
    username: kind === "prusalink" ? username.trim() || "maker" : undefined,
    password: kind === "prusalink" || kind === "duet" ? password || undefined : undefined,
  });

  const test = async () => {
    setTesting(true);
    setResult(null);
    try {
      const snap = await createLocalDriver({ ...config(), id: "test" }, viaProxy).poll();
      setResult({ ok: true, message: `Connected: ${snap.stateText}, ${snap.heaters.length} heaters` });
    } catch (err) {
      setResult({ ok: false, message: err instanceof Error ? err.message : String(err) });
    } finally {
      setTesting(false);
    }
  };

  const valid = Boolean(normalizeHostUrl(url)) && (kind !== "octoprint" || apiKey.trim());

  return (
    <div className="modal-backdrop" role="dialog" aria-modal="true" aria-label="Add printer" onClick={onClose}>
      <div className="modal-panel" style={{ maxWidth: 460 }} onClick={(e) => e.stopPropagation()}>
        <div className="modal-header">
          <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
            <Plug size={15} color="var(--accent-text)" />
            <span className="modal-title">{initial ? "Edit printer" : "Add LAN printer"}</span>
          </div>
          <button className="icon-btn icon-btn-sm" onClick={onClose} aria-label="Close">
            <X size={15} />
          </button>
        </div>

        <div className="modal-body" style={{ gap: 12 }}>
          <div className="device-kind-grid" role="radiogroup" aria-label="Printer host type">
            {LOCAL_DEVICE_KINDS.map((k) => (
              <button
                key={k.kind}
                role="radio"
                aria-checked={kind === k.kind}
                className={`device-kind ${kind === k.kind ? "active" : ""}`}
                onClick={() => setKind(k.kind)}
              >
                <span className="device-kind-label">{k.label}</span>
                <span className="device-kind-hint">{k.hint}</span>
              </button>
            ))}
          </div>

          <label className="device-field">
            <span>Name</span>
            <input className="input" value={name} onChange={(e) => setName(e.target.value)} placeholder={meta.label} />
          </label>
          <label className="device-field">
            <span>Host URL</span>
            <input
              className="input mono"
              value={url}
              onChange={(e) => setUrl(e.target.value)}
              placeholder={`http://192.168.1.50${meta.defaultPort === "80" ? "" : `:${meta.defaultPort}`}`}
              autoFocus
            />
          </label>
          {(kind === "moonraker" || kind === "octoprint" || kind === "prusalink") && (
            <label className="device-field">
              <span>API key{kind === "octoprint" ? "" : " (optional)"}</span>
              <input
                className="input mono"
                type="password"
                value={apiKey}
                onChange={(e) => setApiKey(e.target.value)}
                placeholder={kind === "octoprint" ? "OctoPrint Settings → Application Keys" : "Only if the host requires one"}
              />
            </label>
          )}
          {kind === "prusalink" && (
            <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8 }}>
              <label className="device-field">
                <span>Username</span>
                <input className="input mono" value={username} onChange={(e) => setUsername(e.target.value)} />
              </label>
              <label className="device-field">
                <span>Password</span>
                <input className="input mono" type="password" value={password} onChange={(e) => setPassword(e.target.value)} placeholder="Printer screen → Network" />
              </label>
            </div>
          )}
          {kind === "duet" && (
            <label className="device-field">
              <span>Board password (optional)</span>
              <input className="input mono" type="password" value={password} onChange={(e) => setPassword(e.target.value)} />
            </label>
          )}

          <p className="device-note">
            {viaProxy
              ? "Requests go through this Orca Cloud server's printer proxy, so it must be on the printer's network."
              : "Your browser calls the printer directly. From an HTTPS page that only works for HTTPS hosts that allow this site (CORS); run Orca Cloud locally to reach plain-HTTP printers."}{" "}
            Settings stay in this browser.
          </p>

          {result && (
            <div className={`device-test ${result.ok ? "ok" : "fail"}`}>
              {result.ok && <CheckCircle2 size={13} />}
              <span>{result.message}</span>
            </div>
          )}
        </div>

        <div className="modal-footer" style={{ justifyContent: "space-between" }}>
          <button className="btn" disabled={!valid || testing} onClick={test}>
            {testing && <Loader2 size={13} className="spin" />}
            Test connection
          </button>
          <div style={{ display: "flex", gap: 8 }}>
            <button className="btn" onClick={onClose}>
              Cancel
            </button>
            <button
              className="btn btn-primary"
              disabled={!valid}
              onClick={() => {
                onSave(config());
                onClose();
              }}
            >
              {initial ? "Save" : "Add printer"}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
