import { describe, expect, it } from "vitest";
import { createOrcaApi } from "./api";

function recordingFetch(body: unknown) {
  const calls: Array<{ url: string; headers: Record<string, string> }> = [];
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: String(input), headers: { ...(init?.headers as Record<string, string>) } });
    return new Response(JSON.stringify(body), { status: 200 });
  }) as typeof fetch;
  return { calls, fetchImpl };
}

describe("createOrcaApi", () => {
  it("keeps each client's base URL, headers and caches separate", async () => {
    const a = recordingFetch({ settings: { layer_height: {} }, limitations: [] });
    const b = recordingFetch({ settings: { wall_loops: {} }, limitations: [] });
    const first = createOrcaApi({ baseUrl: "/orca/", fetch: a.fetchImpl, headers: { "X-App": "one" } });
    const second = createOrcaApi({ baseUrl: "https://api.example/v", fetch: b.fetchImpl, headers: () => ({ "X-App": "two" }) });

    const [catA, catB] = await Promise.all([first.getNativeSettingsCatalog(), second.getNativeSettingsCatalog()]);
    await first.getNativeSettingsCatalog();
    await first.getAsset("/v2/assets/BBL/bbl-3dp-A1M.stl");

    expect(Object.keys(catA.settings)).toEqual(["layer_height"]);
    expect(Object.keys(catB.settings)).toEqual(["wall_loops"]);
    expect(a.calls.map((c) => c.url)).toEqual(["/orca/v2/settings", "/orca/v2/assets/BBL/bbl-3dp-A1M.stl"]);
    expect(b.calls.map((c) => c.url)).toEqual(["https://api.example/v/v2/settings"]);
    expect(a.calls.every((c) => c.headers["X-App"] === "one")).toBe(true);
    expect(b.calls[0].headers["X-App"]).toBe("two");
  });
});

describe("createOrcaApi errors", () => {
  it("rejects a failed GET once, without a stray unhandled rejection", async () => {
    const api = createOrcaApi({
      baseUrl: "/orca",
      fetch: (async () => new Response(JSON.stringify({ error: "nope" }), { status: 500 })) as typeof fetch,
    });
    await expect(api.getHealth()).rejects.toThrow("nope");
    await new Promise((r) => setTimeout(r, 0));
  });
});
