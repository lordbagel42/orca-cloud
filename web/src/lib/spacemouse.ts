import * as THREE from "three";

// 3Dconnexion 6-DOF input with OrcaSlicer 2.5.0 parity (src/slic3r/GUI/Mouse3DController.cpp).
// Direct input (WebHID reports or the Gamepad API) runs Orca's own per-report camera math and
// settings. Device buttons follow 3Dconnexion's virtual key (V3DK) numbering, which the 3DxWare
// driver would otherwise interpret for the app.

const LOGITECH = 0x046d;
const TDX = 0x256f;

/** Logitech-era 3Dconnexion devices, from Orca's _3DCONNEXION_DEVICES table. */
const LOGITECH_ERA_PRODUCTS = [0xc603, 0xc605, 0xc606, 0xc621, 0xc623, 0xc625, 0xc626, 0xc627, 0xc628, 0xc629, 0xc62b, 0xc640];

/** WebHID filters: the 3Dconnexion multi-axis controller collection (usage page 1, usage 8), as Orca selects. */
export const SPACEMOUSE_HID_FILTERS = [
  { vendorId: TDX, usagePage: 0x01, usage: 0x08 },
  ...LOGITECH_ERA_PRODUCTS.map((productId) => ({ vendorId: LOGITECH, productId })),
];

/** Products that pack all six axes into report 1 (spacenavd / pyspacemouse device tables). */
const COMBINED_REPORT_PRODUCTS = new Set([0xc62e, 0xc62f, 0xc631, 0xc632, 0xc633, 0xc636, 0xc638, 0xc63a, 0xc652]);

/** 256f CadMouse and keyboard products, which are not multi-axis controllers (spacenavd's blacklist). */
const NOT_3D_MICE = [0xc62c, 0xc650, 0xc651, 0xc654, 0xc655, 0xc656, 0xc657, 0xc658, 0xc664, 0xc665, 0xc668];

export function isSpaceMouseDevice(vendorId: number, productId: number): boolean {
  if (vendorId === LOGITECH) return LOGITECH_ERA_PRODUCTS.includes(productId);
  return vendorId === TDX && !NOT_3D_MICE.includes(productId);
}

/** 3Dconnexion virtual keys (3DxWare SDK V3DK); HID button usage n is V3DK n on modern devices. */
export const V3DK = {
  MENU: 1,
  FIT: 2,
  TOP: 3,
  LEFT: 4,
  RIGHT: 5,
  FRONT: 6,
  BOTTOM: 7,
  BACK: 8,
  ROLL_CW: 9,
  ROLL_CCW: 10,
  ISO1: 11,
  ISO2: 12,
  K1: 13, // 1..10 are 13..22
  K10: 22,
  ESC: 23,
  ALT: 24,
  SHIFT: 25,
  CTRL: 26,
  ROTATE: 27,
  PANZOOM: 28,
  DOMINANT: 29,
  PLUS: 30,
  MINUS: 31,
  ENTER: 36,
  DELETE: 37,
  K11: 77,
  K12: 78,
  V1: 103,
  V2: 104,
  V3: 105,
  TAB: 175,
  SPACE: 176,
} as const;

/** SpaceExplorer (046d:c627) predates V3DK numbering: 1, 2, T, L, R, F, Esc, Alt, Shift, Ctrl, Fit, Panel, +, -, 2D. */
const SPACE_EXPLORER_KEYS = [
  V3DK.K1, V3DK.K1 + 1, V3DK.TOP, V3DK.LEFT, V3DK.RIGHT, V3DK.FRONT, V3DK.ESC, V3DK.ALT,
  V3DK.SHIFT, V3DK.CTRL, V3DK.FIT, V3DK.MENU, V3DK.PLUS, V3DK.MINUS, V3DK.ROTATE,
];

