import { md5Hex } from "../bambuApi";

/**
 * HTTP access to a LAN printer host. When the page is served by the local
 * Orca Cloud dev or preview server, requests go through its `/printer-proxy`
 * route, which avoids CORS and mixed-content blocks. Otherwise the browser
 * calls the host directly, which needs the host to allow this origin (CORS)
 * and, from an HTTPS page, an HTTPS host.
 */

export const PRINTER_PROXY_PREFIX = "/printer-proxy";

let proxyProbe: Promise<boolean> | null = null;

export function detectPrinterProxy(): Promise<boolean> {
  if (!proxyProbe) {
    proxyProbe = fetch(`${PRINTER_PROXY_PREFIX}/`, { headers: { Accept: "application/json" } })
      .then(async (r) => r.ok && (await r.json().catch(() => null))?.printerProxy === true)
      .catch(() => false);
  }
  return proxyProbe;
}

export function normalizeHostUrl(raw: string): string {
  let s = raw.trim();
  if (!s) return "";
  if (!/^https?:\/\//i.test(s)) s = `http://${s}`;
  try {
    const u = new URL(s);
    return `${u.protocol}//${u.host}${u.pathname.replace(/\/+$/, "")}`;
  } catch {
    return "";
  }
}

export interface HostAuth {
  apiKey?: string;
  username?: string;
  password?: string;
}

export interface HostRequestInit {
  method?: string;
  headers?: Record<string, string>;
  body?: BodyInit | null;
  json?: unknown;
}

export class HostError extends Error {
  status: number;
  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

function digestHeader(
  challenge: string,
  method: string,
  uri: string,
  user: string,
  pass: string,
  nc: number
): string | null {
  if (!/^Digest\s/i.test(challenge)) return null;
  const fields: Record<string, string> = {};
  for (const m of challenge.matchAll(/(\w+)=(?:"([^"]*)"|([^,\s]*))/g)) fields[m[1].toLowerCase()] = m[2] ?? m[3];
  const enc = (s: string) => md5Hex(new TextEncoder().encode(s));
  const realm = fields.realm || "";
  const nonce = fields.nonce || "";
  const qop = (fields.qop || "").split(",").map((q) => q.trim()).includes("auth") ? "auth" : "";
  const ha1 = enc(`${user}:${realm}:${pass}`);
  const ha2 = enc(`${method}:${uri}`);
  const ncHex = nc.toString(16).padStart(8, "0");
  const cnonce = Math.random().toString(16).slice(2, 18);
  const response = qop ? enc(`${ha1}:${nonce}:${ncHex}:${cnonce}:${qop}:${ha2}`) : enc(`${ha1}:${nonce}:${ha2}`);
  const parts = [
    `username="${user}"`,
    `realm="${realm}"`,
    `nonce="${nonce}"`,
    `uri="${uri}"`,
    `response="${response}"`,
  ];
  if (fields.opaque) parts.push(`opaque="${fields.opaque}"`);
  if (fields.algorithm) parts.push(`algorithm=${fields.algorithm}`);
  if (qop) parts.push(`qop=${qop}`, `nc=${ncHex}`, `cnonce="${cnonce}"`);
  return `Digest ${parts.join(", ")}`;
}

export class HostClient {
  readonly base: string;
  private viaProxy: boolean;
  private auth: HostAuth;
  private digestChallenge: string | null = null;
  private digestCount = 0;
  /** Extra headers every request carries, e.g. a Duet session key. */
  extraHeaders: Record<string, string> = {};

  constructor(base: string, viaProxy: boolean, auth: HostAuth = {}) {
    this.base = normalizeHostUrl(base);
    this.viaProxy = viaProxy;
    this.auth = auth;
  }

  /** Browser-usable URL for a host path (for <img src> and links). */
  url(path: string): string {
    const p = path.startsWith("/") ? path : `/${path}`;
    if (/^https?:\/\//i.test(path)) {
      if (!this.viaProxy) return path;
      const u = new URL(path);
      return `${PRINTER_PROXY_PREFIX}/${encodeURIComponent(u.origin)}${u.pathname}${u.search}`;
    }
    return this.viaProxy ? `${PRINTER_PROXY_PREFIX}/${encodeURIComponent(this.base)}${p}` : `${this.base}${p}`;
  }

  async request(path: string, init: HostRequestInit = {}): Promise<Response> {
    const method = init.method || "GET";
    const headers: Record<string, string> = { ...this.extraHeaders, ...(init.headers || {}) };
    let body = init.body ?? null;
    if (init.json !== undefined) {
      headers["Content-Type"] = "application/json";
      body = JSON.stringify(init.json);
    }
    if (this.auth.apiKey) headers["X-Api-Key"] = this.auth.apiKey;

    const send = async () => {
      const h = { ...headers };
      if (this.digestChallenge && this.auth.password) {
        const uri = new URL(this.base).pathname.replace(/\/$/, "") + path;
        const d = digestHeader(this.digestChallenge, method, uri, this.auth.username || "maker", this.auth.password, ++this.digestCount);
        if (d) h.Authorization = d;
      }
      try {
        return await fetch(this.url(path), { method, headers: h, body });
      } catch (err) {
        const pageIsHttps = typeof location !== "undefined" && location.protocol === "https:";
        const hint = this.viaProxy
          ? "The local printer proxy could not reach it."
          : pageIsHttps && this.base.startsWith("http:")
            ? "This page is HTTPS, so the browser blocks plain-HTTP printers. Run Orca Cloud locally (pnpm web:dev) to use its printer proxy."
            : "The browser could not reach it. Allow this origin in the printer's CORS settings, or run Orca Cloud locally to use its printer proxy.";
        throw new HostError(`Cannot reach ${this.base}. ${hint} (${err instanceof Error ? err.message : String(err)})`, 0);
      }
    };

    let resp = await send();
    if (resp.status === 401 && this.auth.password) {
      const challenge = resp.headers.get("X-WWW-Authenticate") || resp.headers.get("WWW-Authenticate");
      if (challenge && /^Digest\s/i.test(challenge)) {
        const stale = this.digestChallenge !== null;
        this.digestChallenge = challenge;
        this.digestCount = 0;
        resp = await send();
        if (resp.status === 401 && stale) resp = await send();
      }
    }
    if (!resp.ok) {
      const text = await resp.text().catch(() => "");
      let msg = text;
      try {
        const j = JSON.parse(text);
        msg = j?.error?.message || j?.error || j?.message || j?.title || text;
      } catch {
        // plain text error
      }
      if (resp.status === 401 || resp.status === 403) msg = `Authentication failed${msg ? `: ${String(msg).slice(0, 160)}` : ""}`;
      throw new HostError(`${resp.status} ${String(msg || resp.statusText).slice(0, 300)}`, resp.status);
    }
    return resp;
  }

  async json<T = unknown>(path: string, init: HostRequestInit = {}): Promise<T> {
    const resp = await this.request(path, { ...init, headers: { Accept: "application/json", ...(init.headers || {}) } });
    const text = await resp.text();
    return (text ? JSON.parse(text) : null) as T;
  }
}
