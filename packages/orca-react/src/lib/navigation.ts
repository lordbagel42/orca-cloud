import * as THREE from "three";

export type NavigationPresetId = "orca" | "onshape" | "fusion" | "tinkercad" | "solidworks" | "shapr3d";

type DragAction = "orbit" | "pan" | "zoom";

interface DragBinding {
  /** `PointerEvent.button`: 0 left, 1 middle, 2 right. */
  button: 0 | 1 | 2;
  shift?: boolean;
  /** Ctrl, or Command on a Mac. */
  ctrl?: boolean;
  action: DragAction;
}

export interface NavigationPreset {
  id: NavigationPresetId;
  label: string;
  hint: string;
  drags: DragBinding[];
}

/** Each program's own default mouse controls. The wheel zooms in all of them. */
export const NAVIGATION_PRESETS: NavigationPreset[] = [
  {
    id: "orca",
    label: "OrcaSlicer",
    hint: "left-drag to orbit, middle- or right-drag to pan",
    drags: [
      { button: 0, action: "orbit" },
      { button: 0, shift: true, action: "pan" },
      { button: 0, ctrl: true, action: "pan" },
      { button: 1, action: "pan" },
      { button: 2, action: "pan" },
    ],
  },
  {
    id: "onshape",
    label: "Onshape",
    hint: "right-drag to orbit, middle-drag or Ctrl + right-drag to pan",
    drags: [
      { button: 2, action: "orbit" },
      { button: 2, ctrl: true, action: "pan" },
      { button: 1, action: "pan" },
    ],
  },
  {
    id: "fusion",
    label: "Fusion 360",
    hint: "Shift + middle-drag to orbit, middle-drag to pan",
    drags: [
      { button: 1, shift: true, action: "orbit" },
      { button: 1, action: "pan" },
      { button: 1, ctrl: true, shift: true, action: "zoom" },
    ],
  },
  {
    id: "tinkercad",
    label: "Tinkercad",
    hint: "right-drag to orbit, middle-drag or Shift + right-drag to pan",
    drags: [
      { button: 2, action: "orbit" },
      { button: 2, shift: true, action: "pan" },
      { button: 1, action: "pan" },
      { button: 1, ctrl: true, shift: true, action: "zoom" },
    ],
  },
  {
    id: "solidworks",
    label: "SOLIDWORKS",
    hint: "middle-drag to orbit, Ctrl + middle-drag to pan",
    drags: [
      { button: 1, action: "orbit" },
      { button: 1, ctrl: true, action: "pan" },
      { button: 1, shift: true, action: "zoom" },
    ],
  },
  {
    id: "shapr3d",
    label: "Shapr3D",
    hint: "right-drag to orbit, middle-drag or Shift + right-drag to pan",
    drags: [
      { button: 2, action: "orbit" },
      { button: 2, shift: true, action: "pan" },
      { button: 1, action: "pan" },
    ],
  },
];

/** What a drag that starts with this press does to the view, or null for nothing. */
export function dragActionFor(
  preset: NavigationPreset,
  e: Pick<PointerEvent, "button" | "shiftKey" | "ctrlKey" | "metaKey">
): DragAction | null {
  const ctrl = e.ctrlKey || e.metaKey;
  const forButton = preset.drags.filter((d) => d.button === e.button);
  const match =
    forButton.find((d) => Boolean(d.shift) === e.shiftKey && Boolean(d.ctrl) === ctrl) ??
    forButton.find((d) => !d.shift && !d.ctrl);
  return match?.action ?? null;
}

/** The OrbitControls `mouseButtons` that make this press do what the preset says. */
export function orbitMouseButtons(
  preset: NavigationPreset,
  e: Pick<PointerEvent, "button" | "shiftKey" | "ctrlKey" | "metaKey">
): { LEFT: THREE.MOUSE | null; MIDDLE: THREE.MOUSE | null; RIGHT: THREE.MOUSE | null } {
  const action = dragActionFor(preset, e);
  // OrbitControls swaps orbit and pan itself while a modifier is down, so ask for the other one then.
  const swapped = e.shiftKey || e.ctrlKey || e.metaKey;
  const button =
    action === null
      ? null
      : action === "zoom"
      ? THREE.MOUSE.DOLLY
      : (action === "orbit") !== swapped
      ? THREE.MOUSE.ROTATE
      : THREE.MOUSE.PAN;
  return { LEFT: button, MIDDLE: button, RIGHT: button };
}

const NAVIGATION_KEY = "orca-viewport-navigation-v1";

export function loadNavigationPreset(): NavigationPreset {
  let saved: string | null = null;
  try {
    saved = localStorage.getItem(NAVIGATION_KEY);
  } catch {
    // Storage is blocked; use the default.
  }
  return NAVIGATION_PRESETS.find((p) => p.id === saved) ?? NAVIGATION_PRESETS[0];
}

export function saveNavigationPreset(preset: NavigationPreset) {
  try {
    localStorage.setItem(NAVIGATION_KEY, preset.id);
  } catch {
    // Storage is blocked; the choice lasts until the page closes.
  }
}
