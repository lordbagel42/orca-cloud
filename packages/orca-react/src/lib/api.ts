import type {
  BackendHealth,
  BedType,
  CompatibleProfilesResponse,
  MachineModelInfo,
  OrcaSettingsMap,
  ProfileRef,
  ProfileSummary,
  SliceJobRecord,
  VendorSummary,
} from "../types";

export interface OrcaApiOptions {
  /** Where the slicing API is mounted, such as "/orca" for an app's own forwarding route. */
  baseUrl: string;
  /** Replaces the global fetch for API requests, such as to add credentials. */
  fetch?: typeof fetch;
  /** Extra headers sent with every API request. */
  headers?: Record<string, string> | (() => Record<string, string>);
}

const DIRECT_UPLOAD_BYTES = 4 * 1024 * 1024;

export interface NativeSettingsCatalog {
  settings: Record<string, { classification: string; native_default: string | string[] | null }>;
  limitations: string[];
}

export interface SliceConfigurationPayload {
  printer: { profile: ProfileRef; overrides?: OrcaSettingsMap };
  process: { profile: ProfileRef; overrides?: OrcaSettingsMap };
  filament?: { profile: ProfileRef; overrides?: OrcaSettingsMap };
  filaments?: Array<{ profile: ProfileRef; overrides?: OrcaSettingsMap }>;
  bed_type: BedType;
  placement?: "arrange" | "preserve_xy";
}

export interface StagedMeshResult {
  mesh_id: string;
  format: "stl";
  size_bytes: number;
  dimensions_mm: [number, number, number];
  deduplicated: boolean;
}

export interface StagedSliceObjectSpec {
  mesh_id: string;
  name: string;
  position: [number, number, number];
  rotation: [number, number, number];
  scale: [number, number, number];
  filament_index: number;
  overrides?: OrcaSettingsMap;
}

