import { afterEach, describe, expect, it, vi } from "vitest";
import { OrcaSession } from "./session";
import type { BackendHealth, CompatibleProfilesResponse, SliceJobRecord } from "./types";

// Response shapes follow apps/server/src/app.ts and a live local backend.
const HEALTH: BackendHealth = {
  status: "ok",
  slicer: "OrcaSlicer",
  version: "2.5.0",
  api_version: "2.1.0",
  auth_required: false,
  capabilities: {
    stl: true,
    threemf: true,
    multi_filament: true,
    multi_plate: true,
    preserve_xy: true,
    staged_meshes: true,
    mesh_repair: true,
    mesh_auto_orient: true,
    mesh_inspect: true,
    profiles_count: 14275,
    vendors_count: 72,
  },
};

function compatFor(machine: string, model: string, volume: [number, number, number], process: string, filament: string): CompatibleProfilesResponse {
  return {
    vendor: "BBL",
    machine,
    printer_model: model,
    printer_variant: "0.4",
    build_volume_mm: volume,
    printable_area_polygon: [[0, 0], [volume[0], 0], [volume[0], volume[1]], [0, volume[1]]],
    bed_exclude_area_polygon: [[0, 0], [18, 0], [18, 28], [0, 28]],
    machine_model: {
      name: model,
      vendor: "BBL",
      family: "BBL-3DP",
      model_id: "C12",
      bed_model: "bbl-3dp-X1.stl",
      bed_texture: "bbl-3dp-logo.svg",
      hotend_model: "bbl-3dp-hotend.stl",
      bed_model_url: "/v2/assets/BBL/bbl-3dp-X1.stl",
      bed_texture_url: "/v2/assets/BBL/bbl-3dp-logo.svg",
      hotend_model_url: "/v2/assets/BBL/bbl-3dp-hotend.stl",
      default_bed_type: "Textured PEI Plate",
      not_support_bed_types: [],
      nozzle_diameters: ["0.4", "0.2", "0.6", "0.8"],
      default_materials: [filament],
    },
    nozzle_variants: [{ vendor: "BBL", name: machine, nozzle_diameter: "0.4" }],
    default_print_profile: process,
    default_filament_profile: filament,
    settings: { printable_height: String(volume[2]), nozzle_diameter: ["0.4"] },
    processes: [{ vendor: "BBL", name: process, layer_height: 0.2, is_default: true }],
    filaments: [
      {
        vendor: "BBL",
        name: filament,
        filament_type: "PLA",
        filament_vendor: "Bambu Lab",
        nozzle_temp: "220",
        bed_temp: "55",
        is_default: true,
        is_recommended: true,
      },
    ],
  };
}

const A1M = "Bambu Lab A1 mini 0.4 nozzle";
const P1S = "Bambu Lab P1S 0.4 nozzle";
const MESH_ID = "a".repeat(64);
const CONFIG_ID = "c".repeat(64);
const JOB_ID = "0f3c2b9e8d7a4c1b9e2d3f4a5b6c7d8e";

const GCODE = [
  "; HEADER_BLOCK_START",
  "; total layer number: 3",
  "; HEADER_BLOCK_END",
  "M83",
  "M104 S220",
  ...[0.2, 0.4, 0.6].flatMap((z) => [
    "; CHANGE_LAYER",
    `; Z_HEIGHT: ${z}`,
    "; LAYER_HEIGHT: 0.2",
    "; FEATURE: Outer wall",
    "; LINE_WIDTH: 0.42",
    `G1 X80 Y80 Z${z} F9000`,
    "G1 X100 Y80 E0.8 F3600",
    "G1 X100 Y100 E0.8",
    "G1 X80 Y100 E0.8",
    "G1 X80 Y80 E0.8",
  ]),
].join("\n");

