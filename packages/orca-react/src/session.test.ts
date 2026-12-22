import { afterEach, describe, expect, it, vi } from "vitest";
import { OrcaSession } from "./session";
import { A1M, CONFIG_ID, fakeBackend, GCODE, JOB_ID, MESH_ID, P1S } from "./test/fakeBackend";

describe("OrcaSession", () => {
  let session: OrcaSession | null = null;
  afterEach(() => {
    session?.dispose();
    vi.unstubAllGlobals();
  });

  it("starts a new project's filament with filamentColor, and ignores a color Orca cannot take", () => {
    const { fetchImpl } = fakeBackend();
    const blue = new OrcaSession({ persistence: false, fetch: fetchImpl, filamentColor: "#4aa3e8" });
    expect(blue.getState().filaments[0].color).toBe("#4aa3e8");
    const cssVar = new OrcaSession({ persistence: false, fetch: fetchImpl, filamentColor: "var(--oc-tide)" });
    expect(cssVar.getState().filaments[0].color).toBe("#22c55e");
    blue.dispose();
    cssVar.dispose();
  });

  it("stages a mesh the server rejects once in the background, not in a loop", async () => {
    const { calls, fetchImpl } = fakeBackend();
    const rejecting = (async (input: RequestInfo | URL, init?: RequestInit) =>
      String(input).endsWith("/v2/meshes")
        ? (calls.push("POST /api/v2/meshes"), new Response(JSON.stringify({ error: "Mesh has no volume" }), { status: 422 }))
        : fetchImpl(input, init)) as typeof fetch;
    session = new OrcaSession({ persistence: false, fetch: rejecting });
    const s = session;
    s.start();
    await vi.waitFor(() => expect(s.getState().health?.capabilities?.staged_meshes).toBe(true));

    s.addPrimitive("cube", 20);
    await vi.waitFor(() => expect(s.getState().plates[0].objects[0].meshSyncState).toBe("local"));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(calls.filter((c) => c === "POST /api/v2/meshes")).toHaveLength(1);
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

    // Changing a locked setting makes the slice stale; setting the same value again does not.
    s.setLockedProcessSettings({});
    expect(s.getState().sliceStale).toBe(false);
    s.setLockedProcessSettings({ enable_support: "1" });
    expect(s.getState().sliceStale).toBe(true);

    // So does an edit made while the plate is being sliced.
    const again = s.sliceActivePlate();
    s.updateObject(cube.id, { position: [100, 100, 0] });
    await again;
    expect(s.getState().slicing).toBe(false);
    expect(s.getState().sliceStale).toBe(true);

    // Exports hand back the file instead of downloading it.
    const gcodeFile = s.exportSlicedGcodeFile();
    expect(gcodeFile?.fileName).toBe("Plate_1_Bambu_Lab_P1S_0.4_nozzle.gcode");
    expect(await gcodeFile?.blob.text()).toBe(GCODE);

    expect(renders).toBeGreaterThan(0);
    unsubscribe();
    expect(idb.open).not.toHaveBeenCalled();
  });
});