/** Map a device's 1-based HID button number to its V3DK code. */
export function buttonToV3dk(vendorId: number, productId: number, button: number): number {
  if (vendorId === LOGITECH && productId === 0xc627) return SPACE_EXPLORER_KEYS[button - 1] ?? 0;
  return button;
}

export type CameraView = "iso" | "top" | "bottom" | "front" | "back" | "left" | "right" | "fit";

export type SpaceMouseAction =
  | { type: "view"; view: CameraView }
  | { type: "roll"; degrees: number }
  | { type: "key"; key: string }
  | { type: "menu" }
  | { type: "toggle"; mode: "rotation" | "panzoom" | "dominant" }
  | { type: "speed"; factor: number }
  | { type: "savedView"; slot: number };

/** What a 3Dconnexion key does here, following 3DxWare's default meaning for each key. */
export function actionForV3dk(code: number): SpaceMouseAction | null {
  switch (code) {
    case V3DK.MENU: return { type: "menu" };
    case V3DK.FIT: return { type: "view", view: "fit" };
    case V3DK.TOP: return { type: "view", view: "top" };
    case V3DK.LEFT: return { type: "view", view: "left" };
    case V3DK.RIGHT: return { type: "view", view: "right" };
    case V3DK.FRONT: return { type: "view", view: "front" };
    case V3DK.BOTTOM: return { type: "view", view: "bottom" };
    case V3DK.BACK: return { type: "view", view: "back" };
    case V3DK.ROLL_CW: return { type: "roll", degrees: 90 };
    case V3DK.ROLL_CCW: return { type: "roll", degrees: -90 };
    case V3DK.ISO1:
    case V3DK.ISO2: return { type: "view", view: "iso" };
    case V3DK.ESC: return { type: "key", key: "Escape" };
    case V3DK.ROTATE: return { type: "toggle", mode: "rotation" };
    case V3DK.PANZOOM: return { type: "toggle", mode: "panzoom" };
    case V3DK.DOMINANT: return { type: "toggle", mode: "dominant" };
    case V3DK.PLUS: return { type: "speed", factor: 1.25 };
    case V3DK.MINUS: return { type: "speed", factor: 0.8 };
    case V3DK.ENTER: return { type: "key", key: "Enter" };
    case V3DK.DELETE: return { type: "key", key: "Delete" };
    case V3DK.TAB: return { type: "key", key: "Tab" };
    case V3DK.SPACE: return { type: "key", key: " " };
    case V3DK.V1:
    case V3DK.V2:
    case V3DK.V3: return { type: "savedView", slot: code - V3DK.V1 };
    case V3DK.K11: return { type: "key", key: "1" };
    case V3DK.K12: return { type: "key", key: "2" };
  }
  // Numbered keys press the matching number key, which are Orca's view shortcuts (0 = Iso, 1 = Top, ...).
  if (code >= V3DK.K1 && code <= V3DK.K10) return { type: "key", key: String((code - V3DK.K1 + 1) % 10) };
  return null;
}

// ---------------------------------------------------------------------------------------------
// Reports

/** Orca divides raw axis values by 350, the devices' logical range (Mouse3DController.cpp convert_input). */
const AXIS_RANGE = 350;

export interface ParsedReport {
  /** Raw device X, Y, Z: cap right, pulled toward the user, pushed down. */
  translation?: [number, number, number];
  rotation?: [number, number, number];
  /** 1-based HID button numbers held, and which report carried them. */
  buttons?: { report: number; held: number[] };
}

/**
 * Parse one input report (data excludes the report ID). Report 1 holds translation, or all six axes on
 * combined-format devices; report 2 rotation; report 3 a button bitmask where bit n is button n + 1;
 * report 0x1C up to six 16-bit numbers of held buttons (newer devices, including the Enterprise).
 */
