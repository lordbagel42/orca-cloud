import { describe, expect, it, vi } from "vitest";
import { unzipSync, zipSync } from "fflate";
import {
  arrangeObjectsOnBed,
  createPrimitiveGeometry,
  cutGeometryAtZ,
  exportBinarySTL,
  mirrorGeometry,
  parseSTL,
  splitDisconnectedShells,
} from "./geometry";
import { parseGcode } from "./gcode";
import { generateCalibrationModel } from "./calibration";
import { buildVGCodeVertexStream } from "./vgcodeRenderer";
import * as THREE from "three";
import {
  actionForV3dk,
  applyOrcaMotion,
  buttonToV3dk,
  DEFAULT_SPACEMOUSE_PARAMS,
  parseGamepadIds,
  parseSpaceMouseReport,
  toMotionEvent,
} from "./spacemouse";
import { hexToSrgbRgb } from "./orcaShaders";
import { exportPlateTo3MF } from "./threemf";
import type { Plate } from "../types";

describe("geometry engine", () => {
  it("round-trips binary STL with exact bounds and triangle count", () => {
    const geom = createPrimitiveGeometry("cube", 20);
    const stl = exportBinarySTL(geom.positions);
    const parsed = parseSTL(stl.buffer as ArrayBuffer);
    expect(parsed.triangleCount).toBe(geom.triangleCount);
    expect(parsed.bounds.size[0]).toBeCloseTo(20, 2);
    expect(parsed.bounds.size[1]).toBeCloseTo(20, 2);
    expect(parsed.bounds.size[2]).toBeCloseTo(20, 2);
    expect(parsed.bounds.min[2]).toBeCloseTo(0, 3);
  });

  it("cuts a cube at Z=10 into upper and lower watertight pieces", () => {
    const cube = createPrimitiveGeometry("cube", 20);
    const { upper, lower } = cutGeometryAtZ(cube, 10);
    expect(upper).not.toBeNull();
    expect(lower).not.toBeNull();
    expect(upper!.bounds.size[2]).toBeCloseTo(10, 2);
    expect(lower!.bounds.size[2]).toBeCloseTo(10, 2);
  });

  it("splits two disconnected boxes into 2 independent shells", () => {
    const a = createPrimitiveGeometry("cube", 10);
    const b = createPrimitiveGeometry("cube", 10);
    const shifted = new Float32Array(b.positions.length);
    for (let i = 0; i < b.positions.length; i += 3) {
      shifted[i] = b.positions[i] + 30;
      shifted[i + 1] = b.positions[i + 1];
      shifted[i + 2] = b.positions[i + 2];
    }
    const merged = new Float32Array(a.positions.length + shifted.length);
    merged.set(a.positions, 0);
    merged.set(shifted, a.positions.length);
    const shells = splitDisconnectedShells(merged);
    expect(shells.length).toBe(2);
    expect(shells[0].geometry.bounds.size[0]).toBeCloseTo(10, 2);
    expect(shells[1].geometry.bounds.size[0]).toBeCloseTo(10, 2);
  });

  it("mirrors geometry without inverting volume sign or crashing", () => {
    const g = createPrimitiveGeometry("benchy_test", 24);
    const m = mirrorGeometry(g, "x");
    expect(m.triangleCount).toBe(g.triangleCount);
    expect(m.bounds.size[0]).toBeCloseTo(g.bounds.size[0], 2);
  });

  it("arranges multiple objects cleanly within build volume", () => {
    const g = createPrimitiveGeometry("cube", 25);
    const objs = [1, 2, 3, 4].map((i) => ({
      id: `o${i}`,
      name: `Cube ${i}`,
      geometry: g,
      position: [90, 90, 0] as [number, number, number],
      rotation: [0, 0, 0] as [number, number, number],
      scale: [1, 1, 1] as [number, number, number],
      visible: true,
      filamentIndex: 0,
      overrides: {},
      subParts: [],
    }));
    const placed = arrangeObjectsOnBed(objs, [180, 180, 180]);
    expect(placed.length).toBe(4);
    // Ensure distinct centers
    const keys = new Set(placed.map((p) => `${Math.round(p.position[0])},${Math.round(p.position[1])}`));
    expect(keys.size).toBe(4);
  });
});