/** A client for one slicing API. Each workspace makes its own, so several can share a page. */
export function createOrcaApi(options: OrcaApiOptions) {
  const doFetch: typeof fetch = options.fetch ?? ((input, init) => fetch(input, init));
  let cachedSettingsCatalog: NativeSettingsCatalog | null = null;

  function buildHeaders(extra?: Record<string, string>): HeadersInit {
    const base = typeof options.headers === "function" ? options.headers() : options.headers;
    return { ...(base || {}), ...(extra || {}) };
  }

  function urlFor(path: string): string {
    const base = options.baseUrl.replace(/\/+$/, "");
    return `${base}${path.startsWith("/") ? path : `/${path}`}`;
  }

  const inFlightGets = new Map<string, Promise<unknown>>();

  async function fetchJson<T>(path: string, init?: RequestInit): Promise<T> {
    const method = (init?.method || "GET").toUpperCase();
    const fullUrl = urlFor(path);
    const canDedupe = method === "GET" && !init?.signal && !init?.body;
    if (canDedupe) {
      const existing = inFlightGets.get(fullUrl);
      if (existing) return existing as Promise<T>;
    }

    const run = (async () => {
      const resp = await doFetch(fullUrl, {
        ...init,
        headers: buildHeaders(init?.headers as Record<string, string> | undefined),
      });
      const text = await resp.text();
      let data: unknown = null;
      try {
        data = text ? JSON.parse(text) : null;
      } catch {
        data = { error: text || `HTTP ${resp.status}` };
      }
      if (!resp.ok) {
        const errObj = data as { error?: string; issues?: Array<{ message: string; field?: string }> } | null;
        const detail = errObj?.issues?.length
          ? `${errObj.error || "Validation error"}: ${errObj.issues.map((i) => i.message).join("; ")}`
          : errObj?.error || `Request failed (${resp.status})`;
        throw new Error(detail);
      }
      return data as T;
    })();

    if (canDedupe) {
      inFlightGets.set(fullUrl, run);
      run
        .finally(() => {
          if (inFlightGets.get(fullUrl) === run) inFlightGets.delete(fullUrl);
        })
        .catch(() => {});
    }
    return run;
  }

  /**
   * Hosts such as Vercel reject request bodies over 4.5 MB, so larger models go straight to the
   * backend's Blob store and the request names the upload in its query. Backends without shared
   * storage (local runs) answer 404 to `/v2/uploads`, and the model goes in the body as before.
   */
  async function withModel(
    path: string,
    bytes: Uint8Array,
    contentType: string
  ): Promise<{ path: string; body?: Blob }> {
    const body = new Blob([bytes.buffer as ArrayBuffer], { type: contentType });
    if (bytes.byteLength > DIRECT_UPLOAD_BYTES) {
      const slotResp = await doFetch(urlFor("/v2/uploads"), { method: "POST", headers: buildHeaders() });
      if (slotResp.status === 201) {
        const slot = (await slotResp.json()) as {
          id: string;
          upload_url: string;
          method: string;
          headers: Record<string, string>;
        };
        const uploaded = await fetch(slot.upload_url, {
          method: slot.method,
          headers: { ...slot.headers, "x-content-type": contentType },
          body,
        });
        if (!uploaded.ok) throw new Error(`Model upload failed (${uploaded.status})`);
        return { path: `${path}${path.includes("?") ? "&" : "?"}upload=${slot.id}` };
      }
    }
    return { path, body };
  }

  async function getHealth(): Promise<BackendHealth> {
    return fetchJson<BackendHealth>("/healthz");
  }

  async function getVendors(): Promise<{ vendors: VendorSummary[] }> {
    return fetchJson<{ vendors: VendorSummary[] }>("/v2/profiles/vendors");
  }

  async function searchProfiles(params: {
    kind?: "machine" | "process" | "filament";
    vendor?: string;
    q?: string;
    instantiable?: boolean;
    offset?: number;
    limit?: number;
  }): Promise<{ profiles: ProfileSummary[]; total: number; offset: number; limit: number }> {
    const qs = new URLSearchParams();
    if (params.kind) qs.set("kind", params.kind);
    if (params.vendor) qs.set("vendor", params.vendor);
    if (params.q) qs.set("q", params.q);
    if (params.instantiable !== undefined) qs.set("instantiable", String(params.instantiable));
    if (params.offset !== undefined) qs.set("offset", String(params.offset));
    if (params.limit !== undefined) qs.set("limit", String(params.limit));
    return fetchJson(`/v2/profiles?${qs.toString()}`);
  }

  async function getProfileDetail(params: {
    vendor: string;
    kind: "machine" | "process" | "filament";
    name: string;
  }): Promise<{
    vendor: string;
    kind: string;
    name: string;
    settings: OrcaSettingsMap;
    build_volume_mm?: [number, number, number];
    printable_area_polygon?: [number, number][];
    bed_exclude_area_polygon?: [number, number][];
    machine_model?: MachineModelInfo;
  }> {
    const qs = new URLSearchParams({
      vendor: params.vendor,
      kind: params.kind,
      name: params.name,
    });
    return fetchJson(`/v2/profiles/detail?${qs.toString()}`);
  }

  async function getCompatibleProfiles(params: {
    vendor: string;
    machine: string;
  }): Promise<CompatibleProfilesResponse> {
    const qs = new URLSearchParams({
      vendor: params.vendor,
      machine: params.machine,
    });
    return fetchJson<CompatibleProfilesResponse>(`/v2/profiles/compatible?${qs.toString()}`);
  }

  async function getNativeSettingsCatalog(): Promise<NativeSettingsCatalog> {
    if (cachedSettingsCatalog) return cachedSettingsCatalog;
    const res = await fetchJson<NativeSettingsCatalog>("/v2/settings");
    cachedSettingsCatalog = res;
    return res;
  }

  async function createConfiguration(
    payload: SliceConfigurationPayload
  ): Promise<{ id: string; build_volume_mm: [number, number, number]; resolved: Record<string, OrcaSettingsMap> }> {
    return fetchJson("/v2/configurations", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
  }

  async function stageMeshSTL(stlBytes: Uint8Array): Promise<StagedMeshResult> {
    const staged = await withModel("/v2/meshes", stlBytes, "model/stl");
    return fetchJson<StagedMeshResult>(staged.path, {
      method: "POST",
      headers: { "Content-Type": "model/stl" },
      body: staged.body,
    });
  }

  /**
   * Submit a zero-upload slice job referencing meshes already pre-staged via `/v2/meshes`.
   * Returns `null` if the server reports 404 (cache evicted / restarted) so callers can fall back seamlessly.
   */
  async function submitStagedSliceJob(
    configurationId: string,
    objects: StagedSliceObjectSpec[]
  ): Promise<SliceJobRecord | null> {
    const resp = await doFetch(urlFor(`/v2/jobs?configuration=${encodeURIComponent(configurationId)}`), {
      method: "POST",
      headers: buildHeaders({ "Content-Type": "application/json" }),
      body: JSON.stringify({ objects }),
    });
    if (resp.status === 404) {
      return null;
    }
    const text = await resp.text();
    let data: unknown = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = { error: text || `HTTP ${resp.status}` };
    }
    if (!resp.ok) {
      const errObj = data as { error?: string } | null;
      throw new Error(errObj?.error || `Request failed (${resp.status})`);
    }
    return data as SliceJobRecord;
  }

  async function submitSliceJob(
    configurationId: string,
    payloadBytes: Uint8Array,
    format: "stl" | "3mf"
  ): Promise<SliceJobRecord> {
    const contentType = format === "3mf" ? "model/3mf" : "model/stl";
    const { path, body } = await withModel(
      `/v2/jobs?configuration=${encodeURIComponent(configurationId)}`,
      payloadBytes,
      contentType
    );
    return fetchJson<SliceJobRecord>(path, {
      method: "POST",
      headers: { "Content-Type": contentType },
      body,
    });
  }

  /** Fetches a printer bed or hotend file the API serves under /v2/assets. */
  async function getAsset(path: string): Promise<Response> {
    return doFetch(urlFor(path), { headers: buildHeaders() });
  }

  async function getJob(jobId: string): Promise<SliceJobRecord> {
    return fetchJson<SliceJobRecord>(`/v1/jobs/${encodeURIComponent(jobId)}`);
  }

  async function downloadGcode(jobId: string, plate = 1): Promise<string> {
    const resp = await doFetch(urlFor(`/v1/jobs/${encodeURIComponent(jobId)}/gcode?plate=${plate}`), {
      headers: buildHeaders(),
    });
    if (!resp.ok) {
      throw new Error(`Failed to download G-code (${resp.status})`);
    }
    return resp.text();
  }

  async function download3mf(jobId: string): Promise<Blob> {
    const resp = await doFetch(urlFor(`/v1/jobs/${encodeURIComponent(jobId)}/3mf`), {
      headers: buildHeaders(),
    });
    if (!resp.ok) {
      throw new Error(`Failed to download 3MF (${resp.status})`);
    }
    return resp.blob();
  }

  async function nativeMeshRepair(stlBytes: Uint8Array): Promise<Uint8Array> {
    const { path, body } = await withModel("/v2/mesh/repair", stlBytes, "model/stl");
    const resp = await doFetch(urlFor(path), {
      method: "POST",
      headers: buildHeaders({ "Content-Type": "model/stl" }),
      body,
    });
    if (!resp.ok) {
      const err = await resp.json().catch(() => ({ error: `HTTP ${resp.status}` }));
      throw new Error(err.error || "Mesh repair failed");
    }
    return new Uint8Array(await resp.arrayBuffer());
  }

  async function nativeMeshAutoOrient(stlBytes: Uint8Array): Promise<Uint8Array> {
    const { path, body } = await withModel("/v2/mesh/auto-orient", stlBytes, "model/stl");
    const resp = await doFetch(urlFor(path), {
      method: "POST",
      headers: buildHeaders({ "Content-Type": "model/stl" }),
      body,
    });
    if (!resp.ok) {
      const err = await resp.json().catch(() => ({ error: `HTTP ${resp.status}` }));
      throw new Error(err.error || "Auto-orient failed");
    }
    return new Uint8Array(await resp.arrayBuffer());
  }

  return {
    url: urlFor,
    getHealth,
    getVendors,
    searchProfiles,
    getProfileDetail,
    getCompatibleProfiles,
    getNativeSettingsCatalog,
    createConfiguration,
    stageMeshSTL,
    submitStagedSliceJob,
    submitSliceJob,
    getAsset,
    getJob,
    downloadGcode,
    download3mf,
    nativeMeshRepair,
    nativeMeshAutoOrient,
  };
}

export type OrcaApi = ReturnType<typeof createOrcaApi>;