export function parseSpaceMouseReport(reportId: number, data: DataView, combined: boolean): ParsedReport {
  const axes = (offset: number): [number, number, number] => [
    data.getInt16(offset, true),
    data.getInt16(offset + 2, true),
    data.getInt16(offset + 4, true),
  ];
  if (reportId === 1 && data.byteLength >= 6) {
    return combined && data.byteLength >= 12 ? { translation: axes(0), rotation: axes(6) } : { translation: axes(0) };
  }
  if (reportId === 2 && data.byteLength >= 6) return { rotation: axes(0) };
  if (reportId === 3) {
    const held: number[] = [];
    for (let byte = 0; byte < data.byteLength; byte++) {
      const bits = data.getUint8(byte);
      for (let bit = 0; bit < 8; bit++) if (bits & (1 << bit)) held.push(byte * 8 + bit + 1);
    }
    return { buttons: { report: 3, held } };
  }
  if (reportId === 0x1c) {
    const held: number[] = [];
    for (let offset = 0; offset + 1 < data.byteLength; offset += 2) {
      const n = data.getUint16(offset, true);
      if (n) held.push(n);
    }
    return { buttons: { report: 0x1c, held } };
  }
  return {};
}

// ---------------------------------------------------------------------------------------------
// Orca's 3Dconnexion settings (Mouse3DController::Params, shown as multiples of their defaults)

export interface SpaceMouseParams {
  translationSpeed: number; // 0.1..30
  rotationSpeed: number; // 0.1..10
  zoomSpeed: number; // 0.1..10
  translationDeadzone: number; // 0..0.2
  rotationDeadzone: number; // 0..0.2
  swapYZ: boolean;
  invertX: boolean;
  invertY: boolean;
  invertZ: boolean;
  invertYaw: boolean;
  invertPitch: boolean;
  invertRoll: boolean;
}

export const DEFAULT_SPACEMOUSE_PARAMS: SpaceMouseParams = {
  translationSpeed: 1,
  rotationSpeed: 1,
  zoomSpeed: 1,
  translationDeadzone: 0,
  rotationDeadzone: 0,
  swapYZ: false,
  invertX: false,
  invertY: false,
  invertZ: false,
  invertYaw: false,
  invertPitch: false,
  invertRoll: false,
};

export const SPACEMOUSE_PARAM_LIMITS = {
  translationSpeed: [0.1, 30],
  rotationSpeed: [0.1, 10],
  zoomSpeed: [0.1, 10],
  translationDeadzone: [0, 0.2],
  rotationDeadzone: [0, 0.2],
} as const;

const PARAMS_KEY = "orca-3dconnexion-params-v2";

function clampParams(p: Partial<SpaceMouseParams>): SpaceMouseParams {
  const out = { ...DEFAULT_SPACEMOUSE_PARAMS };
  for (const key of Object.keys(out) as (keyof SpaceMouseParams)[]) {
    const v = p[key];
    if (key in SPACEMOUSE_PARAM_LIMITS) {
      const [lo, hi] = SPACEMOUSE_PARAM_LIMITS[key as keyof typeof SPACEMOUSE_PARAM_LIMITS];
      if (typeof v === "number" && Number.isFinite(v)) (out[key] as number) = Math.min(hi, Math.max(lo, v));
    } else if (typeof v === "boolean") {
      (out[key] as boolean) = v;
    }
  }
  return out;
}

/** Orca keeps settings per device; so does this, keyed by device name. */
export function loadSpaceMouseParams(device: string): SpaceMouseParams {
  try {
    const all = JSON.parse(localStorage.getItem(PARAMS_KEY) || "{}") as Record<string, Partial<SpaceMouseParams>>;
    // A new device starts from settings changed before any device connected.
    return clampParams(all[device] ?? all.default ?? {});
  } catch {
    return { ...DEFAULT_SPACEMOUSE_PARAMS };
  }
}

export function saveSpaceMouseParams(device: string, params: SpaceMouseParams) {
  try {
    const all = JSON.parse(localStorage.getItem(PARAMS_KEY) || "{}") as Record<string, SpaceMouseParams>;
    all[device] = clampParams(params);
    localStorage.setItem(PARAMS_KEY, JSON.stringify(all));
  } catch {
    // storage unavailable
  }
}

