import type { BackendHealth, CompatibleProfilesResponse, SliceJobRecord } from "../types";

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

export const A1M = "Bambu Lab A1 mini 0.4 nozzle";
export const P1S = "Bambu Lab P1S 0.4 nozzle";
export const MESH_ID = "a".repeat(64);
export const CONFIG_ID = "c".repeat(64);
export const JOB_ID = "0f3c2b9e8d7a4c1b9e2d3f4a5b6c7d8e";

export const GCODE = [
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

export const CANTILEVER = "It seems object boat has a floating cantilever. Please re-orient the object or enable support generation.";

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
          // As OrcaSlicer 2.5.0 reports a warning: once in the list and again on its plate.
          feedback: {
            native_result: {
              warnings: [{ class: "slicing_warning_non_critical", plate_id: 1, text: CANTILEVER }],
              sliced_plates: [{ id: 1, warning_message: CANTILEVER }],
            },
          },
        }
      : {}),
  };
}

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

/** A fetch that answers like the slicing API mounted at `prefix`, recording each request. */
export function fakeBackend(prefix = "/api") {
  const calls: string[] = [];
  const bodies = new Map<string, unknown>();
  let polls = 0;
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), "http://local");
    const method = (init?.method || "GET").toUpperCase();
    if (!url.pathname.startsWith(`${prefix}/`)) return json({ error: "Not found" }, 404);
    const route = `${method} ${url.pathname.slice(prefix.length)}`;
    calls.push(`${method} ${url.pathname}${url.search}`);
    if (typeof init?.body === "string") bodies.set(route, JSON.parse(init.body));
    const q = url.searchParams;
    if (route === "GET /healthz") return json(HEALTH);
    if (route === "GET /v2/profiles/compatible") {
      if (q.get("machine") === A1M) return json(compatFor(A1M, "Bambu Lab A1 mini", [180, 180, 180], "0.20mm Standard @BBL A1M", "Bambu PLA Basic @BBL A1M"));
      if (q.get("machine") === P1S) return json(compatFor(P1S, "Bambu Lab P1S", [256, 256, 250], "0.20mm Standard @BBL X1C", "Bambu PLA Basic @BBL P1S 0.4 nozzle"));
      return json({ error: "Unknown machine profile" }, 404);
    }
    if (route === "GET /v2/profiles/detail") {
      return json({ vendor: "BBL", kind: "process", name: q.get("name"), settings: { layer_height: "0.2", wall_loops: "2" } });
    }
    if (route === "POST /v2/meshes") {
      return json({ mesh_id: MESH_ID, format: "stl", size_bytes: 684, dimensions_mm: [20, 20, 20], deduplicated: false }, 201);
    }
    if (route === "POST /v2/configurations") {
      return json({ id: CONFIG_ID, build_volume_mm: [256, 256, 250], resolved: { machine: {}, process: {}, filament: {} } }, 201);
    }
    if (route === "POST /v2/jobs" && q.get("configuration") === CONFIG_ID) return json(job("queued"), 202);
    if (route === `GET /v1/jobs/${JOB_ID}`) return json(job(++polls < 2 ? "running" : "succeeded"));
    if (route === `GET /v1/jobs/${JOB_ID}/gcode`) return new Response(GCODE, { status: 200 });
    return json({ error: "Not found" }, 404);
  }) as typeof fetch;
  return { calls, bodies, fetchImpl };
}
