// End-to-end tests for the Bun server against native OrcaSlicer 2.5.0 (port of backend/test_server.py).
// Needs ORCA_BIN pointing at OrcaSlicer's AppRun (default /opt/orca/AppRun, as in the container).

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

const SERVER = join(import.meta.dir, "..", "src", "server.ts");

function makeCubeStl(cx: number, cy: number, size = 20.0): Uint8Array {
  const h = size / 2.0;
  const v = [
    [cx - h, cy - h, 0.0], [cx + h, cy - h, 0.0], [cx + h, cy + h, 0.0], [cx - h, cy + h, 0.0],
    [cx - h, cy - h, size], [cx + h, cy - h, size], [cx + h, cy + h, size], [cx - h, cy + h, size],
  ];
  const tris = [
    [0, 2, 1], [0, 3, 2], [4, 5, 6], [4, 6, 7],
    [0, 1, 5], [0, 5, 4], [2, 3, 7], [2, 7, 6],
    [1, 2, 6], [1, 6, 5], [3, 0, 4], [3, 4, 7],
  ];
  const buf = new Uint8Array(84 + 50 * tris.length);
  const view = new DataView(buf.buffer);
  view.setUint32(80, tris.length, true);
  tris.forEach((tri, i) => {
    tri.forEach((idx, j) => v[idx].forEach((x, k) => view.setFloat32(84 + 50 * i + 12 + 12 * j + 4 * k, x, true)));
  });
  return buf;
}

async function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const srv = createServer();
    srv.listen(0, "127.0.0.1", () => {
      const port = (srv.address() as { port: number }).port;
      srv.close(() => resolve(port));
    });
  });
}

interface Res {
  status: number;
  headers: Headers;
  data: any; // eslint-disable-line @typescript-eslint/no-explicit-any
  raw: Uint8Array;
}

async function http(url: string, method = "GET", body?: Uint8Array | string, contentType?: string, headers: Record<string, string> = {}): Promise<Res> {
  const h: Record<string, string> = { ...headers };
  if (contentType) h["Content-Type"] = contentType;
  const resp = await fetch(url, { method, body, headers: h });
  const raw = new Uint8Array(await resp.arrayBuffer());
  const ctype = resp.headers.get("content-type") ?? "";
  return { status: resp.status, headers: resp.headers, raw, data: ctype.includes("json") ? JSON.parse(new TextDecoder().decode(raw)) : raw };
}

class Server {
  proc!: ReturnType<typeof Bun.spawn>;
  base = "";
  tmp = "";

  async start(env: Record<string, string>) {
    this.tmp = mkdtempSync(join(tmpdir(), "orca-srv-test-"));
    const port = await freePort();
    this.base = `http://127.0.0.1:${port}`;
    this.proc = Bun.spawn(["bun", SERVER], {
      env: { ...process.env, DATA_DIR: join(this.tmp, "data"), HTTP_BIND: `127.0.0.1:${port}`, ...env },
      stdout: "ignore",
      stderr: "inherit",
    });
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline) {
      try {
        const res = await http(`${this.base}/healthz`);
        if (res.status === 200 && res.data.status === "ok") return;
      } catch {
        // not listening yet
      }
      await Bun.sleep(200);
    }
    throw new Error("Server did not become healthy");
  }

  async stop() {
    this.proc.kill();
    await this.proc.exited;
    rmSync(this.tmp, { recursive: true, force: true });
  }
}

async function waitForJob(base: string, jobId: string, headers: Record<string, string> = {}) {
  const deadline = Date.now() + 60_000;
  for (;;) {
    const res = await http(`${base}/v1/jobs/${jobId}`, "GET", undefined, undefined, headers);
    expect(res.status).toBe(200);
    if (res.data.status === "succeeded" || res.data.status === "failed" || Date.now() > deadline) return res.data;
    await Bun.sleep(250);
  }
}

const A1M_CONFIG = {
  printer: { profile: { vendor: "BBL", name: "Bambu Lab A1 mini 0.4 nozzle" } },
  process: { profile: { vendor: "BBL", name: "0.20mm Standard @BBL A1M" } },
  filament: { profile: { vendor: "BBL", name: "Generic PLA @BBL A1M" } },
  bed_type: "Textured PEI Plate",
  placement: "preserve_xy",
};

