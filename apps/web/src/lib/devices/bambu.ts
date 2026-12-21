import { bambuFetchJson, parseBambuDeviceState } from "../bambuApi";
import type { Axis, DeviceDriver, DeviceFan, DeviceHeater, DeviceLight, DeviceSnapshot, DeviceState } from "./types";

const num = (v: unknown): number | null => {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "string" && v.trim() !== "" && Number.isFinite(Number(v))) return Number(v);
  return null;
};

/** Bambu Studio's names for `stg_cur` print stages. */
const STAGES: Record<number, string> = {
  1: "Auto bed leveling",
  2: "Heatbed preheating",
  3: "Sweeping XY mech mode",
  4: "Changing filament",
  5: "M400 pause",
  6: "Paused: filament runout",
  7: "Heating hotend",
  8: "Calibrating extrusion",
  9: "Scanning bed surface",
  10: "Inspecting first layer",
  11: "Identifying build plate type",
  12: "Calibrating Micro Lidar",
  13: "Homing toolhead",
  14: "Cleaning nozzle tip",
  15: "Checking extruder temperature",
  16: "Paused by the user",
  17: "Paused: front cover falling",
  18: "Calibrating the micro lidar",
  19: "Calibrating extrusion flow",
  20: "Paused: nozzle temperature malfunction",
  21: "Paused: heatbed temperature malfunction",
  22: "Unloading filament",
  23: "Paused: skipped step",
  24: "Loading filament",
  25: "Calibrating motor noise",
  26: "Paused: AMS lost",
  27: "Paused: heatbreak fan too slow",
  28: "Paused: chamber temperature control error",
  29: "Cooling chamber",
  30: "Paused by inserted G-code",
  31: "Motor noise showoff",
  32: "Paused: nozzle filament covered",
  33: "Paused: cutter error",
  34: "Paused: first layer error",
  35: "Paused: nozzle clog",
};

const GCODE_LABELS: Record<string, string> = {
  IDLE: "Idle",
  PREPARE: "Preparing",
  SLICING: "Slicing",
  RUNNING: "Printing",
  PAUSE: "Paused",
  FINISH: "Finished",
  FAILED: "Failed",
};

const GCODE_STATES: Record<string, DeviceState> = {
  IDLE: "idle",
  PREPARE: "busy",
  SLICING: "busy",
  RUNNING: "printing",
  PAUSE: "paused",
  FINISH: "finished",
  FAILED: "error",
};

const SPEED_MODES = [
  { value: "silent", label: "Silent" },
  { value: "standard", label: "Standard" },
  { value: "sport", label: "Sport" },
  { value: "ludicrous", label: "Ludicrous" },
];

/** A1 and A1 mini have no chamber, auxiliary fan or chamber fan. */
function isBedSlinger(model: string): boolean {
  return /^(N1|N2S|A1)/i.test(model.trim()) || /a1/i.test(model);
}

/** X1-series printers have a Micro Lidar. */
function isX1(model: string): boolean {
  return /^(BL-P00|C13)/i.test(model.trim()) || /\bx1/i.test(model);
}

/** X1 and H2 printers have a chamber thermistor; P1 and A1 report a placeholder value. */
function hasChamberSensor(model: string): boolean {
  return isX1(model) || /^O1/i.test(model.trim()) || /\bh2/i.test(model);
}

const hex4 = (n: number) => (n >>> 0).toString(16).toUpperCase().padStart(4, "0");

/** Formats Bambu's `print_error` integer the way Studio shows it, e.g. 0300-400C. */
export function formatBambuErrorCode(code: number): string {
  return `${hex4(code >>> 16)}-${hex4(code & 0xffff)}`;
}

export interface BambuTaskInfo {
  cover: string | null;
  startTime: number | null;
}