// ---------------------------------------------------------------------------------------------
// Orca's camera math (Mouse3DController::State::apply)

export interface MotionEvent {
  kind: "translation" | "rotation";
  /** Orca's handle_packet_* convention: translation (-X, Y, Z) / 350, rotation (RX, RY, RZ) / 350, deadzoned. */
  v: [number, number, number];
}

/** Convert raw axes to an Orca queue item, dropping axes inside the deadzone as Orca's convert_input does. */
export function toMotionEvent(kind: MotionEvent["kind"], raw: [number, number, number], deadzone: number, scale = 1): MotionEvent | null {
  const dz = (value: number) => {
    const v = value / AXIS_RANGE;
    return Math.abs(v) > deadzone ? v * scale : 0;
  };
  const v: [number, number, number] =
    kind === "translation" ? [-dz(raw[0]), dz(raw[1]), dz(raw[2])] : [dz(raw[0]), dz(raw[1]), dz(raw[2])];
  return v[0] === 0 && v[1] === 0 && v[2] === 0 ? null : { kind, v };
}

const DEFAULT_TRANSLATION_SCALE = 2.5;
const DEFAULT_ZOOM_SCALE = 0.1;
const ZOOM_UNIT = 0.1;

const _offset = new THREE.Vector3();
const _right = new THREE.Vector3();
const _up = new THREE.Vector3();
const _axis = new THREE.Vector3();
const _q = new THREE.Quaternion();

export interface CameraLimits {
  /** Distance at which the scene (bed and objects) just fits: Orca's zoom-to-bounding-box. */
  fitDistance: number;
  minDistance: number;
  maxDistance: number;
}

/**
 * Apply queued 3D mouse events to a perspective camera orbiting `target`, as Orca's free camera does:
 * translation pans in the view plane scaled by min_zoom / zoom, Y zooms by Orca's update_zoom, and
 * rotation turns the view about the target in view space (Camera::rotate_local_around_target).
 * Orca's zoom scales the image; here distance scales inversely, so min_zoom / zoom = distance / (5 × fit).
 */
export function applyOrcaMotion(
  events: MotionEvent[],
  camera: THREE.PerspectiveCamera,
  target: THREE.Vector3,
  params: SpaceMouseParams,
  limits: CameraLimits
): boolean {
  if (events.length === 0) return false;
  const xm = params.invertX ? -1 : 1;
  const ym = params.invertY ? -1 : 1;
  const zm = params.invertZ ? -1 : 1;
  const yawm = params.invertYaw ? -1 : 1;
  const pitchm = params.invertPitch ? -1 : 1;
  const rollm = params.invertRoll ? -1 : 1;

  for (const ev of events) {
    const [x, y, z] = ev.v;
    _offset.copy(camera.position).sub(target);
    const dist = Math.max(1e-6, _offset.length());
    if (ev.kind === "translation") {
      const t = params.swapYZ ? [x * xm, -z * zm, y * ym] : [x * xm, y * ym, z * zm];
      const zoomFactor = dist / (5 * limits.fitDistance);
      const scale = zoomFactor * DEFAULT_TRANSLATION_SCALE * params.translationSpeed;
      _right.set(1, 0, 0).applyQuaternion(camera.quaternion);
      _up.set(0, 1, 0).applyQuaternion(camera.quaternion);
      const pan = _right.multiplyScalar(t[0] * scale).addScaledVector(_up, t[2] * scale);
      target.add(pan);
      camera.position.add(pan);
      if (t[1] !== 0) {
        const delta = Math.max(-4, Math.min(4, DEFAULT_ZOOM_SCALE * params.zoomSpeed * t[1]));
        const next = Math.max(limits.minDistance, Math.min(limits.maxDistance, dist * (1 - delta * ZOOM_UNIT)));
        camera.position.copy(target).addScaledVector(_offset.normalize(), next);
      }
    } else {
      const s = params.rotationSpeed * (Math.PI / 180);
      let r = [x * s, y * s, z * s];
      if (params.swapYZ) r = [r[0], -r[2], r[1]];
      r = [r[0] * pitchm, r[1] * yawm, r[2] * rollm];
      _axis.set(r[0], -r[2], r[1]);
      const angle = _axis.length();
      if (angle < 1e-9) continue;
      // Orca rotates the view by +angle about this view-space axis; the camera turns the opposite way.
      _q.setFromAxisAngle(_axis.divideScalar(angle), -angle);
      camera.quaternion.multiply(_q).normalize();
      camera.position.copy(target).add(_offset.set(0, 0, dist).applyQuaternion(camera.quaternion));
    }
  }
  camera.updateMatrixWorld();
  return true;
}

