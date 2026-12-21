// @vitest-environment jsdom
import { File as NodeFile } from "node:buffer";
import { act } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { mountOrcaSlicer, type OrcaSlicerHandle } from "./standalone";
import { fakeBackend } from "./test/fakeBackend";

vi.mock("./components/Viewport3D", () => ({ Viewport3D: () => null }));
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let handle: OrcaSlicerHandle | null = null;
afterEach(() => {
  act(() => handle?.unmount());
  handle = null;
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
});

// A 10 mm tetrahedron as binary STL.
function tetrahedron(): ArrayBuffer {
  const tris = [
    [[0, 0, 0], [10, 0, 0], [0, 10, 0]],
    [[0, 0, 0], [0, 10, 0], [0, 0, 10]],
    [[0, 0, 0], [0, 0, 10], [10, 0, 0]],
    [[10, 0, 0], [0, 0, 10], [0, 10, 0]],
  ];
  const view = new DataView(new ArrayBuffer(84 + tris.length * 50));
  view.setUint32(80, tris.length, true);
  tris.forEach((tri, i) => tri.flat().forEach((v, j) => view.setFloat32(84 + i * 50 + 12 + j * 4, v, true)));
  return view.buffer;
}

it("mounts without a host React tree, loads a model from a URL and takes prop updates", async () => {
  const modelFetch = vi.fn(async () => new Response(tetrahedron()));
  vi.stubGlobal("fetch", modelFetch);
  // jsdom's File has no arrayBuffer(); browsers and Node's File do.
  vi.stubGlobal("File", NodeFile);
  const el = document.createElement("div");
  document.body.append(el);

  await act(async () => {
    handle = mountOrcaSlicer(el, {
      api: { baseUrl: "/orca", fetch: fakeBackend().fetchImpl },
      persistence: false,
      features: { import: false, primitives: false },
    });
  });
  expect(el.querySelector(".plate-meta-tris")?.textContent).toMatch(/^0 obj/);

  await act(async () => {
    await handle!.importUrl("https://files.example/ships/12/gear%20v2.stl");
  });
  expect(modelFetch).toHaveBeenCalledWith("https://files.example/ships/12/gear%20v2.stl", undefined);
  expect(el.querySelector(".plate-meta-tris")?.textContent).toMatch(/^1 obj · 4 tris/);
  expect(el.textContent).toContain("gear v2");

  act(() => handle!.update({ theme: { accent: "#1f74be" } }));
  expect(el.querySelector<HTMLElement>(".orca-slicer")!.style.getPropertyValue("--accent")).toBe("#1f74be");

  // With import and every export off, the File menu would only offer "New Project", so it is gone.
  expect(el.querySelector('[aria-label="File menu"]')).not.toBeNull();
  act(() => handle!.update({ features: { import: false, primitives: false, export: false } }));
  expect(el.querySelector('[aria-label="File menu"]')).toBeNull();
});
