import { HostClient } from "./http";
import type { Axis, DeviceDriver, DeviceFan, DeviceHeater, DeviceLight, DeviceSnapshot, DeviceState } from "./types";

type Status = Record<string, Record<string, unknown> | undefined>;

const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);

function titleCase(s: string): string {
  return s.replace(/_/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
}

/** Splits "heater_generic chamber" into ["heater_generic", "chamber"]. */
function splitObject(name: string): [string, string] {
  const i = name.indexOf(" ");
  return i < 0 ? [name, ""] : [name.slice(0, i), name.slice(i + 1)];
}

const QUERY_PREFIXES = [
  "extruder",
  "heater_bed",
  "heater_generic",
  "temperature_sensor",
  "temperature_fan",
  "fan",
  "fan_generic",
  "heater_fan",
  "controller_fan",
  "output_pin",
  "led",
  "neopixel",
  "dotstar",
];

export function parseMoonrakerStatus(status: Status, objects: string[], thumbnailUrl: string | null): DeviceSnapshot {
  const ps = status.print_stats || {};
  const webhooks = status.webhooks || {};
  const vsd = status.virtual_sdcard || {};
  const display = status.display_status || {};
  const gm = status.gcode_move || {};
  const th = status.toolhead || {};

  const klippyState = String(webhooks.state || "ready");
  const psState = String(ps.state || "standby");
  let state: DeviceState = "idle";
  if (klippyState === "shutdown" || klippyState === "error") state = "error";
  else if (klippyState === "startup") state = "busy";
  else if (psState === "printing") state = "printing";
  else if (psState === "paused") state = "paused";
  else if (psState === "complete") state = "finished";
  else if (psState === "error") state = "error";
  else if (String((status.idle_timeout || {}).state) === "Printing") state = "busy";

  const heaters: DeviceHeater[] = [];
  const fans: DeviceFan[] = [];
  const lights: DeviceLight[] = [];
  for (const obj of objects) {
    const [type, name] = splitObject(obj);
    const s = status[obj];
    if (!s) continue;
    if (type.startsWith("extruder") && !name) {
      heaters.push({ id: obj, label: type === "extruder" ? "Nozzle" : `Nozzle ${type.slice(8)}`, actual: num(s.temperature), target: num(s.target), max: 300, settable: true });
    } else if (type === "heater_bed") {
      heaters.push({ id: obj, label: "Bed", actual: num(s.temperature), target: num(s.target), max: 130, settable: true });
    } else if (type === "heater_generic") {
      heaters.push({ id: obj, label: titleCase(name), actual: num(s.temperature), target: num(s.target), max: 100, settable: true });
    } else if (type === "temperature_fan") {
      heaters.push({ id: obj, label: titleCase(name), actual: num(s.temperature), target: num(s.target), max: 100, settable: false });
    } else if (type === "temperature_sensor") {
      heaters.push({ id: obj, label: titleCase(name), actual: num(s.temperature), target: null, max: 0, settable: false });
    } else if (type === "fan") {
      fans.push({ id: obj, label: "Part fan", percent: num(s.speed) === null ? null : Math.round(num(s.speed)! * 100), settable: true });
    } else if (type === "fan_generic" || type === "heater_fan" || type === "controller_fan") {
      fans.push({
        id: obj,
        label: titleCase(name),
        percent: num(s.speed) === null ? null : Math.round(num(s.speed)! * 100),
        settable: type === "fan_generic",
      });
    } else if (type === "output_pin" && !name.startsWith("_")) {
      lights.push({ id: obj, label: titleCase(name), on: num(s.value) === null ? null : num(s.value)! > 0 });
    } else if ((type === "led" || type === "neopixel" || type === "dotstar") && !name.startsWith("_")) {
      const data = Array.isArray(s.color_data) ? (s.color_data as number[][]) : [];
      lights.push({ id: obj, label: titleCase(name), on: data.some((c) => c.some((v) => v > 0)) });
    }
  }
  heaters.sort((a, b) => Number(b.settable) - Number(a.settable));

  const filename = typeof ps.filename === "string" && ps.filename ? ps.filename : null;
  const progress = num(vsd.progress) ?? num(display.progress);
  const elapsed = num(ps.print_duration);
  const info = (ps.info || {}) as Record<string, unknown>;
  const remaining = progress && progress > 0 && elapsed !== null ? Math.max(0, elapsed / progress - elapsed) : null;
  const pos = Array.isArray(gm.gcode_position) ? (gm.gcode_position as number[]) : Array.isArray(th.position) ? (th.position as number[]) : null;

  const alerts: { message: string }[] = [];
  if (state === "error") alerts.push({ message: String(webhooks.state_message || ps.message || "Klipper reported an error").trim() });
  else if (typeof display.message === "string" && display.message) alerts.push({ message: display.message });

  return {
    state,
    stateText: klippyState !== "ready" ? `Klipper ${klippyState}` : titleCase(psState),
    job:
      filename && state !== "idle"
        ? {
            name: filename,
            progress: progress === null ? null : progress * 100,
            elapsedS: elapsed,
            remainingS: remaining,
            layer: num(info.current_layer),
            totalLayers: num(info.total_layer),
            thumbnailUrl,
          }
        : null,
    heaters,
    fans,
    lights,
    speed: { kind: "percent", value: num(gm.speed_factor) === null ? null : Math.round(num(gm.speed_factor)! * 100) },
    position: pos ? { x: pos[0], y: pos[1], z: pos[2] } : null,
    alerts,
    details: [
      { label: "Homed", value: String(th.homed_axes || "none").toUpperCase() || "none" },
      { label: "Flow", value: num(gm.extrude_factor) === null ? "—" : `${Math.round(num(gm.extrude_factor)! * 100)}%` },
    ],
    updatedAt: Date.now(),
  };
}

export function createMoonrakerDriver(client: HostClient): DeviceDriver {
  let objects: string[] | null = null;
  let thumb: { file: string; url: string | null } | null = null;

  const gcode = async (script: string) => {
    await client.json(`/printer/gcode/script?script=${encodeURIComponent(script)}`, { method: "POST" });
  };

  const loadObjects = async () => {
    const res = await client.json<{ result: { objects: string[] } }>("/printer/objects/list");
    objects = res.result.objects.filter((o) => QUERY_PREFIXES.includes(splitObject(o)[0]));
    return objects;
  };

  const thumbnailFor = async (file: string | null): Promise<string | null> => {
    if (!file) return null;
    if (thumb?.file === file) return thumb.url;
    let url: string | null = null;
    try {
      const meta = await client.json<{ result: { thumbnails?: { relative_path: string; width: number }[] } }>(
        `/server/files/metadata?filename=${encodeURIComponent(file)}`
      );
      const best = (meta.result.thumbnails || []).sort((a, b) => b.width - a.width)[0];
      if (best) {
        const dir = file.includes("/") ? file.slice(0, file.lastIndexOf("/") + 1) : "";
        url = client.url(`/server/files/gcodes/${encodeURI(dir + best.relative_path)}`);
      }
    } catch {
      url = null;
    }
    thumb = { file, url };
    return url;
  };

  return {
    kind: "moonraker",
    webUiUrl: client.base.replace(/:7125$/, ""),
    async poll() {
      const objs = objects || (await loadObjects());
      const query = ["webhooks", "print_stats", "virtual_sdcard", "display_status", "gcode_move", "toolhead", "idle_timeout", ...objs]
        .map((o) => encodeURIComponent(o))
        .join("&");
      const res = await client.json<{ result: { status: Status } }>(`/printer/objects/query?${query}`);
      const status = res.result.status;
      const file = typeof status.print_stats?.filename === "string" ? (status.print_stats.filename as string) : null;
      const snap = parseMoonrakerStatus(status, objs, await thumbnailFor(file || null));
      if (snap.state === "error" || status.webhooks?.state !== "ready") objects = null;
      return snap;
    },
    pause: async () => void (await client.json("/printer/print/pause", { method: "POST" })),
    resume: async () => void (await client.json("/printer/print/resume", { method: "POST" })),
    cancel: async () => void (await client.json("/printer/print/cancel", { method: "POST" })),
    async setHeater(id, c) {
      const [type, name] = splitObject(id);
      await gcode(`SET_HEATER_TEMPERATURE HEATER=${type === "heater_generic" ? name : type} TARGET=${c}`);
    },
    async setFan(id, pct) {
      const [type, name] = splitObject(id);
      if (type === "fan") await gcode(`M106 S${Math.round((pct / 100) * 255)}`);
      else await gcode(`SET_FAN_SPEED FAN=${name} SPEED=${(pct / 100).toFixed(2)}`);
    },
    async setLight(id, on) {
      const [type, name] = splitObject(id);
      if (type === "output_pin") await gcode(`SET_PIN PIN=${name} VALUE=${on ? 1 : 0}`);
      else await gcode(`SET_LED LED=${name} RED=${on ? 1 : 0} GREEN=${on ? 1 : 0} BLUE=${on ? 1 : 0} WHITE=${on ? 1 : 0}`);
    },
    setSpeed: async (v) => gcode(`M220 S${Math.round(Number(v))}`),
    home: async (axes: Axis[]) => gcode(`G28 ${axes.map((a) => a.toUpperCase()).join(" ")}`.trim()),
    async jog(d, feed) {
      const moves = (Object.keys(d) as Axis[]).map((a) => `${a.toUpperCase()}${d[a]}`).join(" ");
      await gcode(`G91\nG1 ${moves} F${feed}\nG90`);
    },
    extrude: async (mm, feed) => gcode(`M83\nG1 E${mm} F${feed}`),
    motorsOff: async () => gcode("M84"),
    emergencyStop: async () => void (await client.json("/printer/emergency_stop", { method: "POST" })),
    async connect() {
      objects = null;
      await client.json("/printer/firmware_restart", { method: "POST" });
    },
    async sendGcode(script) {
      await gcode(script);
    },
    async listFiles() {
      const res = await client.json<{ result: { path: string; modified: number; size: number }[] }>("/server/files/list?root=gcodes");
      return res.result
        .map((f) => ({ path: f.path, name: f.path.split("/").pop() || f.path, size: f.size, modified: f.modified * 1000 }))
        .sort((a, b) => (b.modified || 0) - (a.modified || 0));
    },
    printFile: async (path) => void (await client.json(`/printer/print/start?filename=${encodeURIComponent(path)}`, { method: "POST" })),
    deleteFile: async (path) => void (await client.json(`/server/files/gcodes/${encodeURI(path)}`, { method: "DELETE" })),
    async upload(file, name, startPrint) {
      const form = new FormData();
      form.append("file", file, name);
      form.append("root", "gcodes");
      if (startPrint) form.append("print", "true");
      await client.json("/server/files/upload", { method: "POST", body: form });
    },
    async camera() {
      const res = await client.json<{ result: { webcams: { enabled?: boolean; stream_url?: string; snapshot_url?: string }[] } }>(
        "/server/webcams/list"
      );
      const cam = res.result.webcams.find((w) => w.enabled !== false && (w.stream_url || w.snapshot_url));
      if (!cam) return null;
      const webUi = new URL(client.base.replace(/:7125$/, ""));
      const resolve = (u: string) => client.url(new URL(u, `${webUi.origin}/`).toString());
      return cam.stream_url ? { url: resolve(cam.stream_url), kind: "mjpeg" } : { url: resolve(cam.snapshot_url!), kind: "snapshot" };
    },
  };
}
