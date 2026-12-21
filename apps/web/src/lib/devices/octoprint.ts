import { HostClient, HostError } from "./http";
import type { Axis, DeviceDriver, DeviceHeater, DeviceSnapshot, DeviceState } from "./types";

const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);

interface OctoPrinter {
  state?: { text?: string; error?: string; flags?: Record<string, boolean> };
  temperature?: Record<string, { actual?: number; target?: number }>;
}

interface OctoJob {
  job?: { file?: { name?: string; path?: string; origin?: string } };
  progress?: { completion?: number | null; printTime?: number | null; printTimeLeft?: number | null };
  state?: string;
}

export function parseOctoPrintStatus(printer: OctoPrinter | null, job: OctoJob | null, thumbnailUrl: string | null): DeviceSnapshot {
  const flags = printer?.state?.flags || {};
  let state: DeviceState = "idle";
  if (!printer) state = "offline";
  else if (flags.error || flags.closedOrError) state = "error";
  else if (flags.paused || flags.pausing) state = "paused";
  else if (flags.printing || flags.cancelling) state = "printing";
  else if (!flags.operational) state = "offline";

  const heaters: DeviceHeater[] = [];
  for (const [key, t] of Object.entries(printer?.temperature || {})) {
    if (!/^(tool\d+|bed|chamber)$/.test(key) || !t) continue;
    const label = key === "bed" ? "Bed" : key === "chamber" ? "Chamber" : key === "tool0" ? "Nozzle" : `Nozzle ${Number(key.slice(4)) + 1}`;
    heaters.push({ id: key, label, actual: num(t.actual), target: num(t.target), max: key === "bed" ? 130 : key === "chamber" ? 80 : 300, settable: true });
  }

  const p = job?.progress || {};
  const name = job?.job?.file?.name || null;
  const alerts: { message: string }[] = [];
  if (printer?.state?.error) alerts.push({ message: printer.state.error });
  if (!printer) alerts.push({ message: "OctoPrint is not connected to the printer. Use Connect to open the serial link." });

  heaters.sort((a, b) => (a.id.startsWith("tool") ? 0 : 1) - (b.id.startsWith("tool") ? 0 : 1));

  return {
    state,
    stateText: printer?.state?.text || "Disconnected",
    job:
      name && (state === "printing" || state === "paused" || p.completion === 100)
        ? {
            name,
            progress: num(p.completion),
            elapsedS: num(p.printTime),
            remainingS: num(p.printTimeLeft),
            layer: null,
            totalLayers: null,
            thumbnailUrl,
          }
        : null,
    heaters,
    // OctoPrint does not report fan speeds; the part fan is write-only via M106.
    fans: [{ id: "part", label: "Part fan", percent: null, settable: true }],
    lights: [],
    speed: { kind: "percent", value: null },
    position: null,
    alerts,
    details: [{ label: "Job state", value: job?.state || "—" }],
    updatedAt: Date.now(),
  };
}

