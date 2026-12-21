import path from "node:path";
import { createOrcaForwarder } from "@lordbagel42/orca-react/forward";

// The host app's server: it serves the built page and forwards /orca/* to the Orca API with its key.
// The key stays here; the browser never sees it.
const apiKey = process.env.ORCA_API_KEY;
if (!apiKey) throw new Error("Set ORCA_API_KEY to this app's Orca API key");

const forward = createOrcaForwarder({
  target: process.env.ORCA_API_URL ?? "https://orca.hackclub.dev",
  apiKey,
  prefix: "/orca",
});

const dist = path.join(import.meta.dir, "dist");

const server = Bun.serve({
  hostname: process.env.HOST ?? "127.0.0.1",
  port: Number(process.env.PORT ?? 3000),
  // Slices can take longer than Bun's 10 s default.
  idleTimeout: 255,
  async fetch(request) {
    const { pathname } = new URL(request.url);
    if (pathname === "/orca" || pathname.startsWith("/orca/")) return forward(request);

    const file = Bun.file(path.join(dist, pathname));
    if (pathname !== "/" && path.join(dist, pathname).startsWith(dist + path.sep) && (await file.exists())) {
      return new Response(file);
    }
    return new Response(Bun.file(path.join(dist, "index.html")));
  },
});

console.log(`Embed example on ${server.url}`);
