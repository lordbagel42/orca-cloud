import { describe, expect, it, vi } from "vitest";
import { unzipSync, zipSync } from "fflate";
import { exportPlateTo3MF } from "@orca-cloud/react/lib/threemf";
import type { Plate } from "@orca-cloud/react/types";
import {
  ensureBambuPrinterModelId,
  mapBambuModelToMachineName,
  mapBedTypeToBambuParam,
  md5Hex,
  normalizeBambuColorHex,
  normalizeBambuModelId,
  parseBambuDeviceState,
  sendSlicedPlateToBambuPrinter,
} from "./bambuApi";
import { parseBambuStatus } from "./devices/bambu";
import { HostClient } from "./devices/http";
import { parseMoonrakerStatus } from "./devices/moonraker";

describe("bambu cloud", () => {
  it("parses Bambu MQTT device state, maps printer models, and computes RFC 1321 MD5 digests", () => {
    expect(mapBambuModelToMachineName("N1", "0.2")).toBe("Bambu Lab A1 mini 0.2 nozzle");
    expect(mapBambuModelToMachineName("Bambu Lab P1S", "0.4")).toBe("Bambu Lab P1S 0.4 nozzle");
    expect(mapBambuModelToMachineName("BL-P001", null)).toBe("Bambu Lab X1 Carbon 0.4 nozzle");
    expect(mapBedTypeToBambuParam("Textured PEI Plate")).toBe("textured_plate");
    expect(normalizeBambuColorHex("00AE42FF")).toBe("#00ae42");

    // RFC 1321 test vectors
    expect(md5Hex(new Uint8Array([]))).toBe("d41d8cd98f00b204e9800998ecf8427e");
    expect(md5Hex(new TextEncoder().encode("abc"))).toBe("900150983cd24fb0d6963f7d28e17f72");
    expect(md5Hex(new TextEncoder().encode("message digest"))).toBe("f96b697d7cb7938d525a2f31aaf161d0");

    const parsed = parseBambuDeviceState({
      print: {
        gcode_state: "RUNNING",
        subtask_name: "benchy_plate_1",
        mc_percent: 42,
        mc_remaining_time: 18,
        nozzle_temper: 219.6,
        nozzle_target_temper: 220,
        bed_temper: 64.8,
        bed_target_temper: 65,
        nozzle_diameter: "0.4",
        ams: {
          ams: [
            {
              id: "0",
              tray: [
                { id: "0", tray_type: "PLA", tray_sub_brands: "Bambu PLA Basic", tray_color: "22C55EFF", remain: 84 },
                { id: "1", tray_type: "PETG", tray_sub_brands: "PETG HF", tray_color: "38BDF8FF", remain: 50 },
              ],
            },
          ],
        },
        vt_tray: { tray_type: "TPU", tray_sub_brands: "TPU 95A", tray_color: "111111FF" },
      },
    });
    expect(parsed.gcodeState).toBe("RUNNING");
    expect(parsed.progressPct).toBe(42);
    expect(parsed.nozzleDiameter).toBe("0.4");
    expect(parsed.amsTrays).toHaveLength(3);
    expect(parsed.amsTrays[0]).toMatchObject({ globalSlot: 0, material: "PLA", colorHex: "#22c55e", isExternal: false });
    expect(parsed.amsTrays[1]).toMatchObject({ globalSlot: 1, material: "PETG", colorHex: "#38bdf8", isExternal: false });
    expect(parsed.amsTrays[2]).toMatchObject({ globalSlot: 254, material: "TPU", colorHex: "#111111", isExternal: true });
  });

  it("patches empty printer_model_id in 3MF slice_info.config while preserving gcode bytes", () => {
    expect(normalizeBambuModelId("A1 mini")).toBe("N1");
    expect(normalizeBambuModelId("N1")).toBe("N1");
    expect(normalizeBambuModelId("Bambu Lab P1S")).toBe("C12");
    expect(normalizeBambuModelId("X1 Carbon")).toBe("BL-P001");

    const gcodeBytes = new TextEncoder().encode("G28\nG1 X10 Y10 E1.2\n");
    const md5Bytes = new TextEncoder().encode("DEADBEEF");
    const rawZip = zipSync({
      "Metadata/slice_info.config": new TextEncoder().encode(
        '<?xml version="1.0"?><config><plate><metadata key="printer_model_id" value=""/><metadata key="index" value="1"/></plate></config>'
      ),
      "Metadata/plate_1.gcode": gcodeBytes,
      "Metadata/plate_1.gcode.md5": md5Bytes,
    });

    const patched = ensureBambuPrinterModelId(rawZip, "A1 mini");
    const entries = unzipSync(patched);
    const xml = new TextDecoder().decode(entries["Metadata/slice_info.config"]);
    expect(xml).toContain('<metadata key="printer_model_id" value="N1"/>');
    expect(entries["Metadata/plate_1.gcode"]).toEqual(gcodeBytes);
    expect(entries["Metadata/plate_1.gcode.md5"]).toEqual(md5Bytes);

    // Already-populated printer_model_id is left untouched
    const unchanged = ensureBambuPrinterModelId(patched, "C12");
    expect(unchanged).toBe(patched);
  });

  it("submits patched .gcode.3mf and options to bambu-api POST /v1/printers/{sn}/cloud-print", async () => {
    const rawZip = zipSync({
      "Metadata/slice_info.config": new TextEncoder().encode(
        '<?xml version="1.0"?><config><plate><metadata key="printer_model_id" value=""/></plate></config>'
      ),
      "Metadata/plate_1.gcode": new TextEncoder().encode("G28\n"),
    });
    const expectedPatched = ensureBambuPrinterModelId(rawZip, "N1");

    let capturedUrl = "";
    let capturedMethod = "";
    let capturedAuth = "";
    let capturedForm: FormData | null = null;

    const mockFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      capturedUrl = String(input);
      capturedMethod = (init?.method || "GET").toUpperCase();
      const hdrs = (init?.headers || {}) as Record<string, string>;
      capturedAuth = hdrs["Authorization"] || hdrs["authorization"] || "";
      capturedForm = init?.body instanceof FormData ? init.body : null;
      return new Response(
        JSON.stringify({
          ok: true,
          serial: "0300CA631305524",
          taskId: "998877",
          jobId: "998877",
          projectId: "1146260287",
          profileId: "1135130549",
          pluginVersion: "02.08.04.60",
          result: "success",
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    });

    vi.stubGlobal("fetch", mockFetch);
    try {
      const res = await sendSlicedPlateToBambuPrinter({
        apiBase: "/bambu-api",
        credential: "bk_test_key",
        serial: "0300CA631305524",
        printerModel: "N1",
        nozzleDiameter: "0.4",
        job3mfBytes: rawZip,
        fileName: "cube.gcode.3mf",
        subtaskName: "Test Cube",
        plateName: "Plate 1",
        bedType: "Textured PEI Plate",
        useAms: true,
        amsMapping: [0, 2],
        bedLeveling: true,
        flowCali: true,
        vibrationCali: false,
        timelapse: false,
        layerInspect: false,
      });

      expect(mockFetch).toHaveBeenCalledTimes(1);
      expect(capturedMethod).toBe("POST");
      expect(capturedUrl).toBe("/bambu-api/v1/printers/0300CA631305524/cloud-print");
      expect(capturedAuth).toBe("Bearer bk_test_key");
      expect(capturedForm).not.toBeNull();

      const filePart = capturedForm!.get("file") as Blob | null;
      expect(filePart).not.toBeNull();
      const uploadedBytes = new Uint8Array(await filePart!.arrayBuffer());
      expect(md5Hex(uploadedBytes)).toBe(md5Hex(expectedPatched));

      const optsJson = JSON.parse(String(capturedForm!.get("options")));
      expect(optsJson).toEqual({
        fileName: "cube.gcode.3mf",
        title: "Test Cube",
        taskName: "Test Cube",
        plateIndex: 1,
        bedType: "textured_plate",
        useAms: true,
        amsMapping: [0, 2],
        bedLeveling: true,
        flowCali: true,
        vibrationCali: false,
        layerInspect: false,
        timelapse: false,
      });

      expect(res).toMatchObject({
        taskId: "998877",
        projectId: "1146260287",
        profileId: "1135130549",
        result: "success",
      });
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("device drivers", () => {
  it("maps a Bambu report to Studio's fan percent, paused stage, error code and supported options", () => {
    const snap = parseBambuStatus(
      {
        print: {
          gcode_state: "RUNNING",
          stg_cur: 16,
          cooling_fan_speed: "10",
          big_fan1_speed: "15",
          chamber_temper: 5,
          print_error: 0x0300400c,
          // auto recovery (bit 4) on; tangle supported (bit 19) and on (bit 20); sound unsupported (bit 18 off)
          home_flag: (1 << 4) | (1 << 19) | (1 << 20) | (1 << 17),
          subtask_name: "Bracket",
          mc_percent: 40,
          mc_remaining_time: 12,
          lights_report: [{ node: "chamber_light", mode: "on" }],
        },
      },
      "C11",
      true,
      null
    );
    expect(snap.state).toBe("paused");
    expect(snap.stateText).toBe("Paused by the user");
    expect(snap.fans.map((f) => [f.id, f.percent])).toEqual([["part", 60], ["aux", 100], ["chamber", null]]);
    expect(snap.heaters.map((h) => h.id)).toEqual(["nozzle", "bed"]);
    expect(snap.alerts[0]).toEqual({ message: "Print error 0300-400C", clearable: true });
    expect(snap.options?.map((o) => [o.id, o.on])).toEqual([["auto_recovery", true], ["filament_tangle_detect", true]]);
    expect(snap.lights).toEqual([{ id: "chamber", label: "Chamber light", on: true }]);
    expect(snap.job?.remainingS).toBe(720);
  });

  it("maps Klipper objects to controls and estimates remaining time", () => {
    const objects = ["extruder", "heater_bed", "heater_fan hotend", "fan_generic exhaust", "output_pin caselight"];
    const snap = parseMoonrakerStatus(
      {
        webhooks: { state: "ready" },
        print_stats: { state: "printing", filename: "a.gcode", print_duration: 100, info: { current_layer: 3, total_layer: 9 } },
        virtual_sdcard: { progress: 0.25 },
        extruder: { temperature: 200, target: 210 },
        heater_bed: { temperature: 60, target: 60 },
        "heater_fan hotend": { speed: 1 },
        "fan_generic exhaust": { speed: 0.5 },
        "output_pin caselight": { value: 0.4 },
      },
      objects,
      null
    );
    expect(snap.state).toBe("printing");
    expect(snap.job).toMatchObject({ progress: 25, remainingS: 300, layer: 3, totalLayers: 9 });
    expect(snap.fans.map((f) => [f.label, f.percent, f.settable])).toEqual([["Hotend", 100, false], ["Exhaust", 50, true]]);
    expect(snap.lights).toEqual([{ id: "output_pin caselight", label: "Caselight", on: true }]);

    const down = parseMoonrakerStatus({ webhooks: { state: "shutdown", state_message: "MCU lost" }, print_stats: { state: "printing" } }, [], null);
    expect(down.state).toBe("error");
    expect(down.alerts[0].message).toBe("MCU lost");
  });

  it("answers a PrusaLink digest challenge relayed by the printer proxy", async () => {
    const h = (s: string) => md5Hex(new TextEncoder().encode(s));
    const auths: (string | null)[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init: RequestInit) => {
        const auth = (init.headers as Record<string, string>).Authorization ?? null;
        auths.push(auth);
        if (!auth) {
          return new Response("no", { status: 401, headers: { "X-WWW-Authenticate": 'Digest realm="Printer API", nonce="abc123", qop="auth"' } });
        }
        return new Response(JSON.stringify({ printer: { state: "IDLE" } }), { status: 200 });
      })
    );
    try {
      const client = new HostClient("http://10.0.0.5", true, { username: "maker", password: "secret" });
      expect(await client.json("/api/v1/status?x=1")).toEqual({ printer: { state: "IDLE" } });
      const f = Object.fromEntries([...auths[1]!.matchAll(/(\w+)="?([^",]*)"?/g)].map((m) => [m[1], m[2]]));
      const expected = h(`${h("maker:Printer API:secret")}:abc123:${f.nc}:${f.cnonce}:auth:${h("GET:/api/v1/status?x=1")}`);
      expect(f.uri).toBe("/api/v1/status?x=1");
      expect(f.response).toBe(expected);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