export function parseBambuStatus(
  raw: Record<string, unknown>,
  model: string,
  online: boolean,
  task: BambuTaskInfo | null
): DeviceSnapshot {
  const root = ((raw.print as Record<string, unknown>) || raw) as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
  const live = parseBambuDeviceState(raw);
  const gcodeState = String(root.gcode_state || "IDLE").toUpperCase();
  let state: DeviceState = online ? GCODE_STATES[gcodeState] || "busy" : "offline";
  const stage = num(root.stg_cur);
  const stageName = stage !== null && STAGES[stage] ? STAGES[stage] : null;
  if (state === "printing" && stage === 16) state = "paused";
  const slinger = isBedSlinger(model);

  const heaters: DeviceHeater[] = [
    { id: "nozzle", label: "Nozzle", actual: live.nozzleTemp, target: live.nozzleTarget, max: 300, settable: true },
    { id: "bed", label: "Bed", actual: live.bedTemp, target: live.bedTarget, max: slinger ? 100 : 110, settable: true },
  ];
  if (hasChamberSensor(model) && num(root.chamber_temper) !== null) {
    heaters.push({ id: "chamber", label: "Chamber", actual: num(root.chamber_temper), target: null, max: 0, settable: false });
  }

  const fanPct = (v: unknown) => (num(v) === null ? null : Math.floor(num(v)! / 1.5) * 10);
  const fans: DeviceFan[] = [{ id: "part", label: "Part fan", percent: fanPct(root.cooling_fan_speed), settable: true }];
  if (!slinger) {
    fans.push({ id: "aux", label: "Aux fan", percent: fanPct(root.big_fan1_speed), settable: true });
    fans.push({ id: "chamber", label: "Chamber fan", percent: fanPct(root.big_fan2_speed), settable: true });
  }

  const lights: DeviceLight[] = (Array.isArray(root.lights_report) ? root.lights_report : [])
    .filter((l: { node?: string }) => l.node === "chamber_light" || l.node === "work_light")
    .map((l: { node: string; mode?: string }) => ({
      id: l.node === "work_light" ? "work" : "chamber",
      label: l.node === "work_light" ? "Work light" : "Chamber light",
      on: l.mode === "on" || l.mode === "flashing",
    }));

  const alerts: DeviceSnapshot["alerts"] = [];
  const printError = num(root.print_error) ?? 0;
  if (printError) alerts.push({ message: `Print error ${formatBambuErrorCode(printError)}`, clearable: true });
  for (const h of Array.isArray(root.hms) ? root.hms : []) {
    const attr = num(h.attr) ?? 0;
    const code = num(h.code) ?? 0;
    alerts.push({ message: `HMS ${hex4(attr >>> 16)}_${hex4(attr & 0xffff)}_${hex4(code >>> 16)}_${hex4(code & 0xffff)}` });
  }

  const homeFlag = num(root.home_flag);
  const bit = (n: number) => (homeFlag === null ? null : ((homeFlag >>> n) & 1) === 1);
  const xcam = (root.xcam || {}) as Record<string, unknown>;

  const spdLvl = num(root.spd_lvl);
  const hasJob = ["RUNNING", "PAUSE", "PREPARE", "FINISH", "FAILED"].includes(gcodeState);
  const name = typeof root.subtask_name === "string" && root.subtask_name ? root.subtask_name : null;

  return {
    state,
    stateText: !online ? "Offline" : stageName && state !== "idle" && state !== "finished" ? stageName : GCODE_LABELS[gcodeState] || gcodeState,
    job:
      hasJob && name
        ? {
            name,
            progress: num(root.mc_percent),
            elapsedS: task?.startTime && (state === "printing" || state === "paused" || state === "busy") ? Math.max(0, (Date.now() - task.startTime) / 1000) : null,
            remainingS: num(root.mc_remaining_time) === null ? null : num(root.mc_remaining_time)! * 60,
            layer: num(root.layer_num),
            totalLayers: num(root.total_layer_num),
            thumbnailUrl: task?.cover || null,
          }
        : null,
    heaters,
    fans,
    lights,
    speed: { kind: "mode", value: spdLvl && spdLvl >= 1 && spdLvl <= 4 ? SPEED_MODES[spdLvl - 1].value : null, options: SPEED_MODES },
    position: null,
    alerts,
    ams: live.amsTrays,
    activeTray: num((root.ams as Record<string, unknown> | undefined)?.tray_now),
    // home_flag bits as Bambu Studio's DevPrintOptions reads them; odd bits mark firmware support.
    options: [
      { id: "auto_recovery", label: "Auto-recover from step loss", on: bit(4) },
      ...(bit(18) ? [{ id: "sound_enable", label: "Allow prompt sound", on: bit(17) }] : []),
      ...(bit(19) ? [{ id: "filament_tangle_detect", label: "Filament tangle detection", on: bit(20) }] : []),
      ...(bit(25) ? [{ id: "nozzle_blob_detect", label: "Nozzle clumping detection", on: bit(24) }] : []),
      ...(typeof xcam.buildplate_marker_detector === "boolean"
        ? [{ id: "buildplate_marker_detector", label: "Build plate marker detection", on: xcam.buildplate_marker_detector }]
        : []),
    ],
    details: [
      { label: "Nozzle", value: [live.nozzleDiameter ? `${live.nozzleDiameter} mm` : null, root.nozzle_type ? String(root.nozzle_type).replace(/_/g, " ") : null].filter(Boolean).join(" ") || "—" },
      { label: "Wi-Fi", value: typeof root.wifi_signal === "string" ? root.wifi_signal : "—" },
      { label: "Storage", value: root.sdcard === true ? "SD card inserted" : root.sdcard === false ? "No SD card" : "—" },
      { label: "Source", value: typeof root.print_type === "string" && root.print_type ? root.print_type : "—" },
    ],
    updatedAt: Date.now(),
  };
}

