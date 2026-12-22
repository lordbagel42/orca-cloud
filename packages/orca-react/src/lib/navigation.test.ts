// @vitest-environment jsdom
import * as THREE from "three";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
import { describe, expect, it } from "vitest";
import { NAVIGATION_PRESETS, orbitMouseButtons } from "./navigation";

/** What OrbitControls itself does with a press: 0 rotate, 1 dolly, 2 pan, -1 nothing. */
function pressed(id: string, button: number, keys: { shiftKey?: boolean; ctrlKey?: boolean; metaKey?: boolean } = {}): string {
  const el = document.createElement("div");
  el.setPointerCapture = () => {};
  const controls = new OrbitControls(new THREE.PerspectiveCamera(), el);
  const press = { button, shiftKey: false, ctrlKey: false, metaKey: false, ...keys };
  controls.mouseButtons = orbitMouseButtons(NAVIGATION_PRESETS.find((p) => p.id === id)!, press);
  const event = new MouseEvent("pointerdown", press);
  el.dispatchEvent(event);
  const { state } = controls as unknown as { state: number };
  controls.dispose();
  return { "-1": "none", 0: "orbit", 1: "zoom", 2: "pan" }[state] ?? String(state);
}

describe("navigation presets", () => {
  it.each([
    // [preset, left, middle, right, shift+middle, ctrl+middle, ctrl+shift+middle, shift+right, ctrl+right]
    ["orca", "orbit", "pan", "pan", "pan", "pan", "pan", "pan", "pan"],
    ["onshape", "none", "pan", "orbit", "pan", "pan", "pan", "orbit", "pan"],
    ["fusion", "none", "pan", "none", "orbit", "pan", "zoom", "none", "none"],
    ["tinkercad", "none", "pan", "orbit", "pan", "pan", "zoom", "pan", "orbit"],
    ["solidworks", "none", "orbit", "none", "zoom", "pan", "orbit", "none", "none"],
    ["shapr3d", "none", "pan", "orbit", "pan", "pan", "pan", "pan", "orbit"],
  ])("%s", (id, ...expected) => {
    const shiftKey = true, ctrlKey = true;
    expect([
      pressed(id, 0), pressed(id, 1), pressed(id, 2),
      pressed(id, 1, { shiftKey }), pressed(id, 1, { ctrlKey }), pressed(id, 1, { ctrlKey, shiftKey }),
      pressed(id, 2, { shiftKey }), pressed(id, 2, { ctrlKey }),
    ]).toEqual(expected);
  });
});