export function createOctoPrintDriver(client: HostClient): DeviceDriver {
  const command = (commands: string[]) => client.request("/api/printer/command", { method: "POST", json: { commands } }).then(() => {});
  let thumbs: Record<string, string> = {};

  const thumbnailFor = async (path: string | undefined): Promise<string | null> => {
    if (!path) return null;
    if (path in thumbs) return thumbs[path] || null;
    try {
      const f = await client.json<{ thumbnail?: string }>(`/api/files/local/${encodeURI(path)}`);
      thumbs[path] = f.thumbnail ? client.url(`/${f.thumbnail.replace(/^\//, "")}`) : "";
    } catch {
      thumbs[path] = "";
    }
    return thumbs[path] || null;
  };

  return {
    kind: "octoprint",
    webUiUrl: client.base,
    async poll() {
      let printer: OctoPrinter | null = null;
      try {
        printer = await client.json<OctoPrinter>("/api/printer");
      } catch (err) {
        if (!(err instanceof HostError && err.status === 409)) throw err;
      }
      const job = await client.json<OctoJob>("/api/job");
      if (job.job?.file?.path && Object.keys(thumbs).length > 32) thumbs = {};
      return parseOctoPrintStatus(printer, job, await thumbnailFor(job.job?.file?.origin === "local" ? job.job.file.path : undefined));
    },
    pause: async () => void (await client.request("/api/job", { method: "POST", json: { command: "pause", action: "pause" } })),
    resume: async () => void (await client.request("/api/job", { method: "POST", json: { command: "pause", action: "resume" } })),
    cancel: async () => void (await client.request("/api/job", { method: "POST", json: { command: "cancel" } })),
    async setHeater(id, c) {
      if (id === "bed") await client.request("/api/printer/bed", { method: "POST", json: { command: "target", target: c } });
      else if (id === "chamber") await client.request("/api/printer/chamber", { method: "POST", json: { command: "target", target: c } });
      else await client.request("/api/printer/tool", { method: "POST", json: { command: "target", targets: { [id]: c } } });
    },
    setFan: async (_id, pct) => command([pct > 0 ? `M106 S${Math.round((pct / 100) * 255)}` : "M107"]),
    setSpeed: async (v) => void (await client.request("/api/printer/printhead", { method: "POST", json: { command: "feedrate", factor: Math.round(Number(v)) } })),
    home: async (axes: Axis[]) => void (await client.request("/api/printer/printhead", { method: "POST", json: { command: "home", axes } })),
    jog: async (d, feed) => void (await client.request("/api/printer/printhead", { method: "POST", json: { command: "jog", ...d, speed: feed } })),
    extrude: async (mm, feed) => void (await client.request("/api/printer/tool", { method: "POST", json: { command: "extrude", amount: mm, speed: feed } })),
    motorsOff: async () => command(["M18"]),
    emergencyStop: async () => command(["M112"]),
    connect: async () => void (await client.request("/api/connection", { method: "POST", json: { command: "connect", autoconnect: true } })),
    sendGcode: async (script) => command(script.split("\n").map((l) => l.trim()).filter(Boolean)),
    async listFiles() {
      const res = await client.json<{ files: OctoFile[] }>("/api/files/local?recursive=true");
      const out: { path: string; name: string; size: number | null; modified: number | null }[] = [];
      const walk = (files: OctoFile[]) => {
        for (const f of files) {
          if (f.type === "folder") walk(f.children || []);
          else if (f.type === "machinecode") out.push({ path: f.path, name: f.display || f.name, size: f.size ?? null, modified: f.date ? f.date * 1000 : null });
        }
      };
      walk(res.files || []);
      return out.sort((a, b) => (b.modified || 0) - (a.modified || 0));
    },
    printFile: async (path) => void (await client.request(`/api/files/local/${encodeURI(path)}`, { method: "POST", json: { command: "select", print: true } })),
    deleteFile: async (path) => void (await client.request(`/api/files/local/${encodeURI(path)}`, { method: "DELETE" })),
    async upload(file, name, startPrint) {
      const form = new FormData();
      form.append("file", file, name);
      form.append("select", startPrint ? "true" : "false");
      form.append("print", startPrint ? "true" : "false");
      await client.request("/api/files/local", { method: "POST", body: form });
    },
    async camera() {
      const s = await client.json<{
        webcam?: {
          webcamEnabled?: boolean;
          streamUrl?: string;
          snapshotUrl?: string;
          defaultWebcam?: string;
          webcams?: { name?: string; compat?: { stream?: string; snapshot?: string } }[];
        };
        plugins?: { classicwebcam?: { stream?: string; snapshot?: string } };
      }>("/api/settings");
      // OctoPrint 1.9+ lists webcam providers; older versions only have streamUrl/snapshotUrl.
      const cams = s.webcam?.webcams || [];
      const preferred = cams.find((c) => c.name === s.webcam?.defaultWebcam && (c.compat?.stream || c.compat?.snapshot)) || cams.find((c) => c.compat?.stream || c.compat?.snapshot);
      const stream = preferred?.compat?.stream || s.plugins?.classicwebcam?.stream || s.webcam?.streamUrl;
      const snapshot = preferred?.compat?.snapshot || s.plugins?.classicwebcam?.snapshot || s.webcam?.snapshotUrl;
      if (s.webcam?.webcamEnabled === false || (!stream && !snapshot)) return null;
      const resolve = (u: string) => client.url(new URL(u, `${client.base}/`).toString());
      return stream ? { url: resolve(stream), kind: "mjpeg" } : { url: resolve(snapshot!), kind: "snapshot" };
    },
  };
}

interface OctoFile {
  type: string;
  name: string;
  display?: string;
  path: string;
  size?: number;
  date?: number;
  children?: OctoFile[];
}
