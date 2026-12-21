// Bounded OrcaSlicer 2.5.0 HTTP service (v1 + v2 + 3MF + native mesh ops) on Bun.

import { chmodSync, rmSync } from "node:fs";
import { handle } from "./app.ts";
import { API_VERSION, AUTH_REQUIRED, CATALOG, HTTP_BIND, OPEN_WEB_API, SOCKET } from "./config.ts";
import { startWorker } from "./slicer.ts";
import { recover } from "./store.ts";

await recover();
startWorker();

const auth = AUTH_REQUIRED ? "required" : "none";
const common = {
  // server.py let each connection sit idle for 60 s; request bodies have their own deadlines.
  idleTimeout: 60,
  // Bodies are bounded by each route's Content-Length check, not by Bun.
  maxRequestBodySize: Number.MAX_SAFE_INTEGER,
  fetch(req: Request, server: Bun.Server<undefined>) {
    // Mesh utilities run OrcaSlicer for up to 90 s while the client waits without sending.
    server.timeout(req, 0);
    return handle(req, OPEN_WEB_API);
  },
};

if (HTTP_BIND) {
  const at = HTTP_BIND.lastIndexOf(":");
  const host = (at === -1 ? "" : HTTP_BIND.slice(0, at)) || "127.0.0.1";
  const portStr = at === -1 ? HTTP_BIND : HTTP_BIND.slice(at + 1);
  const port = Number.parseInt(portStr || "8080", 10);
  Bun.serve({ ...common, hostname: host, port });
  console.log(
    `OrcaSlicer 2.5.0 API v${API_VERSION} ready on http://${host}:${port} (auth=${auth}, profiles=${CATALOG.profiles.size})`,
  );
} else {
  rmSync(SOCKET, { force: true });
  Bun.serve({ ...common, unix: SOCKET });
  chmodSync(SOCKET, 0o666);
  console.log(`OrcaSlicer 2.5.0 API v${API_VERSION} ready on Unix socket ${SOCKET} (auth=${auth}, profiles=${CATALOG.profiles.size})`);
}