describe("no-auth server", () => {
  const server = new Server();
  beforeAll(() => server.start({ AUTH_MODE: "none" }), 30_000);
  afterAll(() => server.stop());

  test("health and catalog", async () => {
    const health = await http(`${server.base}/healthz`);
    expect(health.status).toBe(200);
    expect(health.data.api_version).toBe("2.1.0");
    expect(health.data.auth_required).toBe(false);
    expect(health.data.capabilities.profiles_count).toBeGreaterThan(14000);
    // Python serialized float values with a trailing .0; so does the port.
    expect(new TextDecoder().decode(health.raw)).toStartWith('{"status": "ok", "slicer": "OrcaSlicer"');

    const vendors = await http(`${server.base}/v2/profiles/vendors`);
    expect(vendors.status).toBe(200);
    expect(vendors.data.vendors.length).toBeGreaterThanOrEqual(50);

    const res = await http(`${server.base}/v2/profiles?kind=machine&vendor=BBL&q=A1+mini&instantiable=true`);
    expect(res.status).toBe(200);
    expect(res.data.profiles.map((p: { name: string }) => p.name)).toContain("Bambu Lab A1 mini 0.4 nozzle");

    const detail = await http(`${server.base}/v2/profiles/detail?vendor=BBL&kind=machine&name=Bambu+Lab+A1+mini+0.4+nozzle`);
    expect(detail.status).toBe(200);
    expect(detail.data.build_volume_mm).toEqual([180.0, 180.0, 180.0]);
    expect(new TextDecoder().decode(detail.raw)).toContain('"build_volume_mm": [180.0, 180.0, 180.0]');

    const bad = await http(`${server.base}/v2/profiles?offset=abc`);
    expect(bad.status).toBe(400);
    expect(bad.data.error).toBe("invalid literal for int() with base 10: 'abc'");

    const missing = await http(`${server.base}/v2/profiles/detail?vendor=BBL&kind=machine&name=Nope`);
    expect(missing.status).toBe(404);
    expect(missing.data.error).toBe("'Profile not found: BBL/machine/Nope'");
  });

  test("configuration validation and rejection", async () => {
    const bad = {
      printer: { profile: { vendor: "BBL", name: "Bambu Lab A1 mini 0.4 nozzle" }, overrides: { post_process: ["echo bad"] } },
      process: { profile: { vendor: "BBL", name: "0.20mm Standard @BBL A1M" } },
      filament: { profile: { vendor: "BBL", name: "Generic PLA @BBL A1M" } },
      bed_type: "Textured PEI Plate",
    };
    const res = await http(`${server.base}/v2/profiles/resolve`, "POST", JSON.stringify(bad), "application/json");
    expect(res.status).toBe(422);
    expect(res.data.issues.some((i: { code: string }) => i.code === "restricted_field")).toBe(true);

    const invalidJson = await http(`${server.base}/v2/profiles/resolve`, "POST", '{"a": 1,}', "application/json");
    expect(invalidJson.status).toBe(422);
    expect(invalidJson.data.error).toBe("Invalid JSON: Illegal trailing comma before end of object: line 1 column 8 (char 7)");

    const wrongType = await http(`${server.base}/v2/configurations`, "POST", "{}", "text/plain");
    expect(wrongType.status).toBe(415);
  });

  test("v2 slice, preserve_xy, and mesh utilities", async () => {
    const cfg = {
      printer: { profile: { vendor: "BBL", name: "Bambu Lab A1 mini 0.4 nozzle" } },
      process: {
        profile: { vendor: "BBL", name: "0.20mm Standard @BBL A1M" },
        overrides: { sparse_infill_density: "20%", wall_loops: "3" },
      },
      filaments: [
        { profile: { vendor: "BBL", name: "Generic PLA @BBL A1M" } },
        { profile: { vendor: "BBL", name: "Generic PLA @BBL A1M" }, overrides: { filament_colour: ["#FF5500"] } },
      ],
      bed_type: "Textured PEI Plate",
      placement: "preserve_xy",
    };
    const created = await http(`${server.base}/v2/configurations`, "POST", JSON.stringify(cfg), "application/json");
    expect(created.status).toBe(201);
    const cfgId = created.data.id;
    expect(cfgId).toHaveLength(64);

    const stl = makeCubeStl(90.0, 90.0, 16.0);
    const submitted = await http(`${server.base}/v2/jobs?configuration=${cfgId}`, "POST", stl, "model/stl");
    expect(submitted.status).toBe(202);
    const job = await waitForJob(server.base, submitted.data.id);

    expect(job.status).toBe("succeeded");
    expect(job.output_bytes).toBeGreaterThan(1000);
    expect(job.summary.plate_count).toBe(1);
    expect(job.summary).toHaveProperty("statistics");
    expect(job.summary.statistics).toHaveProperty("features");
    expect(job.feedback.field_evidence.explicit_mismatch_count).toBe(0);

    const gcode = await http(`${server.base}/v1/jobs/${job.id}/gcode`);
    expect(gcode.status).toBe(200);
    expect(gcode.raw.length).toBe(job.output_bytes);
    expect(createHash("sha256").update(gcode.raw).digest("hex")).toBe(job.output_sha256);
    expect(gcode.headers.get("content-disposition")).toBe(`attachment; filename="${job.id}.gcode"`);

    const threemf = await http(`${server.base}/v1/jobs/${job.id}/3mf`);
    expect(threemf.status).toBe(200);
    expect(new TextDecoder().decode(threemf.raw.subarray(0, 2))).toBe("PK");

    const inspect = await http(`${server.base}/v2/mesh/inspect`, "POST", stl, "model/stl");
    expect(inspect.status).toBe(200);
    expect(typeof inspect.data).toBe("object");

    const repaired = await http(`${server.base}/v2/mesh/repair`, "POST", stl, "model/stl");
    expect(repaired.status).toBe(200);
    expect(repaired.raw.length).toBeGreaterThan(84);

    const oriented = await http(`${server.base}/v2/mesh/auto-orient`, "POST", stl, "model/stl");
    expect(oriented.status).toBe(200);
    expect(oriented.raw.length).toBeGreaterThan(84);

    const deleted = await http(`${server.base}/v1/jobs/${job.id}`, "DELETE");
    expect(deleted.status).toBe(204);
    expect((await http(`${server.base}/v1/jobs/${job.id}`)).status).toBe(404);
  }, 120_000);

  test("v1 fixed preset slice and job errors", async () => {
    const noPreset = await http(`${server.base}/v1/jobs`, "POST", makeCubeStl(90, 90), "model/stl");
    expect(noPreset.status).toBe(400);
    const empty = await http(`${server.base}/v1/jobs?preset=bambu-a1-mini-0.4-pla`, "POST", "", "model/stl");
    expect(empty.status).toBe(413);
    expect(empty.data.error).toBe("Model body must be 1 byte to 20 MiB");
    const tooBig = await http(`${server.base}/v1/jobs?preset=bambu-a1-mini-0.4-pla`, "POST", makeCubeStl(90, 90, 200), "model/stl");
    expect(tooBig.status).toBe(422);
    expect(tooBig.data.error).toBe("Model (200.0x200.0x200.0 mm) exceeds build volume (180x180x180 mm)");

    const submitted = await http(`${server.base}/v1/jobs?preset=bambu-a1-mini-0.4-pla`, "POST", makeCubeStl(40, 60), "model/stl");
    expect(submitted.status).toBe(202);
    expect(submitted.data.status_url).toBe(`/v1/jobs/${submitted.data.id}`);
    expect(submitted.data.model_dimensions_mm).toEqual([20, 20, 20]);
    const job = await waitForJob(server.base, submitted.data.id);
    expect(job.status).toBe("succeeded");
    expect(job.summary.layer_count).toBeDefined();
    const plate9 = await http(`${server.base}/v1/jobs/${job.id}/gcode?plate=9`);
    expect(plate9.status).toBe(404);
    expect(plate9.data.error).toBe("Plate 9 G-code not found");
  }, 120_000);

  test("A1 mini and P1S compatible profiles and assets", async () => {
    const qA1m = new URLSearchParams({ vendor: "BBL", machine: "Bambu Lab A1 mini 0.4 nozzle" });
    const a1m = await http(`${server.base}/v2/profiles/compatible?${qA1m}`);
    expect(a1m.status).toBe(200);
    expect(a1m.data.build_volume_mm).toEqual([180.0, 180.0, 180.0]);
    expect(a1m.data.machine_model.bed_model).toBe("bbl-3dp-A1M.stl");
    expect(a1m.data.machine_model.bed_model_url).toBe("/v2/assets/BBL/bbl-3dp-A1M.stl");
    expect(a1m.data.machine_model.bed_texture_url).toBe("/v2/assets/BBL/bbl-3dp-logo.svg");
    expect(a1m.data.machine_model.hotend_model_url).toBe("/v2/assets/BBL/bbl-3dp-hotend.stl");
    expect(a1m.data.default_print_profile).toBe("0.20mm Standard @BBL A1M");
    expect(a1m.data.processes.length).toBeGreaterThanOrEqual(10);
    expect(a1m.data.filaments.length).toBeGreaterThanOrEqual(150);
    expect(a1m.data.nozzle_variants.map((v: { nozzle_diameter: string }) => v.nozzle_diameter)).toEqual(["0.2", "0.4", "0.6", "0.8"]);

    const qP1s = new URLSearchParams({ vendor: "BBL", machine: "Bambu Lab P1S 0.4 nozzle" });
    const p1s = await http(`${server.base}/v2/profiles/compatible?${qP1s}`);
    expect(p1s.status).toBe(200);
    expect(p1s.data.build_volume_mm).toEqual([256.0, 256.0, 250.0]);
    expect(p1s.data.machine_model.bed_model).toBe("bbl-3dp-X1.stl");
    expect(p1s.data.machine_model.bed_model_url).toBe("/v2/assets/BBL/bbl-3dp-X1.stl");
    expect(p1s.data.bed_exclude_area_polygon).toEqual([[0.0, 0.0], [18.0, 0.0], [18.0, 28.0], [0.0, 28.0]]);
    expect(p1s.data.default_print_profile).toBe("0.20mm Standard @BBL X1C");
    expect(p1s.data.processes.length).toBeGreaterThanOrEqual(10);
    expect(p1s.data.filaments.length).toBeGreaterThanOrEqual(200);
    expect(p1s.data.nozzle_variants.map((v: { nozzle_diameter: string }) => v.nozzle_diameter)).toEqual(["0.2", "0.4", "0.6", "0.8"]);

    for (const url of [
      "/v2/assets/BBL/bbl-3dp-A1M.stl",
      "/v2/assets/BBL/bbl-3dp-X1.stl",
      "/v2/assets/BBL/bbl-3dp-hotend.stl",
      "/v2/assets/BBL/bbl-3dp-logo.svg",
    ]) {
      const res = await http(`${server.base}${url}`);
      expect(res.status).toBe(200);
      expect(res.raw.length).toBeGreaterThan(1000);
    }

    // Reject path traversal
    expect((await http(`${server.base}/v2/assets/BBL/..%2Fserver.py`)).status).toBe(404);
  });

  test("staged meshes, dedup, and zero-upload slices", async () => {
    const stl = makeCubeStl(0.0, 0.0, 20.0);
    const staged1 = await http(`${server.base}/v2/meshes`, "POST", stl, "model/stl");
    expect(staged1.status).toBe(201);
    expect(staged1.data.deduplicated).toBe(false);
    const meshId = staged1.data.mesh_id;
    expect(meshId).toHaveLength(64);
    expect(staged1.data.dimensions_mm).toEqual([20.0, 20.0, 20.0]);

    const staged2 = await http(`${server.base}/v2/meshes`, "POST", stl, "model/stl");
    expect(staged2.status).toBe(201);
    expect(staged2.data.deduplicated).toBe(true);
    expect(staged2.data.mesh_id).toBe(meshId);

    const cfg = await http(`${server.base}/v2/configurations`, "POST", JSON.stringify(A1M_CONFIG), "application/json");
    expect(cfg.status).toBe(201);
    const cfgId = cfg.data.id;

    // An unknown mesh returns 404 with missing_mesh_id
    const missingId = "0".repeat(64);
    const err = await http(
      `${server.base}/v2/jobs?configuration=${cfgId}`,
      "POST",
      JSON.stringify({ objects: [{ mesh_id: missingId, position: [90, 90, 0] }] }),
      "application/json",
    );
    expect(err.status).toBe(404);
    expect(err.data.missing_mesh_id).toBe(missingId);

    // Single-object JSON slice (STL transform path)
    const job1 = await http(
      `${server.base}/v2/jobs?configuration=${cfgId}`,
      "POST",
      JSON.stringify({
        objects: [{ mesh_id: meshId, name: "cube", position: [90.0, 90.0, 0.0], rotation: [0.0, 0.0, 45.0], scale: [1.0, 1.0, 1.0], filament_index: 0 }],
      }),
      "application/json",
    );
    expect(job1.status).toBe(202);
    expect(job1.data.input_format).toBe("stl");
    const done1 = await waitForJob(server.base, job1.data.id);
    expect(done1.status).toBe("succeeded");
    expect(done1.output_bytes).toBeGreaterThan(1000);

    // Multi-object JSON slice (3MF assembly path)
    const job2 = await http(
      `${server.base}/v2/jobs?configuration=${cfgId}`,
      "POST",
      JSON.stringify({
        objects: [
          { mesh_id: meshId, name: "cube_a", position: [65.0, 90.0, 0.0], rotation: [0, 0, 0], scale: [1, 1, 1], filament_index: 0 },
          { mesh_id: meshId, name: "cube_b", position: [115.0, 90.0, 0.0], rotation: [0, 0, 0], scale: [0.8, 0.8, 1], filament_index: 0 },
        ],
      }),
      "application/json",
    );
    expect(job2.status).toBe(202);
    expect(job2.data.input_format).toBe("3mf");
    const done2 = await waitForJob(server.base, job2.data.id);
    expect(done2.status).toBe("succeeded");
    expect(done2.output_bytes).toBeGreaterThan(1000);
  }, 180_000);

  test("CORS, methods and paths", async () => {
    const options = await http(`${server.base}/v2/jobs`, "OPTIONS");
    expect(options.status).toBe(204);
    expect(options.headers.get("access-control-allow-origin")).toBe("*");
    expect(options.headers.get("access-control-allow-methods")).toBe("GET, POST, DELETE, OPTIONS");

    const put = await http(`${server.base}/v1/jobs`, "PUT", "x");
    expect(put.status).toBe(501);

    const notFound = await http(`${server.base}/nope`);
    expect(notFound.status).toBe(404);
    expect(notFound.headers.get("cache-control")).toBe("no-store");
    expect(notFound.data).toEqual({ error: "Not found" });

    // Without OPEN_WEB_API the /api prefix is not an alias.
    expect((await http(`${server.base}/api/healthz`)).status).toBe(404);
  });
});

