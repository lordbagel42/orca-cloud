import { HostClient, HostError } from "./http";
import type { Axis, DeviceDriver, DeviceFan, DeviceHeater, DeviceSnapshot, DeviceState } from "./types";

const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);

type Model = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

const STATE_MAP: Record<string, DeviceState> = {
  idle: "idle",
  processing: "printing",
  simulating: "printing",
  resuming: "printing",
  pausing: "paused",
  paused: "paused",
  cancelling: "busy",
  busy: "busy",
  changingTool: "busy",
  starting: "busy",
  updating: "busy",
  halted: "error",
  off: "offline",
  disconnected: "offline",
};

export function parseDuetModel(m: Model): DeviceSnapshot {
  const status = String(m.state?.status || "idle");
  const state = STATE_MAP[status] || "busy";
  const heatersRaw: Model[] = m.heat?.heaters || [];
  const heaters: DeviceHeater[] = [];
  const add = (id: string, label: string, idx: unknown, max: number) => {
    const h = typeof idx === "number" && idx >= 0 ? heatersRaw[idx] : null;
    if (!h) return;
    heaters.push({ id, label, actual: num(h.current), target: h.state === "off" ? 0 : num(h.active), max: num(h.max) ?? max, settable: true });
  };
  (m.tools || []).forEach((t: Model, i: number) => {
    if (t) add(`tool:${i}`, (m.tools || []).length > 1 ? t.name || `Tool ${i}` : "Nozzle", t.heaters?.[0], 300);
  });
  add("bed", "Bed", m.heat?.bedHeaters?.[0], 130);
  add("chamber", "Chamber", m.heat?.chamberHeaters?.[0], 80);

  const fans: DeviceFan[] = [];
  (m.fans || []).forEach((f: Model, i: number) => {
    if (!f) return;
    const thermostatic = (f.thermostatic?.heaters || []).length > 0;
    fans.push({ id: String(i), label: f.name || (i === 0 ? "Part fan" : `Fan ${i}`), percent: Math.round((num(f.requestedValue) ?? 0) * 100), settable: !thermostatic });
  });

  const axes: Model[] = m.move?.axes || [];
  const axis = (l: string) => num(axes.find((a) => a.letter === l)?.userPosition);
  const job = m.job || {};
  const size = num(job.file?.size);
  const pos = num(job.filePosition);
  const fileName: string | null = job.file?.fileName || null;
  const remaining = num(job.timesLeft?.slicer) ?? num(job.timesLeft?.file) ?? num(job.timesLeft?.filament);
  const alerts: { message: string }[] = [];
  if (m.state?.messageBox?.message) alerts.push({ message: m.state.messageBox.message });
  if (m.state?.displayMessage) alerts.push({ message: m.state.displayMessage });
  if (status === "halted") alerts.push({ message: "Firmware halted (emergency stop). Use Reconnect to reset the board." });

  return {
    state,
    stateText: status.charAt(0).toUpperCase() + status.slice(1),
    job:
      fileName && (state === "printing" || state === "paused")
        ? {
            name: fileName.split("/").pop() || fileName,
            progress: size && pos !== null ? (pos / size) * 100 : null,
            elapsedS: num(job.duration),
            remainingS: remaining,
            layer: num(job.layer),
            totalLayers: num(job.file?.numLayers) || null,
            thumbnailUrl: null,
          }
        : null,
    heaters,
    fans,
    lights: [],
    speed: { kind: "percent", value: num(m.move?.speedFactor) === null ? null : Math.round(m.move.speedFactor * 100) },
    position: axis("Z") !== null ? { x: axis("X") ?? NaN, y: axis("Y") ?? NaN, z: axis("Z")! } : null,
    alerts,
    details: [
      { label: "Homed", value: axes.filter((a) => a.homed).map((a) => a.letter).join("") || "none" },
      { label: "Board", value: m.boards?.[0]?.name ? `${m.boards[0].name} ${m.boards[0].firmwareVersion || ""}`.trim() : "—" },
    ],
    updatedAt: Date.now(),
  };
}