export function createBambuDriver(apiBase: string, credential: string, serial: string, model: string, online: () => boolean): DeviceDriver {
  const sn = encodeURIComponent(serial);
  let last: Record<string, any> = {}; // eslint-disable-line @typescript-eslint/no-explicit-any
  let task: { subtask: string; info: BambuTaskInfo } | null = null;

  const call = (method: string, path: string, body: unknown = {}) =>
    bambuFetchJson(apiBase, `/v1/printers/${sn}${path}`, { method, credential, body }).then(() => {});
  const gcode = (g: string) => call("POST", "/gcode", { gcode: g });

  const taskFor = async (subtask: string | null): Promise<BambuTaskInfo | null> => {
    if (!subtask) return null;
    if (task?.subtask === subtask) return task.info;
    let info: BambuTaskInfo = { cover: null, startTime: null };
    try {
      const res = await bambuFetchJson<{ hits?: { cover?: string; title?: string; deviceId?: string; startTime?: string }[] }>(
        apiBase,
        `/v1/cloud/user-service/my/tasks?deviceId=${sn}&limit=1`,
        { credential }
      );
      const hit = res.hits?.[0];
      if (hit && hit.deviceId === serial && hit.title === subtask) {
        info = { cover: hit.cover || null, startTime: hit.startTime ? Date.parse(hit.startTime) : null };
      }
    } catch {
      // the cover is optional
    }
    task = { subtask, info };
    return info;
  };

  return {
    kind: "bambu",
    async poll() {
      const raw = await bambuFetchJson<Record<string, unknown>>(apiBase, `/v1/printers/${sn}`, { credential });
      last = ((raw.print as Record<string, unknown>) || raw) as Record<string, unknown>;
      return parseBambuStatus(raw, model, online(), await taskFor(typeof last.subtask_name === "string" ? last.subtask_name : null));
    },
    pause: () => call("POST", "/job/pause"),
    resume: () => call("POST", "/job/resume"),
    cancel: () => call("POST", "/job/stop"),
    setHeater: (id, c) => call("PUT", `/temperatures/${id === "bed" ? "bed" : "nozzle"}`, { celsius: Math.round(c) }),
    setFan: (id, pct) => call("PUT", `/fans/${id}`, { percent: Math.round(pct) }),
    setLight: (id, on) => call("PUT", `/lights/${id}`, { on }),
    setSpeed: (mode) => call("PUT", "/job/speed", { mode: String(mode) }),
    home: (axes: Axis[]) => call("POST", "/motion/home", axes.length === 3 ? {} : Object.fromEntries(axes.map((a) => [a, true]))),
    jog: (d, feed) => call("POST", "/motion/move", { ...d, feed_rate: feed }),
    extrude: (mm, feed) => gcode(`M83\nG0 E${mm} F${feed}\n`),
    async sendGcode(script) {
      await gcode(script.endsWith("\n") ? script : `${script}\n`);
    },
    async camera() {
      const t = await bambuFetchJson<{ stream?: string }>(apiBase, `/v1/devices/${sn}/camera/ticket`, { method: "POST", credential });
      return t.stream ? { url: `${apiBase.replace(/\/+$/, "")}${t.stream}`, kind: "mjpeg" } : null;
    },
    async setOption(id, on) {
      if (id === "buildplate_marker_detector") {
        await call("PUT", "/camera/detection", { module_name: id, enable: on, allow_skip_parts: false });
      } else {
        await call("PUT", "/job/options", { [id]: on });
      }
    },
    clearError: () =>
      call("POST", "/errors/clear", {
        print_error: num(last.print_error) ?? 0,
        ...(typeof last.subtask_id === "string" ? { subtask_id: last.subtask_id } : {}),
      }),
    amsLoad: (amsId, slotId) => call("POST", "/ams/load", { ams_id: amsId, slot_id: slotId }),
    amsUnload: () => call("POST", "/ams/unload"),
    calibrationItems: [
      { id: "bed_leveling", label: "Bed leveling" },
      { id: "vibration", label: "Vibration compensation" },
      { id: "motor_noise", label: "Motor noise cancellation" },
      ...(isX1(model) ? [{ id: "lidar", label: "Micro Lidar calibration" }] : []),
    ],
    async calibrate(items) {
      const bits: Record<string, number> = { lidar: 1, bed_leveling: 2, vibration: 4, motor_noise: 8 };
      const option = items.reduce((acc, id) => acc | (bits[id] || 0), 0);
      if (option) await call("POST", "/calibration/start", { option });
    },
  };
}