/** Keep only the strongest of the six axes, as 3DxWare's dominant-axis mode does. */
export function dominantAxisOnly(events: MotionEvent[]): MotionEvent[] {
  let best: { ev: number; axis: number; mag: number } | null = null;
  events.forEach((ev, i) =>
    ev.v.forEach((value, axis) => {
      if (!best || Math.abs(value) > best.mag) best = { ev: i, axis, mag: Math.abs(value) };
    })
  );
  if (!best) return [];
  const { ev, axis } = best as { ev: number; axis: number };
  const kind = events[ev].kind;
  return events
    .filter((e) => e.kind === kind)
    .map((e) => ({ kind, v: e.v.map((value, a) => (a === axis ? value : 0)) as [number, number, number] }));
}

// ---------------------------------------------------------------------------------------------
// Device input

export type SpaceMouseSource = "driver" | "webhid" | "gamepad";

export interface SpaceMouseStatus {
  connected: boolean;
  source: SpaceMouseSource | null;
  deviceName: string | null;
  webHidSupported: boolean;
}

// Minimal WebHID typings so TypeScript compiles without @types/w3c-web-hid
interface HIDReportItemLike {
  usages?: number[];
  usageMinimum?: number;
  usageMaximum?: number;
  isRange?: boolean;
}
interface HIDCollectionLike {
  usagePage?: number;
  usage?: number;
  inputReports?: { reportId: number; items?: HIDReportItemLike[] }[];
  children?: HIDCollectionLike[];
}
interface HIDDeviceLike extends EventTarget {
  opened: boolean;
  vendorId: number;
  productId: number;
  productName?: string;
  collections?: HIDCollectionLike[];
  open(): Promise<void>;
  close(): Promise<void>;
}
interface HIDInputReportEventLike extends Event {
  reportId: number;
  data: DataView;
}
interface NavigatorHIDLike extends EventTarget {
  getDevices(): Promise<HIDDeviceLike[]>;
  requestDevice(options: { filters: typeof SPACEMOUSE_HID_FILTERS }): Promise<HIDDeviceLike[]>;
}

function getNavigatorHid(): NavigatorHIDLike | null {
  if (typeof navigator === "undefined") return null;
  return (navigator as unknown as { hid?: NavigatorHIDLike }).hid ?? null;
}

function hidMatches(dev: HIDDeviceLike): boolean {
  if (!isSpaceMouseDevice(dev.vendorId, dev.productId)) return false;
  // Receivers expose several collections; Orca picks the multi-axis controller one.
  return dev.vendorId === LOGITECH || !dev.collections?.length || dev.collections.some((c) => c.usagePage === 1 && c.usage === 8);
}