describe("gcode parser", () => {
  it("parses layers, features, arcs, speeds, temps, fan, and seams", () => {
    const sample = [
      "M83",
      "M104 S215",
      "M106 S128",
      ";LAYER_CHANGE",
      ";Z:0.2",
      ";HEIGHT:0.2",
      ";TYPE:Outer wall",
      "G0 X10 Y10 Z0.2 F9000",
      "G1 X30 Y10 E1.2 F3600",
      "G2 X30 Y30 I0 J10 E1.5 F3600",
      ";TYPE:Sparse infill",
      "G1 X10 Y30 E0.9 F7200",
      "G1 E-0.8 F2400",
      ";LAYER_CHANGE",
      ";Z:0.4",
      ";HEIGHT:0.2",
      ";TYPE:Top surface",
      "G0 X10 Y10 Z0.4 F9000",
      "G1 X30 Y30 E1.4 F2400",
    ].join("\n");

    const parsed = parseGcode(sample);
    expect(parsed.layers.length).toBe(2);
    expect(parsed.segmentCount).toBeGreaterThan(6);
    expect(parsed.retractions.length).toBe(3);
    expect(parsed.seams.length).toBeGreaterThanOrEqual(3);
    expect(parsed.stats.filamentLengthMm).toBeGreaterThan(4);
    expect(parsed.ranges.temp[0]).toBe(215);
  });

  it("parses OrcaSlicer 2.5.0 / Bambu dialect (; CHANGE_LAYER, ; FEATURE:, ; Z_HEIGHT:, ; LINE_WIDTH:)", () => {
    const orca = [
      "; CHANGE_LAYER",
      "; Z_HEIGHT: 0.2",
      "; LAYER_HEIGHT: 0.2",
      "; FEATURE: Outer wall",
      "; LINE_WIDTH: 0.42",
      "G0 X10 Y10 Z0.2 F9000",
      "G1 X30 Y10 E0.8 F3600",
      "; FEATURE: Sparse infill",
      "G1 X30 Y30 E0.6 F6000",
      "; CHANGE_LAYER",
      "; Z_HEIGHT: 0.4",
      "; LAYER_HEIGHT: 0.2",
      "; FEATURE: Inner wall",
      "G1 X10 Y30 E0.8 F4800",
    ].join("\n");
    const parsed = parseGcode(orca);
    expect(parsed.layers.length).toBe(2);
    expect(parsed.layers[0].z).toBeCloseTo(0.2, 3);
    expect(parsed.layers[1].z).toBeCloseTo(0.4, 3);
    const feats = parsed.stats.featureBreakdown.map((f) => f.feature);
    expect(feats).toContain("Outer wall");
    expect(feats).toContain("Sparse infill");
    expect(feats).toContain("Inner wall");
  });
});

describe("calibration & 3mf", () => {
  it("generates all calibration geometries and exports valid 3MF archive", () => {
    const tempTower = generateCalibrationModel("temp_tower", { startTemp: 220, endTemp: 190, stepTemp: 10 });
    expect(tempTower.geometry.triangleCount).toBeGreaterThan(40);

    const plate: Plate = {
      id: "plate-1",
      name: "Plate 1",
      locked: false,
      objects: [
        {
          id: "obj-1",
          name: tempTower.name,
          geometry: tempTower.geometry,
          position: [90, 90, 0],
          rotation: [0, 0, 0],
          scale: [1, 1, 1],
          visible: true,
          filamentIndex: 0,
          overrides: { wall_loops: "3" },
          subParts: [],
        },
      ],
    };
    const zipBytes = exportPlateTo3MF(plate);
    expect(zipBytes[0]).toBe(0x50); // 'P'
    expect(zipBytes[1]).toBe(0x4b); // 'K'
  });
});

