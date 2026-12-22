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
      // "self" stands for this server's own URL.
      env: { ...process.env, DATA_DIR: join(this.tmp, "data"), HTTP_BIND: `127.0.0.1:${port}`, ...env, ...(env.DISPATCH_URL === "self" ? { DISPATCH_URL: this.base } : {}) },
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

describe("locked-down server with Global Config keys", () => {
  const server = new Server();
  const ENV_KEY = "e".repeat(40);
  const keyA = "orca_" + "a".repeat(43);
  const keyB = "orca_" + "b".repeat(43);
  const keyC = "orca_" + "c".repeat(43);
  const keyD = "orca_" + "d".repeat(43);
  const sha = (k: string) => createHash("sha256").update(k).digest("hex");
  const auth = (k: string) => ({ Authorization: `Bearer ${k}` });
  // A fake Global Config endpoint (GET /<id>/item/<key>), as the SDK reads it off Vercel.
  const store: { keys: Record<string, { name: string; created_at: string; revoked?: boolean }>; down: boolean } = {
    keys: {
      [sha(keyA)]: { name: "app-a", created_at: "2026-12-21T00:00:00Z" },
      [sha(keyB)]: { name: "app-b", created_at: "2026-12-21T00:00:00Z" },
      [sha(keyC)]: { name: "app-c", created_at: "2026-12-21T00:00:00Z", revoked: true },
    },
    down: false,
  };
  let fake: ReturnType<typeof Bun.serve>;

  beforeAll(async () => {
    fake = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req) {
        const url = new URL(req.url);
        if (store.down) return new Response("unavailable", { status: 500 });
        if (req.headers.get("authorization") !== "Bearer read-token") return new Response("{}", { status: 401 });
        if (url.pathname === "/ecfg_test/item/keys") return Response.json(store.keys, { headers: { "x-edge-config-digest": "d" } });
        return new Response("{}", { status: 404, headers: { "x-edge-config-digest": "d" } });
      },
    });
    await server.start({
      AUTH_MODE: "",
      ORCA_API_KEY: ENV_KEY,
      OPEN_WEB_API: "1",
      REQUIRE_KEY_EVERYWHERE: "1",
      DIRECT_API: "0",
      EDGE_CONFIG: `http://127.0.0.1:${fake.port}/ecfg_test?token=read-token`,
    });
  }, 30_000);
  afterAll(async () => {
    await server.stop();
    fake.stop(true);
  });

  test("every route but /healthz and the API reference needs a key", async () => {
    expect((await http(`${server.base}/healthz`)).status).toBe(200);
    expect((await fetch(`${server.base}/`)).status).toBe(200);
    expect((await http(`${server.base}/openapi.json`)).status).toBe(200);
    expect((await http(`${server.base}/v2/jobs`, "OPTIONS")).status).toBe(204);
    const qMachine = new URLSearchParams({ vendor: "BBL", machine: "Bambu Lab A1 mini 0.4 nozzle" });
    for (const path of [
      "/v1/presets",
      "/v2/profiles?kind=machine",
      "/v2/profiles/vendors",
      "/v2/profiles/detail?vendor=BBL&kind=machine&name=Bambu+Lab+A1+mini+0.4+nozzle",
      `/v2/profiles/compatible?${qMachine}`,
      "/v2/settings",
      "/v2/assets/BBL/bbl-3dp-logo.svg",
      "/nope",
      "/api/healthz",
      "/api/v1/jobs",
      "/api/v2/settings",
    ]) {
      const res = await http(`${server.base}${path}`);
      expect([path, res.status]).toEqual([path, 401]);
      expect(res.headers.get("www-authenticate")).toBe("Bearer");
    }
    // OPEN_WEB_API is ignored: the /api alias is not a keyless way in.
    const api = await http(`${server.base}/api/v2/profiles/resolve`, "POST", JSON.stringify(A1M_CONFIG), "application/json");
    expect(api.status).toBe(401);

    for (const key of [ENV_KEY, keyA]) {
      expect((await http(`${server.base}/v2/settings`, "GET", undefined, undefined, auth(key))).status).toBe(200);
      expect((await http(`${server.base}/v2/assets/BBL/bbl-3dp-logo.svg`, "GET", undefined, undefined, auth(key))).status).toBe(200);
    }
    // A revoked Global Config key and an unknown key are refused.
    expect((await http(`${server.base}/v1/presets`, "GET", undefined, undefined, auth(keyC))).status).toBe(401);
    expect((await http(`${server.base}/v1/presets`, "GET", undefined, undefined, auth(keyD))).status).toBe(401);

    const doc = await http(`${server.base}/openapi.json`, "GET", undefined, undefined, auth(keyA));
    expect(doc.status).toBe(200);
    expect(doc.data.security).toEqual([{ bearerAuth: [] }]);
    expect(doc.data.paths["/healthz"].get.security).toEqual([]);
    expect(doc.data.paths["/v2/settings"].get.security).toBeUndefined();
  });

  test("DIRECT_API=0 refuses the fixed preset; v2 slices work", async () => {
    const fixed = await http(`${server.base}/v1/jobs?preset=bambu-a1-mini-0.4-pla`, "POST", makeCubeStl(90, 90), "model/stl", auth(keyA));
    expect(fixed.status).toBe(403);
    expect(fixed.data.error).toContain("disabled");
    expect((await http(`${server.base}/v1/jobs?preset=bambu-a1-mini-0.4-pla`, "POST", makeCubeStl(90, 90), "model/stl")).status).toBe(401);

    const cfg = await http(`${server.base}/v2/configurations`, "POST", JSON.stringify(A1M_CONFIG), "application/json", auth(keyA));
    expect(cfg.status).toBe(201);
    const submitted = await http(`${server.base}/v2/jobs?configuration=${cfg.data.id}`, "POST", makeCubeStl(90, 90, 16), "model/stl", auth(keyA));
    expect(submitted.status).toBe(202);
    expect(submitted.data).not.toHaveProperty("owner");
    const job = await waitForJob(server.base, submitted.data.id, auth(keyA));
    expect(job.status).toBe("succeeded");
    expect(job).not.toHaveProperty("owner");
    expect((await http(`${server.base}/v1/jobs/${job.id}/gcode`, "GET", undefined, undefined, auth(keyA))).status).toBe(200);
    expect((await http(`${server.base}/v1/jobs/${job.id}`, "DELETE", undefined, undefined, auth(keyA))).status).toBe(204);
  }, 120_000);

  test("keys see and delete only their own jobs and configurations", async () => {
    const cfg = await http(`${server.base}/v2/configurations`, "POST", JSON.stringify(A1M_CONFIG), "application/json", auth(keyA));
    expect(cfg.status).toBe(201);
    const cfgId = cfg.data.id;
    const submitted = await http(`${server.base}/v2/jobs?configuration=${cfgId}`, "POST", makeCubeStl(90, 90, 16), "model/stl", auth(keyA));
    expect(submitted.status).toBe(202);
    const job = await waitForJob(server.base, submitted.data.id, auth(keyA));
    expect(job.status).toBe("succeeded");

    for (const other of [keyB, ENV_KEY]) {
      for (const path of [`/v1/jobs/${job.id}`, `/v1/jobs/${job.id}/gcode`, `/v1/jobs/${job.id}/3mf`, `/v2/configurations/${cfgId}`]) {
        expect((await http(`${server.base}${path}`, "GET", undefined, undefined, auth(other))).status).toBe(404);
      }
      expect((await http(`${server.base}/v1/jobs/${job.id}`, "DELETE", undefined, undefined, auth(other))).status).toBe(404);
      expect((await http(`${server.base}/v2/configurations/${cfgId}`, "DELETE", undefined, undefined, auth(other))).status).toBe(404);
      const list = await http(`${server.base}/v1/jobs`, "GET", undefined, undefined, auth(other));
      expect(list.data.jobs.map((j: { id: string }) => j.id)).not.toContain(job.id);
      // Without its own handle, another key cannot slice with A's configuration.
      const borrowed = await http(`${server.base}/v2/jobs?configuration=${cfgId}`, "POST", makeCubeStl(90, 90), "model/stl", auth(other));
      expect(borrowed.status).toBe(404);
    }
    // B creating the same content-addressed configuration gets its own handle; deleting it leaves A's.
    const cfgB = await http(`${server.base}/v2/configurations`, "POST", JSON.stringify(A1M_CONFIG), "application/json", auth(keyB));
    expect(cfgB.status).toBe(201);
    expect(cfgB.data.id).toBe(cfgId);
    expect((await http(`${server.base}/v2/configurations/${cfgId}`, "DELETE", undefined, undefined, auth(keyB))).status).toBe(204);
    expect((await http(`${server.base}/v2/configurations/${cfgId}`, "GET", undefined, undefined, auth(keyA))).status).toBe(200);

    const listA = await http(`${server.base}/v1/jobs`, "GET", undefined, undefined, auth(keyA));
    expect(listA.data.jobs.map((j: { id: string }) => j.id)).toContain(job.id);
    expect((await http(`${server.base}/v1/jobs/${job.id}`, "DELETE", undefined, undefined, auth(keyA))).status).toBe(204);
    expect((await http(`${server.base}/v2/configurations/${cfgId}`, "DELETE", undefined, undefined, auth(keyA))).status).toBe(204);
  }, 120_000);

  test("one key filling its queue does not turn others away", async () => {
    const cfg = await http(`${server.base}/v2/configurations`, "POST", JSON.stringify(A1M_CONFIG), "application/json", auth(keyA));
    const cfgB = await http(`${server.base}/v2/configurations`, "POST", JSON.stringify(A1M_CONFIG), "application/json", auth(keyB));
    const submit = (key: string) =>
      http(`${server.base}/v2/jobs?configuration=${cfg.data.id}`, "POST", makeCubeStl(90, 90, 16), "model/stl", auth(key));
    const burst = await Promise.all(Array.from({ length: 8 }, () => submit(keyA)));
    const fromB = await submit(keyB);
    const statuses = burst.map((r) => r.status);
    // Five pending jobs per key; one may finish while the burst is still arriving.
    expect(statuses.filter((s) => s === 202).length).toBeGreaterThanOrEqual(5);
    expect(statuses.filter((s) => s === 429).length).toBeGreaterThanOrEqual(2);
    expect(fromB.status).toBe(202);

    for (const [key, res] of [...burst.map((r) => [keyA, r] as const), [keyB, fromB] as const]) {
      if (res.status !== 202) continue;
      expect((await waitForJob(server.base, res.data.id, auth(key))).status).toBe("succeeded");
      expect((await http(`${server.base}/v1/jobs/${res.data.id}`, "DELETE", undefined, undefined, auth(key))).status).toBe(204);
    }
    await http(`${server.base}/v2/configurations/${cfg.data.id}`, "DELETE", undefined, undefined, auth(keyA));
    await http(`${server.base}/v2/configurations/${cfgB.data.id}`, "DELETE", undefined, undefined, auth(keyB));
  }, 180_000);

  test("Global Config changes apply within the cache window; an unreadable store fails closed", async () => {
    const presets = (key: string) => http(`${server.base}/v1/presets`, "GET", undefined, undefined, auth(key));
    expect((await presets(keyB)).status).toBe(200);
    store.keys = {
      ...store.keys,
      [sha(keyB)]: { ...store.keys[sha(keyB)], revoked: true },
      [sha(keyD)]: { name: "app-d", created_at: "2026-12-21T00:00:00Z" },
    };
    await Bun.sleep(10_500);
    expect((await presets(keyB)).status).toBe(401);
    expect((await presets(keyD)).status).toBe(200);

    store.down = true;
    await Bun.sleep(10_500);
    const down = await presets(keyD);
    expect(down.status).toBe(503);
    expect(down.data.error).toBe("API key store is unavailable; retry shortly");
    // Env keys do not depend on the store.
    expect((await presets(ENV_KEY)).status).toBe(200);
    store.down = false;
    expect((await presets(keyD)).status).toBe(200);
  }, 60_000);
});