/** Decide from the report descriptor whether report 1 carries rotation (Rx = usage 0x33). */
function isCombinedFormat(dev: HIDDeviceLike): boolean {
  const usages: number[] = [];
  const walk = (cols: HIDCollectionLike[] | undefined) =>
    cols?.forEach((c) => {
      c.inputReports?.filter((r) => r.reportId === 1).forEach((r) =>
        r.items?.forEach((item) => {
          if (item.isRange && item.usageMinimum !== undefined && item.usageMaximum !== undefined) {
            for (let u = item.usageMinimum; u <= item.usageMaximum; u++) usages.push(u);
          } else item.usages?.forEach((u) => usages.push(u));
        })
      );
      walk(c.children);
    });
  walk(dev.collections);
  if (usages.length === 0) return COMBINED_REPORT_PRODUCTS.has(dev.productId);
  return usages.some((u) => (u & 0xffff) === 0x33);
}

/** Parse "Vendor: 256f Product: c635" (Chrome) or "256f-c635-..." (Firefox) from a gamepad id. */
export function parseGamepadIds(id: string): { vendorId: number; productId: number } | null {
  const chrome = /vendor:\s*([0-9a-f]{1,4})\b.*?product:\s*([0-9a-f]{1,4})\b/i.exec(id);
  const firefox = /^([0-9a-f]{1,4})-([0-9a-f]{1,4})-/i.exec(id);
  const m = chrome ?? firefox;
  return m ? { vendorId: parseInt(m[1], 16), productId: parseInt(m[2], 16) } : null;
}

/** The split-report devices send translation and rotation alternately at 125 reports/s, so 62.5 of each. */
const REPORTS_PER_SECOND = 62.5;
const ORCA_QUEUE_MAX = 15;

export interface ButtonEvent {
  code: number;
  pressed: boolean;
  /** How long it was held, on release. */
  heldMs: number;
}

/**
 * Finds and reads a 3Dconnexion device without any prompt when the browser allows it: a device already
 * granted to WebHID reconnects on load and on plug-in, and otherwise the Gamepad API reports the device
 * once its cap moves. Events queue like Orca's input queue and are drained once per frame.
 */
export class SpaceMouseInput {
  private device: HIDDeviceLike | null = null;
  private attaching: HIDDeviceLike | null = null;
  private combined = false;
  private gamepadIndex: number | null = null;
  private gamepadName: string | null = null;
  private gamepadIds: { vendorId: number; productId: number } | null = null;
  private gamepadButtons: boolean[] = [];
  private queue: MotionEvent[] = [];
  private heldByReport = new Map<number, Set<number>>();
  private held = new Map<number, number>(); // V3DK code -> press time
  private statusListeners = new Set<(status: SpaceMouseStatus) => void>();
  private buttonListeners = new Set<(ev: ButtonEvent) => void>();
  private disposed = false;
  private lastStatusKey = "";
  params: SpaceMouseParams = { ...DEFAULT_SPACEMOUSE_PARAMS };

  constructor() {
    const hid = getNavigatorHid();
    if (hid) {
      hid.addEventListener("connect", this.onHidConnect);
      hid.addEventListener("disconnect", this.onHidDisconnect);
      void hid
        .getDevices()
        .then((devices) => {
          const match = devices.find(hidMatches);
          if (match && !this.disposed) void this.attach(match);
        })
        .catch(() => {});
    }
    if (typeof window !== "undefined") window.addEventListener("gamepaddisconnected", this.onGamepadDisconnect);
  }

  private onHidConnect = (ev: Event) => {
    const dev = (ev as unknown as { device?: HIDDeviceLike }).device;
    if (dev && !this.device && hidMatches(dev)) void this.attach(dev);
  };

  private onHidDisconnect = (ev: Event) => {
    const dev = (ev as unknown as { device?: HIDDeviceLike }).device;
    if (dev && dev === this.device) this.detach();
  };

  private onGamepadDisconnect = (ev: Event) => {
    const pad = (ev as GamepadEvent).gamepad;
    if (pad && pad.index === this.gamepadIndex) {
      this.gamepadIndex = null;
      this.gamepadName = null;
      this.gamepadIds = null;
      this.releaseAll();
      this.emitStatus();
    }
  };

