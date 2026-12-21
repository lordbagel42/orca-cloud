// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { OrcaSlicer, type OrcaSlicerProps } from "./index";
import { A1M, CANTILEVER, fakeBackend, GCODE } from "./test/fakeBackend";

// jsdom has no WebGL; the viewport is not what these tests are about.
vi.mock("./components/Viewport3D", () => ({ Viewport3D: () => null }));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let host: HTMLElement | null = null;

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = null;
  host = null;
});

function mount(...instances: Array<Omit<OrcaSlicerProps, "persistence">>) {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  act(() =>
    root!.render(
      <>
        {instances.map((props, i) => (
          <div key={i} data-instance={i}>
            <OrcaSlicer persistence={false} {...props} />
          </div>
        ))}
      </>
    )
  );
  return [...host.querySelectorAll<HTMLElement>("[data-instance]")];
}

function buttons(el: HTMLElement): HTMLButtonElement[] {
  return [...el.querySelectorAll("button")];
}

function button(el: HTMLElement, name: string | RegExp): HTMLButtonElement {
  const found = buttons(el).find((b) =>
    typeof name === "string" ? b.textContent?.trim() === name || b.getAttribute("aria-label") === name : name.test(b.textContent ?? "")
  );
  if (!found) throw new Error(`No button ${name}`);
  return found;
}

function click(el: HTMLElement) {
  act(() => el.click());
}

// Session updates arrive asynchronously, so waits run inside act().
function waitFor(check: () => void) {
  return act(() => vi.waitFor(check));
}

function tabLabels(el: HTMLElement): string[] {
  return [...el.querySelectorAll(".workspace-tabs button")].map((b) => b.textContent?.trim() ?? "");
}

const exportLike = /export|download|save project|\.gcode|\.3mf|\.stl/i;

describe("<OrcaSlicer>", () => {
  it("leaves out disabled tabs, exports, plates and settings, and slices with locked settings", async () => {
    const backend = fakeBackend("/orca");
    const onSliced = vi.fn();
    const [el] = mount({
      api: { baseUrl: "/orca", fetch: backend.fetchImpl },
      features: { tabs: ["prepare", "preview"], export: false, multiPlate: false, backendSettings: false },
      profiles: { printers: [{ vendor: "BBL", name: A1M }], lockPrinter: true },
      settings: { visible: ["layer_height", "sparse_infill_density", "enable_support"], locked: { sparse_infill_density: "15%" } },
      onSliced,
    });

    expect(tabLabels(el)).toEqual(["Prepare", "Preview"]);
    await waitFor(() => expect(el.textContent).toContain("Orca 2.5.0"));

    // Only the three settings, without the category tabs or the native settings editor; the locked one is read-only.
    const rows = [...el.querySelectorAll(".settings-scroll .field-row")];
    expect(rows.map((r) => r.querySelector(".field-label-text")?.textContent)).toEqual([
      "Layer height",
      "Sparse infill density",
      "Enable support",
    ]);
    expect(el.querySelector(".setting-tabs")).toBeNull();
    expect(el.querySelector('[aria-label="All native settings"]')).toBeNull();
    expect(el.querySelector<HTMLInputElement>('input[aria-label="Sparse infill density"]')?.disabled).toBe(true);

    // The printer cannot be changed or edited, and there is no engine endpoint popover or plate management.
    expect(el.querySelector('[aria-label="Edit printer settings"]')).toBeNull();
    expect(buttons(el).some((b) => b.textContent?.trim() === "P1S")).toBe(false);
    expect(el.querySelector('[aria-label="Printer"]')?.textContent).toContain(A1M);
    expect(el.querySelector('[title="Slicing engine status & endpoint"]')).toBeNull();
    expect(el.querySelector('[aria-label="Add new plate"]')).toBeNull();

    click(button(el, /Load Test Boat/));
    await act(async () => {
      button(el, /Slice/).click();
    });
    await waitFor(() => expect(onSliced).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(el.querySelector(".workspace-tab.active")?.textContent).toContain("Preview"));

    const result = onSliced.mock.calls[0][0];
    expect(result.stats).toMatchObject({ printTimeLabel: "33m 5s", filamentGrams: 8.03, layers: 3, sizeMm: [53, 22, 39.05] }); // The chimney tops out at 34.3 + 9.5 / 2.
    expect(result.warnings).toEqual([CANTILEVER]);
    expect(await result.getGcode()).toBe(GCODE);
    expect(backend.calls.every((c) => c.split(" ")[1].startsWith("/orca/"))).toBe(true);
    const config = backend.bodies.get("POST /v2/configurations") as { process: { overrides?: Record<string, unknown> } };
    expect(config.process.overrides).toMatchObject({ sparse_infill_density: "15%" });

    // With a slice ready and its stats on screen, nothing anywhere offers a download or export.
    expect(el.querySelector(".preview-hud")?.textContent).toContain("33m 5s");
    click(button(el, "File menu"));
    expect(buttons(el).filter((b) => exportLike.test(b.textContent ?? "")).map((b) => b.textContent)).toEqual([]);
  });

  it("keeps two instances apart, including their keyboard shortcuts", async () => {
    const [a, b] = mount(
      { api: { baseUrl: "/api", fetch: fakeBackend().fetchImpl } },
      { api: { baseUrl: "/api", fetch: fakeBackend().fetchImpl } }
    );
    expect(tabLabels(a)).toEqual(["Prepare", "Preview", "Calibration"]);

    click(button(a, /Load Test Boat/));
    expect(a.querySelector(".plate-meta-tris")?.textContent).toMatch(/^1 obj/);
    expect(b.querySelector(".plate-meta-tris")?.textContent).toMatch(/^0 obj/);

    // The host's own shortcuts listen on the document.
    const hostKeys = vi.fn();
    document.addEventListener("keydown", hostKeys);

    // With two instances, a key typed on the page body belongs to neither.
    act(() => {
      document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "?", bubbles: true }));
    });
    expect(document.querySelectorAll('[aria-label="Keyboard Shortcuts"]')).toHaveLength(0);

    // Typed inside B, it only opens B's shortcuts dialog.
    const rootB = b.querySelector<HTMLElement>(".orca-slicer")!;
    act(() => {
      rootB.focus();
      rootB.dispatchEvent(new KeyboardEvent("keydown", { key: "?", bubbles: true }));
    });
    expect(b.querySelector('[aria-label="Keyboard Shortcuts"]')).not.toBeNull();
    expect(a.querySelector('[aria-label="Keyboard Shortcuts"]')).toBeNull();

    // With both dialogs open, Escape inside B closes only B's dialog.
    const rootA = a.querySelector<HTMLElement>(".orca-slicer")!;
    act(() => {
      rootA.focus();
      rootA.dispatchEvent(new KeyboardEvent("keydown", { key: "?", bubbles: true }));
    });
    expect(a.querySelector('[aria-label="Keyboard Shortcuts"]')).not.toBeNull();
    act(() => {
      rootB.focus();
      rootB.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(b.querySelector('[aria-label="Keyboard Shortcuts"]')).toBeNull();
    expect(a.querySelector('[aria-label="Keyboard Shortcuts"]')).not.toBeNull();

    // Only the key typed on the page body reached the host; keys typed in a slicer stopped there.
    expect(hostKeys).toHaveBeenCalledTimes(1);
    document.removeEventListener("keydown", hostKeys);
  });
});
