import { createServer, type IncomingMessage, type Server } from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createOrcaForwarder } from "./forward";

const KEY = "orca_host-app-key";

function recorder(response: () => Response = () => Response.json({ ok: true })) {
  const calls: { url: string; init: RequestInit & { headers: Headers } }[] = [];
  const fetchFn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: String(input), init: init as RequestInit & { headers: Headers } });
    return response();
  });
  return { calls, fetchFn: fetchFn as unknown as typeof fetch };
}

describe("createOrcaForwarder", () => {
  it("strips the mount prefix and keeps the query", async () => {
    const { calls, fetchFn } = recorder();
    const forward = createOrcaForwarder({ target: "https://orca.example.dev", apiKey: KEY, prefix: "/orca/", fetch: fetchFn });
    const res = await forward(new Request("https://host.example/orca/v2/profiles?kind=machine&q=A1+mini"));
    expect(res.status).toBe(200);
    expect(calls[0].url).toBe("https://orca.example.dev/v2/profiles?kind=machine&q=A1+mini");
    expect(calls[0].init.method).toBe("GET");

    await forward(new Request("https://host.example/orca/v1/jobs/0123456789abcdef0123456789abcdef/gcode?plate=2"));
    expect(calls[1].url).toBe("https://orca.example.dev/v1/jobs/0123456789abcdef0123456789abcdef/gcode?plate=2");

    // A target with a base path keeps it.
    const based = createOrcaForwarder({ target: "https://example.dev/orca-api/", apiKey: KEY, fetch: fetchFn });
    await based(new Request("https://host.example/healthz"));
    expect(calls[2].url).toBe("https://example.dev/orca-api/healthz");
  });

  it("sends the key and drops cookies, Authorization and hop-by-hop headers", async () => {
    const { calls, fetchFn } = recorder(
      () =>
        new Response("{}", {
          status: 201,
          headers: {
            "Content-Type": "application/json",
            "Content-Length": "2",
            "Cache-Control": "no-store",
            "Set-Cookie": "session=upstream",
            "Access-Control-Allow-Origin": "*",
            Connection: "close",
            "X-Upstream-Internal": "1",
          },
        }),
    );
    const forward = createOrcaForwarder({ target: "https://orca.example.dev", apiKey: KEY, prefix: "/orca", fetch: fetchFn });
    const res = await forward(
      new Request("https://host.example/orca/v2/configurations", {
        method: "POST",
        body: "{}",
        headers: {
          "Content-Type": "application/json",
          Authorization: "Bearer browser-supplied",
          Cookie: "session=secret",
          Connection: "keep-alive",
          "Keep-Alive": "timeout=5",
          "Proxy-Authorization": "Basic x",
          "X-Forwarded-For": "1.2.3.4",
          Accept: "application/json",
        },
      }),
    );
    const sent = calls[0].init.headers;
    expect(sent.get("authorization")).toBe(`Bearer ${KEY}`);
    expect(sent.get("content-type")).toBe("application/json");
    expect(sent.get("accept")).toBe("application/json");
    for (const name of ["cookie", "connection", "keep-alive", "proxy-authorization", "x-forwarded-for", "host"]) {
      expect(sent.has(name)).toBe(false);
    }

    expect(res.status).toBe(201);
    expect(res.headers.get("content-type")).toBe("application/json");
    expect(res.headers.get("cache-control")).toBe("no-store");
    for (const name of ["set-cookie", "access-control-allow-origin", "connection", "x-upstream-internal"]) {
      expect(res.headers.has(name)).toBe(false);
    }
    expect(await res.json()).toEqual({});
  });

  it("forwards only the library's API paths", async () => {
    const { calls, fetchFn } = recorder();
    const forward = createOrcaForwarder({ target: "https://orca.example.dev", apiKey: KEY, prefix: "/orca", fetch: fetchFn });
    for (const path of [
      "/orca/healthz",
      "/orca/v1/jobs",
      "/orca/v1/jobs/0123456789abcdef0123456789abcdef",
      "/orca/v2/jobs",
      "/orca/v2/uploads",
      "/orca/v2/assets/BBL/bbl-3dp-A1M.stl",
    ]) {
      expect((await forward(new Request(`https://host.example${path}`))).status).toBe(200);
    }
    for (const path of [
      "/healthz",
      "/other/v2/jobs",
      "/orcav2/jobs",
      "/orca",
      "/orca/",
      "/orca/openapi.json",
      "/orca/v1/presets",
      "/orca/v1/other",
      "/orca/v2",
      "/orca/v2/",
      "/orca/api/v2/jobs",
      "/orca/v2/%2e%2e/openapi.json",
      "/orca/v2/assets/..%2fsecret",
      "/orca/v2/a%2Fb",
      "/orca//evil.example/v2/jobs",
    ]) {
      const res = await forward(new Request(`https://host.example${path}`));
      expect([path, res.status]).toEqual([path, 404]);
    }
    expect((await forward(new Request("https://host.example/orca/v2/jobs", { method: "PUT", body: "x" }))).status).toBe(405);
    expect(calls).toHaveLength(6);
    expect(calls.every((c) => c.url.startsWith("https://orca.example.dev/"))).toBe(true);
  });

  it("answers 502 when the API is unreachable", async () => {
    const forward = createOrcaForwarder({
      target: "https://orca.example.dev",
      apiKey: KEY,
      fetch: (async () => {
        throw new TypeError("fetch failed");
      }) as typeof fetch,
    });
    const res = await forward(new Request("https://host.example/healthz"));
    expect(res.status).toBe(502);
  });

  describe("streaming through a real HTTP server", () => {
    let server: Server | undefined;
    afterEach(() => server?.close());

    function listen(handler: (req: IncomingMessage, res: import("node:http").ServerResponse) => void): Promise<string> {
      server = createServer(handler);
      return new Promise((resolve) => server!.listen(0, "127.0.0.1", () => resolve(`http://127.0.0.1:${(server!.address() as { port: number }).port}`)));
    }

    it("streams a large request body with its Content-Length, and the response back", async () => {
      const CHUNK = 1024 * 1024;
      const CHUNKS = 24;
      let firstChunkArrived!: () => void;
      const arrived = new Promise<void>((resolve) => (firstChunkArrived = resolve));
      let responseRead!: () => void;
      const read = new Promise<void>((resolve) => (responseRead = resolve));
      const seen: { headers?: IncomingMessage["headers"]; bytes: number } = { bytes: 0 };

      const target = await listen((req, res) => {
        seen.headers = req.headers;
        req.on("data", (chunk: Buffer) => {
          seen.bytes += chunk.length;
          firstChunkArrived();
        });
        req.on("end", async () => {
          res.writeHead(200, { "Content-Type": "text/x.gcode", "Content-Length": String(2 * CHUNK) });
          res.write(Buffer.alloc(CHUNK, 0x41));
          // The rest only after the caller has read from the forwarded response.
          await read;
          res.end(Buffer.alloc(CHUNK, 0x42));
        });
      });

      // The source sends one chunk, then waits until the target has received bytes: a forwarder
      // that buffered the whole body first would never finish.
      let sent = 0;
      const body = new ReadableStream<Uint8Array>({
        async pull(controller) {
          if (sent === 1) await arrived;
          if (sent === CHUNKS) return controller.close();
          controller.enqueue(new Uint8Array(CHUNK).fill(sent));
          sent++;
        },
      });
      const forward = createOrcaForwarder({ target, apiKey: KEY, prefix: "/orca" });
      const res = await forward(
        new Request("https://host.example/orca/v2/meshes", {
          method: "POST",
          body,
          headers: { "Content-Type": "model/stl", "Content-Length": String(CHUNK * CHUNKS) },
          duplex: "half",
        } as RequestInit),
      );
      expect(seen.bytes).toBe(CHUNK * CHUNKS);
      expect(seen.headers!["content-length"]).toBe(String(CHUNK * CHUNKS));
      expect(seen.headers!["transfer-encoding"]).toBeUndefined();
      expect(seen.headers!.authorization).toBe(`Bearer ${KEY}`);

      expect(res.status).toBe(200);
      expect(res.headers.get("content-length")).toBe(String(2 * CHUNK));
      const reader = res.body!.getReader();
      let received = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        received += value.length;
        responseRead();
      }
      expect(received).toBe(2 * CHUNK);
    }, 30_000);
  });
});