describe("server with two slice workers", () => {
  const server = new Server();
  beforeAll(() => server.start({ AUTH_MODE: "none", SLICE_WORKERS: "2", MAX_PENDING: "8" }), 30_000);
  afterAll(() => server.stop());

  test("slices two jobs at a time and queues up to MAX_PENDING", async () => {
    expect((await http(`${server.base}/healthz`)).data.limits).toMatchObject({ max_running: 2, max_queued: 6 });
    const cfg = await http(`${server.base}/v2/configurations`, "POST", JSON.stringify(A1M_CONFIG), "application/json");
    const sent = await Promise.all(
      Array.from({ length: 8 }, () =>
        http(`${server.base}/v2/jobs?configuration=${cfg.data.id}`, "POST", makeCubeStl(90, 90), "model/stl"),
      ),
    );
    expect(sent.map((r) => r.status)).toEqual(Array(8).fill(202));
    const jobs = await Promise.all(sent.map((r) => waitForJob(server.base, r.data.id)));
    expect(jobs.map((j) => j.status)).toEqual(Array(8).fill("succeeded"));
    // How many were running as each one started, itself included.
    const running = jobs.map((a) => jobs.filter((b) => b.started_at <= a.started_at && b.finished_at > a.started_at).length);
    expect(Math.max(...running)).toBe(2);
  }, 120_000);
});