describe("keyed server", () => {
  const server = new Server();
  const KEY = "k".repeat(40);
  const OTHER = "o".repeat(40);
  beforeAll(
    () =>
      server.start({
        AUTH_MODE: "",
        ORCA_API_KEY: KEY,
        ORCA_API_KEY_SHA256: ` ${createHash("sha256").update(OTHER).digest("hex").toUpperCase()} ,`,
        OPEN_WEB_API: "1",
      }),
    30_000,
  );
  afterAll(() => server.stop());

  test("keyed routes need the key; public routes do not", async () => {
    const health = await http(`${server.base}/healthz`);
    expect(health.data.auth_required).toBe(true);
    expect((await http(`${server.base}/v2/settings`)).status).toBe(200);

    for (const [method, path] of [
      ["GET", "/v1/jobs"],
      ["GET", `/v2/configurations/${"0".repeat(64)}`],
      ["POST", "/v2/profiles/resolve"],
      ["POST", "/v2/configurations"],
      ["POST", "/v1/jobs?preset=bambu-a1-mini-0.4-pla"],
      ["POST", "/nope"],
      ["DELETE", `/v1/jobs/${"0".repeat(32)}`],
    ]) {
      const res = await http(`${server.base}${path}`, method);
      expect(res.status).toBe(401);
      expect(res.data).toEqual({ error: "Bearer authentication required" });
      expect(res.headers.get("www-authenticate")).toBe("Bearer");
    }

    const wrong = await http(`${server.base}/v1/jobs`, "GET", undefined, undefined, { Authorization: `Bearer ${"x".repeat(40)}` });
    expect(wrong.status).toBe(401);

    const withKey = await http(`${server.base}/v1/jobs`, "GET", undefined, undefined, { Authorization: `Bearer ${KEY}` });
    expect(withKey.status).toBe(200);
    expect(withKey.data).toEqual({ jobs: [] });

    // A key given only as its SHA-256 digest is accepted too.
    const digestKey = await http(`${server.base}/v1/jobs`, "GET", undefined, undefined, { Authorization: `Bearer ${OTHER}` });
    expect(digestKey.status).toBe(200);

    const created = await http(`${server.base}/v2/configurations`, "POST", JSON.stringify(A1M_CONFIG), "application/json", {
      Authorization: `Bearer ${OTHER}`,
    });
    expect(created.status).toBe(201);
    const fetched = await http(`${server.base}/v2/configurations/${created.data.id}`, "GET", undefined, undefined, {
      Authorization: `Bearer ${KEY}`,
    });
    expect(fetched.status).toBe(200);
    expect(fetched.data.id).toBe(created.data.id);
  });

  test("the browser's /api alias needs no key", async () => {
    const jobs = await http(`${server.base}/api/v1/jobs`);
    expect(jobs.status).toBe(200);
    const resolved = await http(`${server.base}/api/v2/profiles/resolve`, "POST", JSON.stringify(A1M_CONFIG), "application/json");
    expect(resolved.status).toBe(200);
    expect(resolved.data.build_volume_mm).toEqual([180, 180, 180]);
  });
});