  private onInputReport = (ev: Event) => {
    const e = ev as HIDInputReportEventLike;
    if (!this.device) return;
    const parsed = parseSpaceMouseReport(e.reportId, e.data, this.combined);
    if (this.isActive()) {
      if (parsed.translation) this.push(toMotionEvent("translation", parsed.translation, this.params.translationDeadzone));
      if (parsed.rotation) this.push(toMotionEvent("rotation", parsed.rotation, this.params.rotationDeadzone));
    }
    if (parsed.buttons) {
      this.heldByReport.set(parsed.buttons.report, new Set(parsed.buttons.held));
      // Some devices send both report 3 and report 0x1C; a button is held if either says so.
      const union = new Set<number>();
      this.heldByReport.forEach((set) => set.forEach((b) => union.add(buttonToV3dk(this.device!.vendorId, this.device!.productId, b))));
      this.updateHeld(union);
    }
  };

  /** Orca only reacts while its window is active. */
  private isActive(): boolean {
    return typeof document === "undefined" || (document.visibilityState === "visible" && document.hasFocus());
  }

  private push(ev: MotionEvent | null) {
    if (!ev) return;
    while (this.queue.length >= ORCA_QUEUE_MAX) this.queue.shift();
    this.queue.push(ev);
  }

  /** Track held buttons always, but act on them only while the page is active, like motion. */
  private updateHeld(now: Set<number>) {
    const t = performance.now();
    const emit = this.isActive();
    now.forEach((code) => {
      if (code && !this.held.has(code)) {
        this.held.set(code, emit ? t : -1);
        if (emit) this.buttonListeners.forEach((fn) => fn({ code, pressed: true, heldMs: 0 }));
      }
    });
    [...this.held.keys()].forEach((code) => {
      if (!now.has(code)) {
        const since = this.held.get(code) ?? -1;
        this.held.delete(code);
        if (emit && since >= 0) this.buttonListeners.forEach((fn) => fn({ code, pressed: false, heldMs: t - since }));
      }
    });
  }

  private releaseAll() {
    this.heldByReport.clear();
    this.updateHeld(new Set());
  }

  private async attach(dev: HIDDeviceLike) {
    // getDevices() on load and the connect event can both offer the same device.
    if (this.device === dev || this.attaching === dev) return;
    this.attaching = dev;
    this.detach();
    try {
      if (!dev.opened) await dev.open();
      if (this.disposed) return;
      this.device = dev;
      this.combined = isCombinedFormat(dev);
      this.queue = [];
      dev.addEventListener("inputreport", this.onInputReport);
    } catch {
      this.device = null;
    } finally {
      this.attaching = null;
    }
    if (!this.disposed) this.emitStatus();
  }

  private detach() {
    if (!this.device) return;
    this.device.removeEventListener("inputreport", this.onInputReport);
    this.device = null;
    this.queue = [];
    this.releaseAll();
    this.emitStatus();
  }

  /** Ask the browser for WebHID access (needs a click). Afterwards the device reconnects by itself. */
  async pair(): Promise<boolean> {
    const hid = getNavigatorHid();
    if (!hid) throw new Error("This browser has no WebHID. Use Chrome or Edge, or the 3Dconnexion driver.");
    const picked = await hid.requestDevice({ filters: SPACEMOUSE_HID_FILTERS });
    const match = picked.find(hidMatches);
    if (match) await this.attach(match);
    if (match && !this.device) {
      throw new Error("The browser could not open the device. Another program (such as the 3Dconnexion driver on macOS) may hold it.");
    }
    return Boolean(this.device);
  }

  async unpair(): Promise<void> {
    const dev = this.device;
    this.detach();
    if (dev?.opened) await dev.close().catch(() => {});
    const forget = (dev as unknown as { forget?: () => Promise<void> } | null)?.forget;
    if (forget) await forget.call(dev).catch(() => {});
  }