describe("server that dispatches slices to itself", () => {
  const server = new Server();
  const KEY = "d".repeat(40);
  const auth = { Authorization: `Bearer ${KEY}` };
  beforeAll(() => server.start({ AUTH_MODE: "", ORCA_API_KEY: KEY, DISPATCH_URL: "self" }), 30_000);
  afterAll(() => server.stop());
  let url = "";
  beforeAll(async () => {
    const cfg = await http(`${server.base}/v2/configurations`, "POST", JSON.stringify(A1M_CONFIG), "application/json", auth);
    url = `${server.base}/v2/jobs?configuration=${cfg.data.id}`;
  });
  const active = async () =>
    (await http(`${server.base}/v1/jobs`, "GET", undefined, undefined, auth)).data.jobs.filter((j: { finished_at: number | null }) => !j.finished_at);

  test("answers 202 with the job, and errors, as without dispatch", async () => {
    const sent = await Promise.all([1, 2, 3].map(() => http(url, "POST", makeCubeStl(90, 90), "model/stl", auth)));
    for (const res of sent) {
      expect(res.status).toBe(202);
      expect((await waitForJob(server.base, res.data.id, auth)).status).toBe("succeeded");
    }
    expect((await http(url, "POST", makeCubeStl(90, 90), "model/stl")).status).toBe(401);
    expect((await http(url, "POST", "not a model", "model/stl", auth)).status).toBe(422);
    expect((await http(url, "POST", "x", "text/plain", auth)).status).toBe(415);
  }, 120_000);

  test("holds its own request open until the job ends, and turns others away meanwhile", async () => {
    const send = (mode: string) =>
      fetch(url, { method: "POST", headers: { ...auth, "Content-Type": "model/stl", "X-Orca-Run": mode }, body: makeCubeStl(90, 90) });
    const held = await send("try");
    expect(held.status).toBe(202);
    const busy = await send("try");
    expect([busy.status, busy.headers.get("x-orca-busy")]).toEqual([503, "1"]);
    expect(await active()).toHaveLength(1);
    const { id } = JSON.parse(await held.text());
    expect(await active()).toHaveLength(0);
    expect((await waitForJob(server.base, id, auth)).status).toBe("succeeded");
    // The slot is free again.
    expect((await send("try")).status).toBe(202);
  }, 60_000);
});

