import * as THREE from "three";
import { describe, expect, it } from "vitest";
import type { SceneObject } from "../types";
import { arrangeObjectsOnBed } from "./arrange";
import { getObjectWorldBounds, normalizeGeometry } from "./geometry";

function box(id: string, size: [number, number, number], patch: Partial<SceneObject> = {}): SceneObject {
  const geometry = normalizeGeometry(new Float32Array(new THREE.BoxGeometry(...size).toNonIndexed().getAttribute("position").array));
  return {
    id, name: id, geometry, position: [90, 90, 0], rotation: [0, 0, 0], scale: [1, 1, 1],
    visible: true, filamentIndex: 0, overrides: {}, subParts: [], ...patch,
  };
}

/** Checks the objects are on the bed, on the plate's surface and at least `gap` apart. */
function expectLaidOut(objects: SceneObject[], [w, d]: [number, number], gap = 6) {
  const bounds = objects.map(getObjectWorldBounds);
  for (const b of bounds) {
    expect(b.min[0]).toBeGreaterThan(-0.1);
    expect(b.min[1]).toBeGreaterThan(-0.1);
    expect(b.max[0]).toBeLessThan(w + 0.1);
    expect(b.max[1]).toBeLessThan(d + 0.1);
    expect(b.min[2]).toBeCloseTo(0, 1);
  }
  bounds.forEach((a, i) => bounds.slice(i + 1).forEach((b) => {
    const apart = Math.max(a.min[0] - b.max[0], b.min[0] - a.max[0], a.min[1] - b.max[1], b.min[1] - a.max[1]);
    expect(apart).toBeGreaterThan(gap - 0.1);
  }));
}

describe("arrangeObjectsOnBed", () => {
  it("turns parts when that is the only way they all fit", () => {
    // Side by side the four take 178 mm of the 180 mm bed, but only when they lie the same way.
    const bars = [box("a", [150, 40, 10]), box("b", [40, 150, 10]), box("c", [150, 40, 10]), box("d", [40, 150, 10])];
    const result = arrangeObjectsOnBed(bars, [180, 180, 180]);
    expect(result.unplaced).toBe(0);
    expect(result.turned).toBe(2);
    expectLaidOut(result.objects, [180, 180]);
  });

  it("squares up a skewed part, and turns a tilted one about the plate's Z only", () => {
    const skewed = box("skewed", [120, 30, 10], { rotation: [0, 0, 33] });
    const tilted = box("tilted", [100, 20, 10], { rotation: [90, 0, 40] });
    const { objects } = arrangeObjectsOnBed([skewed, tilted], [180, 180, 180]);
    expectLaidOut(objects, [180, 180]);
    const sizes = objects.map((o) => getObjectWorldBounds(o).size);
    expect([...sizes[0]].sort((a, b) => a - b)).toEqual([10, 30, 120].map((n) => expect.closeTo(n, 0)));
    expect(sizes[0][2]).toBeCloseTo(10, 1);
    expect(sizes[1][2]).toBeCloseTo(getObjectWorldBounds(tilted).size[2], 1);
  });

  it("leaves a plate alone that is already arranged", () => {
    const mix = [box("a", [70, 30, 5]), box("b", [25, 90, 5]), box("c", [40, 40, 5]), box("d", [15, 60, 5]), box("e", [33, 21, 5])];
    const first = arrangeObjectsOnBed(mix, [180, 180, 180]);
    expect(first.changed).toBe(true);
    expectLaidOut(first.objects, [180, 180]);
    const second = arrangeObjectsOnBed(first.objects, [180, 180, 180]);
    expect(second.changed).toBe(false);
    expect(second.objects).toBe(first.objects);
  });

  it("puts what does not fit beside the plate and counts it", () => {
    const slabs = [box("a", [170, 100, 5]), box("b", [170, 100, 5]), box("c", [50, 50, 5])];
    const result = arrangeObjectsOnBed(slabs, [180, 180, 180]);
    expect(result.unplaced).toBe(1);
    const outside = result.objects.filter((o) => getObjectWorldBounds(o).min[0] > 180);
    expect(outside).toHaveLength(1);
    expectLaidOut(result.objects.filter((o) => !outside.includes(o)), [180, 180]);
  });

  it("keeps clear of the printer's excluded corner", () => {
    const slab = box("a", [235, 200, 5]);
    const { objects, unplaced } = arrangeObjectsOnBed([slab], [256, 256, 250], { excludeArea: [[0, 0], [18, 0], [18, 28], [0, 28]] });
    expect(unplaced).toBe(0);
    expectLaidOut(objects, [256, 256]);
    const { min } = getObjectWorldBounds(objects[0]);
    expect(min[0] >= 18 || min[1] >= 28).toBe(true);
  });
});