function job(status: SliceJobRecord["status"]): SliceJobRecord {
  return {
    id: JOB_ID,
    status,
    created_at: 1766300000.5,
    ...(status === "succeeded"
      ? {
          started_at: 1766300001.1,
          finished_at: 1766300009.4,
          output_url: `/v1/jobs/${JOB_ID}/gcode`,
          output_bytes: GCODE.length,
          summary: {
            gcode_bytes: GCODE.length,
            sha256: "e".repeat(64),
            slice_duration_seconds: 8.3,
            plate_count: 1,
            estimated_print_time: "33m 5s",
            filament_used_grams: "8.03",
            layer_count: "3",
          },
        }
      : {}),
  };
}

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

function fakeBackend() {
  const calls: string[] = [];
  let polls = 0;
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), "http://local");
    const method = (init?.method || "GET").toUpperCase();
    const route = `${method} ${url.pathname}`;
    calls.push(`${route}${url.search}`);
    const q = url.searchParams;
    if (route === "GET /api/healthz") return json(HEALTH);
    if (route === "GET /api/v2/profiles/compatible") {
      if (q.get("machine") === A1M) return json(compatFor(A1M, "Bambu Lab A1 mini", [180, 180, 180], "0.20mm Standard @BBL A1M", "Bambu PLA Basic @BBL A1M"));
      if (q.get("machine") === P1S) return json(compatFor(P1S, "Bambu Lab P1S", [256, 256, 250], "0.20mm Standard @BBL X1C", "Bambu PLA Basic @BBL P1S 0.4 nozzle"));
      return json({ error: "Unknown machine profile" }, 404);
    }
    if (route === "GET /api/v2/profiles/detail") {
      return json({ vendor: "BBL", kind: "process", name: q.get("name"), settings: { layer_height: "0.2", wall_loops: "2" } });
    }
    if (route === "POST /api/v2/meshes") {
      return json({ mesh_id: MESH_ID, format: "stl", size_bytes: 684, dimensions_mm: [20, 20, 20], deduplicated: false }, 201);
    }
    if (route === "POST /api/v2/configurations") {
      return json({ id: CONFIG_ID, build_volume_mm: [256, 256, 250], resolved: { machine: {}, process: {}, filament: {} } }, 201);
    }
    if (route === "POST /api/v2/jobs" && q.get("configuration") === CONFIG_ID) return json(job("queued"), 202);
    if (route === `GET /api/v1/jobs/${JOB_ID}`) return json(job(++polls < 2 ? "running" : "succeeded"));
    if (route === `GET /api/v1/jobs/${JOB_ID}/gcode`) return new Response(GCODE, { status: 200 });
    return json({ error: "Not found" }, 404);
  }) as typeof fetch;
  return { calls, fetchImpl };
}

