import type { BambuAmsTray } from "../bambuApi";

/** Printer connection families the Device tab can drive. */
export type DeviceKind = "bambu" | "moonraker" | "octoprint" | "prusalink" | "duet";

export type LocalDeviceKind = Exclude<DeviceKind, "bambu">;

export const LOCAL_DEVICE_KINDS: { kind: LocalDeviceKind; label: string; hint: string; defaultPort: string }[] = [
  { kind: "moonraker", label: "Klipper (Moonraker)", hint: "Mainsail, Fluidd, KlipperScreen hosts", defaultPort: "7125" },
  { kind: "octoprint", label: "OctoPrint", hint: "Marlin or any OctoPrint-connected printer", defaultPort: "80" },
  { kind: "prusalink", label: "PrusaLink", hint: "MK4, MK3.9, XL, MINI, Core One", defaultPort: "80" },
  { kind: "duet", label: "Duet / RepRapFirmware", hint: "Duet 2/3 standalone or SBC", defaultPort: "80" },
];

/** A LAN printer saved in this browser. */
export interface LocalDeviceConfig {
  id: string;
  kind: LocalDeviceKind;
  name: string;
  /** Host origin, e.g. http://192.168.1.40:7125 */
  url: string;
  /** OctoPrint/Moonraker/PrusaLink API key. */
  apiKey?: string;
  /** PrusaLink digest user (default "maker"). */
  username?: string;
  /** PrusaLink digest or Duet board password. */
  password?: string;
}

export type DeviceState = "idle" | "printing" | "paused" | "finished" | "error" | "busy" | "offline";

export interface DeviceHeater {
  id: string;
  label: string;
  actual: number | null;
  target: number | null;
  max: number;
  settable: boolean;
}

export interface DeviceFan {
  id: string;
  label: string;
  percent: number | null;
  settable: boolean;
}

export interface DeviceLight {
  id: string;
  label: string;
  on: boolean | null;
}

export interface DeviceJob {
  name: string | null;
  progress: number | null;
  elapsedS: number | null;
  remainingS: number | null;
  layer: number | null;
  totalLayers: number | null;
  thumbnailUrl: string | null;
}

export type DeviceSpeed =
  | { kind: "percent"; value: number | null }
  | { kind: "mode"; value: string | null; options: { value: string; label: string }[] };

export interface DeviceToggle {
  id: string;
  label: string;
  on: boolean | null;
}

export interface DeviceSnapshot {
  state: DeviceState;
  stateText: string;
  job: DeviceJob | null;
  heaters: DeviceHeater[];
  fans: DeviceFan[];
  lights: DeviceLight[];
  speed: DeviceSpeed | null;
  position: { x: number; y: number; z: number } | null;
  /** Active fault or attention message, with an optional help link. */
  alerts: { message: string; clearable?: boolean }[];
  ams?: BambuAmsTray[];
  activeTray?: number | null;
  options?: DeviceToggle[];
  details: { label: string; value: string }[];
  updatedAt: number;
}

export interface DeviceFile {
  path: string;
  name: string;
  size: number | null;
  modified: number | null;
}

export interface DeviceCamera {
  /** MJPEG stream or still image URL usable as <img src>. */
  url: string;
  kind: "mjpeg" | "snapshot";
}

export type Axis = "x" | "y" | "z";

/**
 * One driver per printer. Optional methods are absent when the printer API
 * has no equivalent, and the Device tab hides the matching controls.
 */
export interface DeviceDriver {
  kind: DeviceKind;
  poll(): Promise<DeviceSnapshot>;
  pause(): Promise<void>;
  resume(): Promise<void>;
  cancel(): Promise<void>;
  setHeater?(id: string, celsius: number): Promise<void>;
  setFan?(id: string, percent: number): Promise<void>;
  setLight?(id: string, on: boolean): Promise<void>;
  setSpeed?(value: number | string): Promise<void>;
  home?(axes: Axis[]): Promise<void>;
  jog?(delta: Partial<Record<Axis, number>>, feedMmMin: number): Promise<void>;
  extrude?(mm: number, feedMmMin: number): Promise<void>;
  motorsOff?(): Promise<void>;
  emergencyStop?(): Promise<void>;
  /** Reconnects the host to its printer (OctoPrint serial link, Klipper firmware restart). */
  connect?(): Promise<void>;
  sendGcode?(script: string): Promise<string | void>;
  listFiles?(): Promise<DeviceFile[]>;
  printFile?(path: string): Promise<void>;
  deleteFile?(path: string): Promise<void>;
  /** Uploads plain G-code (or .gcode.3mf for Bambu) and optionally starts it. */
  upload?(file: Blob, name: string, startPrint: boolean): Promise<void>;
  camera?(): Promise<DeviceCamera | null>;
  setOption?(id: string, on: boolean): Promise<void>;
  clearError?(): Promise<void>;
  amsLoad?(amsId: number, slotId: number): Promise<void>;
  amsUnload?(): Promise<void>;
  calibrate?(items: string[]): Promise<void>;
  calibrationItems?: { id: string; label: string }[];
  /** Host web interface for local printers (Mainsail, OctoPrint, …). */
  webUiUrl?: string;
}