  /** Poll the Gamepad API (when WebHID has no device) and return the queued motion since the last frame. */
  drain(dtSeconds: number): MotionEvent[] {
    if (!this.device) this.pollGamepad(dtSeconds);
    const out = this.queue;
    this.queue = [];
    return out;
  }

  private pollGamepad(dtSeconds: number) {
    if (typeof navigator === "undefined" || typeof navigator.getGamepads !== "function") return;
    let pad: Gamepad | null = null;
    for (const p of navigator.getGamepads()) {
      if (!p || !p.connected || p.axes.length < 6) continue;
      const ids = parseGamepadIds(p.id);
      if ((ids && isSpaceMouseDevice(ids.vendorId, ids.productId)) || /3dconnexion|spacemouse|spacenavigator|spacepilot|spaceexplorer/i.test(p.id)) {
        pad = p;
        break;
      }
    }
    if (!pad) {
      if (this.gamepadIndex !== null) {
        this.gamepadIndex = null;
        this.gamepadName = null;
        this.gamepadIds = null;
        this.releaseAll();
        this.emitStatus();
      }
      return;
    }
    if (this.gamepadIndex !== pad.index) {
      this.gamepadIndex = pad.index;
      this.gamepadName = pad.id.replace(/\s*\(.*\)\s*$/, "").replace(/^[0-9a-f]{1,4}-[0-9a-f]{1,4}-/i, "") || "3Dconnexion device";
      this.gamepadIds = parseGamepadIds(pad.id);
      this.gamepadButtons = [];
      this.emitStatus();
    }
    if (this.isActive()) {
      // The Gamepad API gives the cap's position each frame; replay it at the device's report rate.
      const reports = Math.min(ORCA_QUEUE_MAX, Math.max(0, dtSeconds) * REPORTS_PER_SECOND);
      const raw = pad.axes.slice(0, 6).map((a) => Math.max(-1, Math.min(1, a)) * AXIS_RANGE);
      this.push(toMotionEvent("translation", [raw[0], raw[1], raw[2]], this.params.translationDeadzone, reports));
      this.push(toMotionEvent("rotation", [raw[3], raw[4], raw[5]], this.params.rotationDeadzone, reports));
    }
    const held = new Set<number>();
    pad.buttons.forEach((b, i) => {
      if (b.pressed) held.add(this.gamepadIds ? buttonToV3dk(this.gamepadIds.vendorId, this.gamepadIds.productId, i + 1) : i + 1);
    });
    this.updateHeld(held);
  }

  getStatus(): SpaceMouseStatus {
    const webHidSupported = Boolean(getNavigatorHid());
    if (this.device) return { connected: true, source: "webhid", deviceName: this.device.productName || "3Dconnexion device", webHidSupported };
    if (this.gamepadName) return { connected: true, source: "gamepad", deviceName: this.gamepadName, webHidSupported };
    return { connected: false, source: null, deviceName: null, webHidSupported };
  }

  onStatusChange(fn: (status: SpaceMouseStatus) => void): () => void {
    this.statusListeners.add(fn);
    return () => this.statusListeners.delete(fn);
  }

  onButton(fn: (ev: ButtonEvent) => void): () => void {
    this.buttonListeners.add(fn);
    return () => this.buttonListeners.delete(fn);
  }

  private emitStatus() {
    const st = this.getStatus();
    const key = `${st.source}|${st.deviceName}`;
    if (key === this.lastStatusKey) return;
    this.lastStatusKey = key;
    this.statusListeners.forEach((fn) => fn(st));
  }

  dispose() {
    this.disposed = true;
    const hid = getNavigatorHid();
    hid?.removeEventListener("connect", this.onHidConnect);
    hid?.removeEventListener("disconnect", this.onHidDisconnect);
    if (typeof window !== "undefined") window.removeEventListener("gamepaddisconnected", this.onGamepadDisconnect);
    this.detach();
    this.statusListeners.clear();
    this.buttonListeners.clear();
  }
}