export function createDuetDriver(client: HostClient, password: string): DeviceDriver {
  let session: Promise<void> | null = null;

  const login = async () => {
    const res = await client.json<{ err?: number; sessionKey?: number }>(
      `/rr_connect?password=${encodeURIComponent(password || "")}&time=${encodeURIComponent(new Date().toISOString().slice(0, 19))}`
    );
    if (res.err === 1) throw new HostError("Duet rejected the board password", 403);
    if (res.err) throw new HostError(`Duet refused the connection (err ${res.err})`, 503);
    if (res.sessionKey !== undefined) client.extraHeaders["X-Session-Key"] = String(res.sessionKey);
  };

  /** Shares one login between concurrent requests; a failed login is retried next time. */
  const connect = () => {
    if (!session) session = login().catch((err) => {
      session = null;
      throw err;
    });
    return session;
  };

  const call = async <T,>(path: string, init?: Parameters<HostClient["json"]>[1]): Promise<T> => {
    await connect();
    try {
      return await client.json<T>(path, init);
    } catch (err) {
      if (err instanceof HostError && err.status === 401) {
        session = null;
        await connect();
        return client.json<T>(path, init);
      }
      throw err;
    }
  };

  const gcode = async (code: string) => {
    await call(`/rr_gcode?gcode=${encodeURIComponent(code)}`);
  };

  return {
    kind: "duet",
    webUiUrl: client.base,
    async poll() {
      const res = await call<{ result: Model }>("/rr_model?flags=d99fn");
      return parseDuetModel(res.result || {});
    },
    pause: () => gcode("M25"),
    resume: () => gcode("M24"),
    cancel: () => gcode("M25\nM0"),
    async setHeater(id, c) {
      if (id === "bed") await gcode(`M140 S${c}`);
      else if (id === "chamber") await gcode(`M141 S${c}`);
      else await gcode(`M568 P${id.split(":")[1]} S${c} A2`);
    },
    setFan: (id, pct) => gcode(`M106 P${id} S${(pct / 100).toFixed(2)}`),
    setSpeed: (v) => gcode(`M220 S${Math.round(Number(v))}`),
    home: (axes: Axis[]) => gcode(`G28 ${axes.map((a) => a.toUpperCase()).join(" ")}`.trim()),
    jog: (d, feed) =>
      gcode(`M120\nG91\nG1 ${(Object.keys(d) as Axis[]).map((a) => `${a.toUpperCase()}${d[a]}`).join(" ")} F${feed}\nM121`),
    extrude: (mm, feed) => gcode(`M83\nG1 E${mm} F${feed}`),
    motorsOff: () => gcode("M18"),
    emergencyStop: () => gcode("M112"),
    connect: () => gcode("M999"),
    async sendGcode(script) {
      await gcode(script);
      const resp = await client.request("/rr_reply");
      return resp.text();
    },
    async listFiles() {
      const res = await call<{ files?: { type: string; name: string; size?: number; date?: string }[] }>(
        `/rr_filelist?dir=${encodeURIComponent("0:/gcodes")}&first=0`
      );
      return (res.files || [])
        .filter((f) => f.type === "f")
        .map((f) => ({ path: `0:/gcodes/${f.name}`, name: f.name, size: f.size ?? null, modified: f.date ? Date.parse(f.date) : null }))
        .sort((a, b) => (b.modified || 0) - (a.modified || 0));
    },
    printFile: (path) => gcode(`M32 "${path}"`),
    deleteFile: async (path) => void (await call(`/rr_delete?name=${encodeURIComponent(path)}`)),
    async upload(file, name, startPrint) {
      const path = `0:/gcodes/${name}`;
      const res = await call<{ err?: number }>(`/rr_upload?name=${encodeURIComponent(path)}`, {
        method: "POST",
        headers: { "Content-Type": "application/octet-stream" },
        body: file,
      });
      if (res?.err) throw new Error(`Duet rejected the upload (err ${res.err})`);
      if (startPrint) await gcode(`M32 "${path}"`);
    },
  };
}