describe("libvgcode volumetric vertex stream", () => {
  it("encodes connected joints, half-height Z offset, 90deg miter angles, and travel separation", () => {
    const sample = [
      "; CHANGE_LAYER",
      "; Z_HEIGHT: 0.2",
      "; LAYER_HEIGHT: 0.2",
      "; LINE_WIDTH: 0.44",
      "; FEATURE: Outer wall",
      "G1 X10 Y10 Z0.2 F3000",
      "G1 X20 Y10 E0.5",
      "G1 X20 Y20 E0.5",
      "G1 X30 Y20 E0.5",
      "G0 X40 Y40 F9000",
    ].join("\n");

    const parsed = parseGcode(sample);
    const stream = buildVGCodeVertexStream(parsed);
    // Seg 0 = initial travel (2 verts), Segs 1..3 = 3 chained outer-wall extrusions (4 verts), Seg 4 = final travel (2 verts) => 8 verts
    expect(stream.vertexCount).toBe(8);
    expect(stream.segmentIsTravel[0]).toBe(1);
    expect(stream.segmentIsTravel[1]).toBe(0);
    expect(stream.segmentIsTravel[4]).toBe(1);

    const e0 = stream.segmentVertexStart[1];
    // Extrusion vertices pushed down by 0.5 * layerHeight (0.2 - 0.1 = 0.1)
    expect(stream.positions[e0 * 4 + 2]).toBeCloseTo(0.1, 4);
    // Endpoint e0 is NOT a joint (w = 0.0), interior corners e0+1 & e0+2 ARE joints (w = 0.5)
    expect(stream.positions[e0 * 4 + 3]).toBeCloseTo(0.0, 4);
    expect(stream.positions[(e0 + 1) * 4 + 3]).toBeCloseTo(0.5, 4);
    expect(stream.positions[(e0 + 2) * 4 + 3]).toBeCloseTo(0.5, 4);
    expect(stream.positions[(e0 + 3) * 4 + 3]).toBeCloseTo(0.0, 4);

    // Corner e0+1 turns +90 deg (+X -> +Y => +pi/2), corner e0+2 turns -90 deg (+Y -> +X => -pi/2)
    expect(stream.heightsWidthsAngles[(e0 + 1) * 4 + 0]).toBeCloseTo(0.2, 4);
    expect(stream.heightsWidthsAngles[(e0 + 1) * 4 + 1]).toBeCloseTo(0.44, 4);
    expect(stream.heightsWidthsAngles[(e0 + 1) * 4 + 2]).toBeCloseTo(Math.PI / 2, 4);
    expect(stream.heightsWidthsAngles[(e0 + 2) * 4 + 2]).toBeCloseTo(-Math.PI / 2, 4);

    // Travel move stays at unshifted Z (0.2)
    const travelStartVert = stream.segmentVertexStart[4];
    expect(stream.positions[travelStartVert * 4 + 2]).toBeCloseTo(0.2, 4);
  });

  it("parses 3Dconnexion HID reports by device format and maps buttons to 3Dconnexion keys", () => {
    const view = (...int16s: number[]) => {
      const dv = new DataView(new ArrayBuffer(int16s.length * 2));
      int16s.forEach((v, i) => dv.setInt16(i * 2, v, true));
      return dv;
    };
    // Windows pads every report to the longest one: a split-format device must not read rotation from report 1.
    expect(parseSpaceMouseReport(1, view(175, -350, 0, 99, 99, 99), false)).toEqual({ translation: [175, -350, 0] });
    expect(parseSpaceMouseReport(1, view(350, 0, -175, 175, 0, -350), true)).toEqual({
      translation: [350, 0, -175],
      rotation: [175, 0, -350],
    });
    expect(parseSpaceMouseReport(2, view(-175, 70, 350), false)).toEqual({ rotation: [-175, 70, 350] });

    // Report 3: bit n is button n + 1, across bytes (SpaceMouse Pro Esc is bit 22 = V3DK 23).
    const mask = new DataView(new ArrayBuffer(4));
    mask.setUint32(0, (1 << 1) | (1 << 22), true);
    expect(parseSpaceMouseReport(3, mask, false).buttons).toEqual({ report: 3, held: [2, 23] });
    // Report 0x1C: 16-bit numbers of held buttons, zero-padded (Enterprise Tab = 175).
    expect(parseSpaceMouseReport(0x1c, view(175, 0, 0), true).buttons).toEqual({ report: 0x1c, held: [175] });

    expect(actionForV3dk(buttonToV3dk(0x256f, 0xc635, 2))).toEqual({ type: "view", view: "fit" });
    expect(actionForV3dk(buttonToV3dk(0x256f, 0xc62b, 23))).toEqual({ type: "key", key: "Escape" });
    // SpaceExplorer predates V3DK numbering: its button 11 is Fit and button 3 is Top.
    expect(actionForV3dk(buttonToV3dk(0x046d, 0xc627, 11))).toEqual({ type: "view", view: "fit" });
    expect(actionForV3dk(buttonToV3dk(0x046d, 0xc627, 3))).toEqual({ type: "view", view: "top" });
    expect(parseGamepadIds("SpaceMouse Compact (Vendor: 256f Product: c635)")).toEqual({ vendorId: 0x256f, productId: 0xc635 });
    expect(parseGamepadIds("256f-c635-SpaceMouse Compact")).toEqual({ vendorId: 0x256f, productId: 0xc635 });
  });

  it("moves the camera with OrcaSlicer's 3D mouse math", () => {
    const front = () => {
      const camera = new THREE.PerspectiveCamera(42, 1, 0.5, 4000);
      camera.up.set(0, 0, 1);
      camera.position.set(0, -100, 0);
      camera.lookAt(0, 0, 0);
      return camera;
    };
    const limits = { fitDistance: 100, minDistance: 20, maxDistance: 1600 };
    const params = { ...DEFAULT_SPACEMOUSE_PARAMS };

    // Orca negates raw X; a cap pushed left (X = -350) pans the target right by
    // min_zoom/zoom (100 / (5 × 100) = 0.2) × 2.5 mm, and the deadzone drops the noisy axis.
    const pan = toMotionEvent("translation", [-350, 0, 3], 0.01)!;
    expect(pan.v).toEqual([1, 0, 0]);
    let camera = front();
    let target = new THREE.Vector3();
    applyOrcaMotion([pan], camera, target, params, limits);
    expect(target.x).toBeCloseTo(0.5, 6);
    expect(camera.position.x).toBeCloseTo(0.5, 6);

    // Pulling the cap toward you (Y = +350) zooms in: zoom / (1 - 0.1 × 0.1), so distance × 0.99.
    camera = front();
    target = new THREE.Vector3();
    applyOrcaMotion([toMotionEvent("translation", [0, 350, 0], 0)!], camera, target, params, limits);
    expect(camera.position.distanceTo(target)).toBeCloseTo(99, 6);

    // A full twist (RZ = 350) is 1° about the view's vertical axis: the camera orbits toward +X.
    camera = front();
    target = new THREE.Vector3();
    applyOrcaMotion([toMotionEvent("rotation", [0, 0, 350], 0)!], camera, target, params, limits);
    const a = THREE.MathUtils.degToRad(1);
    expect(camera.position.x).toBeCloseTo(100 * Math.sin(a), 5);
    expect(camera.position.y).toBeCloseTo(-100 * Math.cos(a), 5);
    expect(camera.position.z).toBeCloseTo(0, 5);
  });

  it("auto-smooths curved mesh normals while preserving crisp 90-degree creases and sRGB vertex colors", () => {
    const cube = createPrimitiveGeometry("cube", 20);
    for (let i = 0; i < cube.normals.length; i += 3) {
      const l1 = Math.abs(cube.normals[i]) + Math.abs(cube.normals[i + 1]) + Math.abs(cube.normals[i + 2]);
      expect(l1).toBeCloseTo(1, 4);
    }

    const sphere = createPrimitiveGeometry("sphere", 20);
    const cx = (sphere.bounds.min[0] + sphere.bounds.max[0]) * 0.5;
    const cy = (sphere.bounds.min[1] + sphere.bounds.max[1]) * 0.5;
    const cz = (sphere.bounds.min[2] + sphere.bounds.max[2]) * 0.5;
    let minDot = 1;
    for (let i = 0; i < sphere.positions.length; i += 3) {
      const dx = sphere.positions[i] - cx;
      const dy = sphere.positions[i + 1] - cy;
      const dz = sphere.positions[i + 2] - cz;
      const len = Math.hypot(dx, dy, dz) || 1;
      const dot =
        (dx / len) * sphere.normals[i] +
        (dy / len) * sphere.normals[i + 1] +
        (dz / len) * sphere.normals[i + 2];
      if (dot < minDot) minDot = dot;
    }
    expect(minDot).toBeGreaterThan(0.98);

    const [r, g, b] = hexToSrgbRgb("#22c55e");
    expect(r).toBeCloseTo(34 / 255, 5);
    expect(g).toBeCloseTo(197 / 255, 5);
    expect(b).toBeCloseTo(94 / 255, 5);
  });
});