describe("OrcaSession", () => {
  let session: OrcaSession | null = null;
  afterEach(() => {
    session?.dispose();
    vi.unstubAllGlobals();
  });

  it("edits, changes printers and slices without React or a DOM", async () => {
    const idb = { open: vi.fn() };
    vi.stubGlobal("indexedDB", idb);
    const { calls, fetchImpl } = fakeBackend();
    const notices: string[] = [];
    const onSliced = vi.fn();
    session = new OrcaSession({ persistence: false, fetch: fetchImpl, onNotify: (m) => notices.push(m), onSliced });
    let renders = 0;
    const unsubscribe = session.subscribe(() => renders++);
    const s = session;
    s.start();

    await vi.waitFor(() => expect(s.getState().compatibleProfiles?.machine).toBe(A1M));
    expect(s.getState().backendOnline).toBe(true);
    expect(s.getState().buildVolume).toEqual([180, 180, 180]);
    expect(calls).toContain("GET /api/v2/profiles/detail?vendor=BBL&kind=process&name=0.20mm+Standard+%40BBL+A1M");

    // Add a primitive; the session stages its mesh in the background.
    const cube = s.addPrimitive("cube", 20);
    expect(s.getState().selectedObjectId).toBe(cube.id);
    expect(cube.position).toEqual([90, 90, 0]);
    expect(notices).toContain("Added Cube to Plate 1");
    await vi.waitFor(() => expect(s.getState().plates[0].objects[0].meshSyncState).toBe("synced"));
    expect(s.getState().plates[0].objects[0].remoteMeshId).toBe(MESH_ID);

    // Transform, then undo and redo it.
    s.updateObject(cube.id, { position: [60, 70, 0], rotation: [0, 0, 45] });
    expect(s.getState().plates[0].objects[0].position).toEqual([60, 70, 0]);
    expect(s.getState().canUndo).toBe(true);
    s.undo();
    expect(s.getState().plates[0].objects[0].position).toEqual([90, 90, 0]);
    expect(s.getState().canRedo).toBe(true);
    s.redo();
    expect(s.getState().plates[0].objects[0].position).toEqual([60, 70, 0]);
    expect(s.getState().plates[0].objects[0].rotation).toEqual([0, 0, 45]);
    expect(s.getState().canRedo).toBe(false);

    // Changing the printer loads its compatible profiles and applies its defaults.
    s.selectPrinter({ vendor: "BBL", name: P1S });
    await vi.waitFor(() => expect(s.getState().buildVolume).toEqual([256, 256, 250]));
    expect(calls).toContain("GET /api/v2/profiles/compatible?vendor=BBL&machine=Bambu+Lab+P1S+0.4+nozzle");
    expect(s.getState().machineModel?.name).toBe("Bambu Lab P1S");
    expect(s.getState().process).toEqual({ vendor: "BBL", name: "0.20mm Standard @BBL X1C" });
    expect(s.getState().filaments[0].profile.name).toBe("Bambu PLA Basic @BBL P1S 0.4 nozzle");
    await vi.waitFor(() =>
      expect(calls).toContain("GET /api/v2/profiles/detail?vendor=BBL&kind=process&name=0.20mm+Standard+%40BBL+X1C")
    );

    expect(s.getState().printerSettings).toEqual({ printable_height: "250", nozzle_diameter: ["0.4"] });
    expect(s.getState().bedExcludeArea).toEqual([[0, 0], [18, 0], [18, 28], [0, 28]]);

    // Slice the plate through the staged-mesh fast path and poll the job to completion.
    const slicing = s.sliceActivePlate();
    expect(s.getState().slicing).toBe(true);
    await slicing;

    const state = s.getState();
    expect(state.slicing).toBe(false);
    expect(state.sliceStatusText).toBe("");
    expect(state.sliceStale).toBe(false);
    expect(state.currentJob?.id).toBe(JOB_ID);
    expect(state.currentJob?.status).toBe("succeeded");
    expect(state.parsedGcode?.layers.length).toBe(3);
    expect(onSliced).toHaveBeenCalledWith(state.parsedGcode, state.currentJob);
    expect(notices).toContain("Sliced 3 layers · 33m 5s · 8.03 g");
    const sliceCalls = calls.filter((c) => /configurations|jobs/.test(c));
    expect(sliceCalls).toEqual([
      "POST /api/v2/configurations",
      `POST /api/v2/jobs?configuration=${CONFIG_ID}`,
      `GET /api/v1/jobs/${JOB_ID}`,
      `GET /api/v1/jobs/${JOB_ID}`,
      `GET /api/v1/jobs/${JOB_ID}/gcode?plate=1`,
    ]);
    expect(calls.filter((c) => c === "POST /api/v2/meshes")).toHaveLength(1);

    // Exports hand back the file instead of downloading it.
    const gcodeFile = s.exportSlicedGcodeFile();
    expect(gcodeFile?.fileName).toBe("Plate_1_Bambu_Lab_P1S_0.4_nozzle.gcode");
    expect(await gcodeFile?.blob.text()).toBe(GCODE);

    expect(renders).toBeGreaterThan(0);
    unsubscribe();
    expect(idb.open).not.toHaveBeenCalled();
  });
});
