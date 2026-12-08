import { HostClient } from "./http";
import type { DeviceDriver, DeviceSnapshot, DeviceState } from "./types";

const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);

interface PrusaStatus {
  job?: { id?: number; progress?: number; time_remaining?: number; time_printing?: number };
  printer?: Record<string, unknown>;
}

interface PrusaJob {
  id?: number;
  file?: { name?: string; display_name?: string; path?: string; refs?: { thumbnail?: string } };
}

const STATE_MAP: Record<string, DeviceState> = {
  IDLE: "idle",
  READY: "idle",
  STOPPED: "idle",
  BUSY: "busy",
  PRINTING: "printing",
  PAUSED: "paused",
  FINISHED: "finished",
  ERROR: "error",
  ATTENTION: "error",
};

export function parsePrusaLinkStatus(status: PrusaStatus, job: PrusaJob | null, thumbnailUrl: string | null): DeviceSnapshot {
  const p = status.printer || {};
  const raw = String(p.state || "IDLE").toUpperCase();
  const state = STATE_MAP[raw] || "busy";
  const alerts: { message: string }[] = [];
  if (raw === "ATTENTION") alerts.push({ message: "The printer needs attention. Check its screen." });
  if (raw === "ERROR") alerts.push({ message: "The printer reports an error. Check its screen." });
  const j = status.job;
  const name = job?.file?.display_name || job?.file?.name || null;
  const rpm = (v: unknown) => (num(v) === null ? "—" : `${num(v)} RPM`);
  return {
    state,
    stateText: raw.charAt(0) + raw.slice(1).toLowerCase(),
    job: j?.id
      ? {
          name,
          progress: num(j.progress),
          elapsedS: num(j.time_printing),
          remainingS: num(j.time_remaining),
          layer: null,
          totalLayers: null,
          thumbnailUrl,
        }
      : null,
    // PrusaLink reports temperatures but has no API to change them.
    heaters: [
      { id: "nozzle", label: "Nozzle", actual: num(p.temp_nozzle), target: num(p.target_nozzle), max: 300, settable: false },
      { id: "bed", label: "Bed", actual: num(p.temp_bed), target: num(p.target_bed), max: 120, settable: false },
    ],
    fans: [],
    lights: [],
    speed: null,
    position: num(p.axis_z) !== null ? { x: num(p.axis_x) ?? NaN, y: num(p.axis_y) ?? NaN, z: num(p.axis_z)! } : null,
    alerts,
    details: [
      { label: "Speed", value: num(p.speed) === null ? "—" : `${p.speed}%` },
      { label: "Flow", value: num(p.flow) === null ? "—" : `${p.flow}%` },
      { label: "Print fan", value: rpm(p.fan_print) },
      { label: "Hotend fan", value: rpm(p.fan_hotend) },
    ],
    updatedAt: Date.now(),
  };
}

export function createPrusaLinkDriver(client: HostClient): DeviceDriver {
  let jobId: number | null = null;
  let storage: string | null = null;
  const thumbs = new Map<string, string>();

  const storageName = async () => {
    if (storage) return storage;
    const res = await client.json<{ storage_list?: { path?: string; name?: string; available?: boolean; read_only?: boolean }[] }>("/api/v1/storage");
    const s = (res.storage_list || []).find((x) => x.available !== false && !x.read_only);
    storage = (s?.path || `/${s?.name || "usb"}`).replace(/^\/|\/$/g, "");
    return storage;
  };

  /** Thumbnails need digest auth, so fetch them and hand <img> an object URL. */
  const thumbnailFor = async (ref: string | undefined) => {
    if (!ref) return null;
    if (!thumbs.has(ref)) {
      try {
        const blob = await (await client.request(ref)).blob();
        thumbs.set(ref, URL.createObjectURL(blob));
      } catch {
        thumbs.set(ref, "");
      }
    }
    return thumbs.get(ref) || null;
  };

  const encPath = (path: string) => path.split("/").map(encodeURIComponent).join("/");

  return {
    kind: "prusalink",
    webUiUrl: client.base,
    async poll() {
      const status = await client.json<PrusaStatus>("/api/v1/status");
      jobId = status.job?.id ?? null;
      let job: PrusaJob | null = null;
      if (jobId) job = await client.json<PrusaJob>("/api/v1/job").catch(() => null);
      return parsePrusaLinkStatus(status, job, await thumbnailFor(job?.file?.refs?.thumbnail));
    },
    async pause() {
      if (jobId) await client.request(`/api/v1/job/${jobId}/pause`, { method: "PUT" });
    },
    async resume() {
      if (jobId) await client.request(`/api/v1/job/${jobId}/resume`, { method: "PUT" });
    },
    async cancel() {
      if (jobId) await client.request(`/api/v1/job/${jobId}`, { method: "DELETE" });
    },
    async listFiles() {
      const st = await storageName();
      const res = await client.json<{ children?: { name: string; display_name?: string; type?: string; size?: number; m_timestamp?: number }[] }>(
        `/api/v1/files/${st}`
      );
      return (res.children || [])
        .filter((f) => f.type === "PRINT_FILE")
        .map((f) => ({ path: f.name, name: f.display_name || f.name, size: f.size ?? null, modified: f.m_timestamp ? f.m_timestamp * 1000 : null }))
        .sort((a, b) => (b.modified || 0) - (a.modified || 0));
    },
    printFile: async (path) => void (await client.request(`/api/v1/files/${await storageName()}/${encPath(path)}`, { method: "POST" })),
    deleteFile: async (path) => void (await client.request(`/api/v1/files/${await storageName()}/${encPath(path)}`, { method: "DELETE" })),
    async upload(file, name, startPrint) {
      await client.request(`/api/v1/files/${await storageName()}/${encPath(name)}`, {
        method: "PUT",
        headers: {
          "Content-Type": "application/octet-stream",
          "Print-After-Upload": startPrint ? "?1" : "?0",
          Overwrite: "?1",
        },
        body: file,
      });
    },
  };
}
