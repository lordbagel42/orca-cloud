// Server-side forwarding for host apps: browsers call the host (e.g. /orca/v2/jobs), and the host
// forwards the library's API requests to the Orca API with its own key, which never reaches the
// browser. Works with any standard Request/Response server: Next.js route handlers, SvelteKit,
// Hono, Vercel functions, Bun.serve.
//
//   // app/orca/[...path]/route.ts (Next.js)
//   const forward = createOrcaForwarder({ target: "https://orca.hackclub.dev", apiKey: process.env.ORCA_API_KEY!, prefix: "/orca" });
//   export { forward as GET, forward as POST, forward as DELETE };

export interface OrcaForwarderOptions {
  /** Orca API origin, optionally with a base path, e.g. "https://orca.hackclub.dev". */
  target: string;
  /** The host app's API key, sent as `Authorization: Bearer <apiKey>`. Keep it server-side. */
  apiKey: string;
  /** Path the forwarder is mounted at, e.g. "/orca"; stripped before forwarding. */
  prefix?: string;
  /** fetch used for the upstream request; defaults to the global fetch. */
  fetch?: typeof fetch;
}

// Only the library's API: /healthz, /v1/jobs and below, and /v2/... Anything else answers 404, so
// the host cannot be used to reach other paths with its key.
const ALLOWED_PATH = /^\/(?:healthz|v1\/jobs(?:\/[A-Za-z0-9._-]+)*|v2(?:\/[A-Za-z0-9._-]+)+)$/;
const ALLOWED_METHODS = new Set(["GET", "POST", "DELETE"]);

// Incoming headers that are forwarded; everything else (cookies, Authorization, hop-by-hop,
// Host, Origin, X-Forwarded-*) is dropped.
const REQUEST_HEADERS = ["accept", "accept-language", "content-type", "content-length", "user-agent"];
// Upstream headers that are passed back; Set-Cookie, CORS and hop-by-hop headers are dropped.
const RESPONSE_HEADERS = [
  "content-type",
  "content-length",
  "content-disposition",
  "cache-control",
  "etag",
  "last-modified",
  "retry-after",
  "www-authenticate",
];

function error(status: number, message: string, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify({ error: message }), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...headers },
  });
}

export function createOrcaForwarder(options: OrcaForwarderOptions): (request: Request) => Promise<Response> {
  const target = new URL(options.target);
  const basePath = target.pathname.replace(/\/+$/, "");
  const prefix = (options.prefix ?? "").replace(/\/+$/, "");
  const doFetch = options.fetch ?? fetch;
  if (!options.apiKey) throw new Error("createOrcaForwarder needs an apiKey");

  return async (request: Request): Promise<Response> => {
    const incoming = new URL(request.url);
    let path = incoming.pathname;
    if (prefix) {
      if (path !== prefix && !path.startsWith(`${prefix}/`)) return error(404, "Not found");
      path = path.slice(prefix.length) || "/";
    }
    if (!ALLOWED_PATH.test(path) || path.split("/").some((segment) => segment === "." || segment === "..")) {
      return error(404, "Not found");
    }
    if (!ALLOWED_METHODS.has(request.method)) return error(405, "Method not allowed", { Allow: "GET, POST, DELETE" });

    const url = new URL(target);
    url.pathname = basePath + path;
    url.search = incoming.search;

    const headers = new Headers();
    for (const name of REQUEST_HEADERS) {
      const value = request.headers.get(name);
      if (value !== null) headers.set(name, value);
    }
    headers.set("authorization", `Bearer ${options.apiKey}`);
    // Uncompressed, so Content-Length matches the body passed back.
    headers.set("accept-encoding", "identity");

    const hasBody = request.method === "POST" && request.body !== null;
    let upstream: Response;
    try {
      upstream = await doFetch(url, {
        method: request.method,
        headers,
        body: hasBody ? request.body : undefined,
        redirect: "manual",
        signal: request.signal,
        // Streams the request body instead of buffering it (required by Node's fetch for streams).
        ...(hasBody ? { duplex: "half" } : {}),
      } as RequestInit);
    } catch {
      if (request.signal.aborted) return error(499, "Client closed request");
      return error(502, "Orca API is unreachable");
    }

    const responseHeaders = new Headers();
    for (const name of RESPONSE_HEADERS) {
      const value = upstream.headers.get(name);
      if (value !== null) responseHeaders.set(name, value);
    }
    // fetch decodes compressed bodies, so a compressed length would no longer match.
    if (upstream.headers.has("content-encoding")) responseHeaders.delete("content-length");
    const body = [204, 205, 304].includes(upstream.status) ? null : upstream.body;
    return new Response(body, { status: upstream.status, statusText: upstream.statusText, headers: responseHeaders });
  };
}