describe("locked-down server's API reference", () => {
  const server = new Server();
  const KEY = "k".repeat(40);
  const NOTICE = "**Need a key?** DM @Raygen Rupe on Slack.";
  beforeAll(async () => {
    await server.start({ AUTH_MODE: "", ORCA_API_KEY: KEY, REQUIRE_KEY_EVERYWHERE: "1", API_DOCS_NOTICE: NOTICE });
  }, 30_000);
  afterAll(() => server.stop());

  test("serves the docs page and OpenAPI without a key; data routes still need one", async () => {
    const home = await fetch(`${server.base}/`);
    expect(home.status).toBe(200);
    expect(home.headers.get("content-type")).toContain("text/html");
    const html = await home.text();
    expect(html).toContain("@scalar/api-reference");
    expect(html).toContain('url: "/openapi.json"');

    const doc = await http(`${server.base}/openapi.json`);
    expect(doc.status).toBe(200);
    expect(doc.data.info.description.startsWith(`${NOTICE}\n\n`)).toBe(true);
    expect(doc.data.paths["/v2/settings"].get.security).toBeUndefined();

    // Only GET of those two paths is public.
    expect((await http(`${server.base}/`, "POST", "{}", "application/json")).status).toBe(401);
    for (const path of ["/v2/settings", "/v2/profiles/vendors", "/v1/presets", "/index.html"]) {
      expect([path, (await http(`${server.base}${path}`)).status]).toEqual([path, 401]);
    }
    expect((await http(`${server.base}/v2/settings`, "GET", undefined, undefined, { Authorization: `Bearer ${KEY}` })).status).toBe(200);
  });
});
