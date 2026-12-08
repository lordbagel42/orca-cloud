import {
  defineApp,
  defineProvider,
  json,
  jsonSchema,
  mutation,
  number,
  object,
  plain,
  query,
  router,
  secrets,
  string,
  type Infer,
  type MutationContext,
  type QueryContext,
} from "apps";
import { SETTING_SECTIONS } from "./sections.js";

// Matches the existing Infisical provider so its managed account can be linked.
const infisical = defineProvider({
  name: "Infisical",
  hosts: ["*.infisical.com"],
  auth: {
    universalAuth: secrets({
      label: "Universal Auth machine identity",
      fields: object({
        clientId: plain(string({ minLength: 1 })),
        clientSecret: string({ minLength: 1 }),
        siteUrl: plain(string()).optional(),
      }),
    }),
  },
});
const requirements = { user: { accounts: { infisical } } };
type Context =
  QueryContext<typeof requirements> | MutationContext<typeof requirements>;
const ORIGIN = "https://orca.bagelindustries.com";
const PROJECT = "923d970a-8e38-48f5-8c38-e7197c1ce36c";

// One Infisical login per tool call, however many backend requests it makes.
const apiKeys = new WeakMap<Context, Promise<string>>();
function apiKey(ctx: Context): Promise<string> {
  let key = apiKeys.get(ctx);
  if (!key) {
    key = fetchApiKey(ctx);
    key.catch(() => apiKeys.delete(ctx));
    apiKeys.set(ctx, key);
  }
  return key;
}

async function fetchApiKey(ctx: Context): Promise<string> {
  const account = ctx.user.accounts.infisical;
  const site = new URL(
    account.fields.siteUrl?.trim() || "https://app.infisical.com",
  );
  if (
    site.protocol !== "https:" ||
    site.username ||
    site.password ||
    !site.hostname.endsWith(".infisical.com")
  ) {
    throw new Error("Expected an Infisical Cloud HTTPS account.");
  }
  const login = await ctx.fetch(
    `${site.origin}/api/v1/auth/universal-auth/login`,
    {
      method: "POST",
      redirect: "manual",
      signal: ctx.signal,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        clientId: account.fields.clientId,
        clientSecret: account.fields.clientSecret,
      }),
    },
  );
  if (!login.ok)
    throw new Error(`Infisical authentication failed (HTTP ${login.status}).`);
  const auth = (await login.json()) as { accessToken?: string };
  if (!auth.accessToken) throw new Error("Infisical returned no access token.");
  const url = new URL("/api/v4/secrets/ORCA_API_KEY", site.origin);
  url.search = new URLSearchParams({
    projectId: PROJECT,
    environment: "prod",
    secretPath: "/orca-slicer",
    type: "shared",
    viewSecretValue: "true",
  }).toString();
  const response = await ctx.fetch(url.href, {
    redirect: "manual",
    signal: ctx.signal,
    headers: { Authorization: `Bearer ${auth.accessToken}` },
  });
  if (!response.ok)
    throw new Error(
      `Cannot read the slicing service key (HTTP ${response.status}).`,
    );
  const body = (await response.json()) as { secret?: { secretValue?: string } };
  if (!body.secret?.secretValue)
    throw new Error("The slicing service key is missing.");
  return body.secret.secretValue;
}

async function apiResponse(
  ctx: Context,
  path: string,
  init: RequestInit = {},
  authenticated = true,
) {
  // Vercel rejects request bodies over 4.5 MB, so larger models go straight to the backend's
  // Blob store and the request names the upload. Without shared storage the backend answers 404
  // and the model goes in the body.
  if (
    init.body instanceof Uint8Array &&
    init.body.byteLength > 4 * 1024 * 1024
  ) {
    const slotResponse = await ctx.fetch(`${ORIGIN}/v2/uploads`, {
      method: "POST",
      redirect: "manual",
      signal: ctx.signal,
      headers: { Authorization: `Bearer ${await apiKey(ctx)}` },
    });
    if (slotResponse.status === 201) {
      const slot = (await slotResponse.json()) as {
        id: string;
        upload_url: string;
        method: string;
        headers: Record<string, string>;
      };
      const uploaded = await ctx.fetch(slot.upload_url, {
        method: slot.method,
        signal: ctx.signal,
        headers: { ...slot.headers, "x-content-type": "model/stl" },
        body: init.body,
      });
      await uploaded.body?.cancel();
      if (!uploaded.ok)
        throw new Error(`Model upload returned HTTP ${uploaded.status}.`);
      path = `${path}${path.includes("?") ? "&" : "?"}upload=${slot.id}`;
      init = { ...init, body: undefined };
    } else {
      await slotResponse.body?.cancel();
    }
  }
  return ctx.fetch(`${ORIGIN}${path}`, {
    ...init,
    redirect: "manual",
    signal: ctx.signal,
    headers: {
      ...init.headers,
      ...(authenticated
        ? { Authorization: `Bearer ${await apiKey(ctx)}` }
        : {}),
    },
  });
}

async function request(ctx: Context, path: string, init: RequestInit = {}) {
  const response = await apiResponse(ctx, path, init);
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(
      `Orca API returned HTTP ${response.status}. Do not retry a submitted upload blindly.`,
    );
  }
  return response;
}

async function jsonRequest(
  ctx: Context,
  path: string,
  init: RequestInit = {},
  authenticated = true,
) {
  const response = await apiResponse(ctx, path, init, authenticated);
  if (response.status === 204)
    return { ok: true, http_status: 204, data: null };
  if (!response.headers.get("content-type")?.startsWith("application/json")) {
    await response.body?.cancel();
    throw new Error(`Orca API returned non-JSON HTTP ${response.status}.`);
  }
  // Validation failures are data, not an opaque tool exception: preserve every issue.
  return {
    ok: response.ok,
    http_status: response.status,
    data: await response.json(),
  };
}

async function readBounded(
  response: Response,
  limit: number,
): Promise<Uint8Array<ArrayBuffer>> {
  if (
    !response.body ||
    Number(response.headers.get("content-length")) > limit
  ) {
    await response.body?.cancel();
    throw new Error(
      `File exceeds the ${limit} byte tool limit or has no body; use the native HTTP API for larger files.`,
    );
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > limit)
        throw new Error(`File exceeds the ${limit} byte tool limit.`);
      chunks.push(value);
    }
  } finally {
    await reader.cancel();
    reader.releaseLock();
  }
  if (!size) throw new Error("Empty file.");
  const result = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    result.set(chunk, offset);
    offset += chunk.length;
  }
  return result;
}

const ModelInput = object({
  sourceUrl: string().optional(),
  stlBase64: string().optional(),
});

const ModelProperties = {
  sourceUrl: { type: "string", minLength: 1, maxLength: 8192 },
  stlBase64: { type: "string", minLength: 1, maxLength: 5592408 },
} as const;
const ModelChoice = [{ required: ["sourceUrl"] }, { required: ["stlBase64"] }];
const LegacyJobInput = jsonSchema({
  type: "object",
  properties: {
    ...ModelProperties,
    preset: { type: "string", default: "bambu-a1-mini-0.4-pla" },
  },
  oneOf: ModelChoice,
  additionalProperties: false,
});

function modelInput(input: Json): Infer<typeof ModelInput> {
  const values = jsonObject(input);
  return {
    sourceUrl: values.sourceUrl as string | undefined,
    stlBase64: values.stlBase64 as string | undefined,
  };
}

async function loadStl(ctx: Context, input: Infer<typeof ModelInput>) {
  if (Boolean(input.sourceUrl) === Boolean(input.stlBase64))
    throw new Error("Supply exactly one of sourceUrl or stlBase64.");
  if (input.sourceUrl) {
    if (input.sourceUrl.length > 8192)
      throw new Error("sourceUrl is too long.");
    const source = new URL(input.sourceUrl);
    if (source.protocol !== "https:" || source.username || source.password)
      throw new Error("sourceUrl must be HTTPS without URL credentials.");
    const response = await ctx.fetch(source.href, {
      signal: ctx.signal,
      redirect: "manual",
    });
    if (response.status !== 200) {
      await response.body?.cancel();
      throw new Error(
        `STL fetch failed (HTTP ${response.status}); redirects are not followed.`,
      );
    }
    return readBounded(response, 20 * 1024 * 1024);
  }
  const encoded = input.stlBase64!;
  if (
    encoded.length > 5592408 ||
    encoded.length % 4 ||
    !/^[A-Za-z0-9+/]*={0,2}$/.test(encoded)
  )
    throw new Error("Invalid or oversized standard base64 STL.");
  const decoded = atob(encoded);
  if (!decoded.length || decoded.length > 4 * 1024 * 1024)
    throw new Error("Inline STL must be nonempty and at most 4 MiB.");
  return Uint8Array.from(decoded, (char) => char.charCodeAt(0));
}

type Json = Infer<ReturnType<typeof json>>;
function jsonObject(value: Json): Record<string, Json> {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("Expected a JSON object.");
  return value as Record<string, Json>;
}

const ConfigurationInput = jsonSchema({
  type: "object",
  properties: { configuration: { type: "object" } },
  required: ["configuration"],
  additionalProperties: false,
});
const ConfigurationIdInput = jsonSchema({
  type: "object",
  properties: {
    configurationId: { type: "string", pattern: "^[a-f0-9]{64}$" },
  },
  required: ["configurationId"],
  additionalProperties: false,
});
const ConfiguredJobInput = jsonSchema({
  type: "object",
  properties: {
    configurationId: { type: "string", pattern: "^[a-f0-9]{64}$" },
    ...ModelProperties,
  },
  required: ["configurationId"],
  oneOf: ModelChoice,
  additionalProperties: false,
});

function configurationId(input: Json) {
  const id = jsonObject(input).configurationId;
  if (typeof id !== "string" || !/^[a-f0-9]{64}$/.test(id))
    throw new Error("Invalid configuration ID.");
  return id;
}

function configurationBody(input: Json) {
  const configuration = jsonObject(input).configuration;
  const body = JSON.stringify(jsonObject(configuration));
  if (new TextEncoder().encode(body).length > 1024 * 1024)
    throw new Error("Configuration JSON must be at most 1 MiB.");
  return {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body,
  };
}

const JobInput = object({ jobId: string({ minLength: 1 }) });
function jobPath(jobId: string) {
  if (!/^[a-zA-Z0-9_-]{1,128}$/.test(jobId)) throw new Error("Invalid job ID.");
  return `/v1/jobs/${jobId}`;
}

type Profile = { vendor: string; name: string; instantiation?: boolean };
type CompatibleProfile = Profile & {
  is_default?: boolean;
  is_recommended?: boolean;
};
type Compatible = {
  vendor: string;
  machine: string;
  default_print_profile: string;
  default_filament_profile: string;
  machine_model?: {
    default_bed_type?: string;
    not_support_bed_types?: string[];
  };
  processes: CompatibleProfile[];
  filaments: CompatibleProfile[];
};
const BED_TYPES = [
  "Cool Plate",
  "Textured Cool Plate",
  "Engineering Plate",
  "High Temp Plate",
  "Textured PEI Plate",
  "Smooth PEI Plate",
  "Supertack Plate",
];

async function getJson<T>(
  ctx: Context,
  path: string,
  init: RequestInit = {},
  authenticated = false,
): Promise<T> {
  const result = await jsonRequest(ctx, path, init, authenticated);
  if (!result.ok) {
    const data = result.data as { error?: string; issues?: unknown } | null;
    throw new Error(
      `Orca API HTTP ${result.http_status}: ${data?.error ?? JSON.stringify(data).slice(0, 500)}`,
    );
  }
  return result.data as T;
}

const words = (s: string) =>
  s
    .toLowerCase()
    .split(/[\s_@]+/)
    .filter(Boolean);
// Words before " @", which only repeats the printer in vendor profile names.
const titleWords = (s: string) => words(s.replace(/@.*$/, ""));

// Picks one profile by name: exact match, then names containing every word of
// the query, preferring the fewest extra words, then recommended profiles.
function pickProfile<T extends CompatibleProfile>(
  kind: string,
  query: string,
  options: T[],
): T {
  const q = query.trim().toLowerCase();
  const exact = options.filter((o) => o.name.toLowerCase() === q);
  if (exact.length) return exact[0];
  const want = words(q);
  let hits = options.filter((o) => {
    const have = new Set(words(o.name));
    return want.every((w) => have.has(w));
  });
  if (!hits.length)
    hits = options.filter((o) =>
      want.every((w) => o.name.toLowerCase().includes(w)),
    );
  if (hits.length === 1) return hits[0];
  if (hits.length > 1) {
    const extra = (o: T) => titleWords(o.name).length - want.length;
    const fewest = Math.min(...hits.map(extra));
    let best = hits.filter((o) => extra(o) === fewest);
    if (best.length > 1) {
      const preferred = best.filter((o) => o.is_default || o.is_recommended);
      if (preferred.length === 1) best = preferred;
    }
    if (best.length === 1) return best[0];
  }
  const list = (hits.length ? hits : options).slice(0, 15).map((o) => o.name);
  throw new Error(
    `${hits.length ? "Several" : "No"} ${kind} profiles match "${query}". Pass one of these exact names: ${list.join(" | ")}`,
  );
}

async function pickMachine(
  ctx: Context,
  printer: string,
  nozzle?: string,
): Promise<Profile> {
  const base = printer
    .replace(/\s*\d+(\.\d+)?\s*(mm)?\s*nozzle\s*$/i, "")
    .trim();
  const found = await getJson<{ profiles: Profile[] }>(
    ctx,
    `/v2/profiles?${new URLSearchParams({ kind: "machine", q: base, limit: "100" })}`,
  );
  const machines = found.profiles.filter((p) => p.instantiation !== false);
  if (nozzle)
    return pickProfile(
      "printer",
      `${base} ${nozzle.replace(/\s*mm$/i, "")} nozzle`,
      machines,
    );
  try {
    return pickProfile("printer", printer, machines);
  } catch (error) {
    // Several nozzle variants: use the stock 0.4 mm one, as slicers do.
    try {
      return pickProfile("printer", `${base} 0.4 nozzle`, machines);
    } catch {
      throw error;
    }
  }
}

function settingValue(value: Json): Json {
  if (typeof value === "boolean") return value ? "1" : "0";
  if (typeof value === "number") return String(value);
  if (Array.isArray(value))
    return value.map((v) => settingValue(v as Json)) as Json;
  return value;
}

const SliceInput = jsonSchema({
  type: "object",
  properties: {
    ...ModelProperties,
    printer: {
      type: "string",
      minLength: 1,
      description:
        'Printer name as people say it, e.g. "Bambu Lab A1 mini" or "Prusa MK4". Fuzzy-matched against the Orca catalog.',
    },
    nozzle: {
      type: "string",
      description:
        'Nozzle diameter in mm, e.g. "0.6". Match the printer\'s installed nozzle (printer_status shows it).',
    },
    process: {
      type: "string",
      description:
        'Process/quality profile, e.g. "0.20mm Standard". Default: the printer\'s default profile.',
    },
    filament: {
      type: "string",
      description:
        'Filament profile, e.g. "Generic PLA High Speed" or "Bambu PETG Basic". Default: the printer\'s default filament.',
    },
    overrides: {
      type: "object",
      description:
        'Orca setting overrides by key, e.g. {"wall_loops": 2, "sparse_infill_density": "0%", "enable_support": true, "nozzle_temperature": 215}. Each key goes to the section (printer, process or filament) that defines it; see the settings tool for keys.',
    },
    bed_type: {
      type: "string",
      enum: BED_TYPES,
      description: "Build plate; default the printer's default plate.",
    },
  },
  required: ["printer"],
  oneOf: ModelChoice,
  additionalProperties: false,
});

type JobRecord = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

// A short, decision-ready view of a job, instead of the 200 KB raw record.
function jobSummary(job: JobRecord): Json {
  const id = String(job.id);
  const requested = job.configuration?.requested ?? {};
  const evidence = job.feedback?.field_evidence?.fields ?? {};
  const overrides: Record<string, unknown> = {};
  for (const section of ["printer", "process", "filament"]) {
    for (const [key, value] of Object.entries(
      requested[section]?.overrides ?? {},
    )) {
      const e = evidence[`${section}.${key}`];
      overrides[key] = e
        ? { requested: value, exported: e.exported, status: e.status }
        : { requested: value };
    }
  }
  const summary = job.summary ?? {};
  const warnings = [
    ...(job.configuration?.validation?.issues ?? []).map(
      (i: { message?: string }) => i.message ?? JSON.stringify(i),
    ),
    ...(
      (job.feedback?.native_result?.sliced_plates ?? []) as {
        warning_message?: string;
      }[]
    )
      .map((p) => p.warning_message)
      .filter(Boolean),
  ];
  const out: Record<string, unknown> = {
    jobId: id,
    status: job.status,
    printer: requested.printer?.profile?.name,
    process: requested.process?.profile?.name,
    filament: requested.filament?.profile?.name,
    bed_type: requested.bed_type,
    model_dimensions_mm: job.model_dimensions_mm,
  };
  if (Object.keys(overrides).length) out.overrides = overrides;
  if (job.status === "succeeded") {
    out.estimate = {
      print_time: summary.estimated_print_time,
      filament_grams: Number(summary.filament_used_grams),
      filament_meters: Number(summary.filament_used_mm) / 1000,
      layers: Number(summary.layer_count),
      plates: summary.plate_count,
    };
    if (summary.has_3mf) {
      out.file_url = `${ORIGIN}/api/v1/jobs/${id}/3mf`;
      out.next =
        "To print on a Bambu printer, call bambu-printers print_file with {serial, file_url}. The file expires with the job after 24 hours.";
    }
    out.gcode_url = `${ORIGIN}/api/v1/jobs/${id}/gcode`;
  } else if (job.status === "failed") {
    out.error =
      job.error ?? job.feedback?.error ?? job.feedback?.native_log_tail;
  } else {
    out.next =
      "Still slicing; call sliceStatus with this jobId in a few seconds.";
  }
  if (warnings.length) out.warnings = warnings;
  return JSON.parse(JSON.stringify(out)) as Json;
}

async function waitForJob(ctx: Context, jobId: string, seconds: number) {
  const deadline = Date.now() + seconds * 1000;
  for (;;) {
    const job = (await (
      await request(ctx, jobPath(jobId))
    ).json()) as JobRecord;
    if (
      job.status === "succeeded" ||
      job.status === "failed" ||
      Date.now() > deadline
    )
      return job;
    await new Promise((resolve) => setTimeout(resolve, 2000));
  }
}

export default defineApp(requirements, {
  tools: router(
    {
      slice: mutation(
        {
          description:
            'Slice an STL in one call with plain names: printer (e.g. "Bambu Lab A1 mini"), optional nozzle, process, filament, setting overrides and bed type. Waits for OrcaSlicer and returns a short summary: profiles used, how each override was applied, print time, filament grams, layers, warnings, and file_url, a sliced .gcode.3mf that bambu-printers print_file accepts. Ambiguous names return the exact choices. Never starts a print.',
          input: SliceInput,
          output: json(),
        },
        async (ctx: MutationContext<typeof requirements>, input) => {
          const values = jsonObject(input);
          const model = await loadStl(ctx, modelInput(input));
          const machine = await pickMachine(
            ctx,
            String(values.printer),
            values.nozzle ? String(values.nozzle) : undefined,
          );
          const compat = await getJson<Compatible>(
            ctx,
            `/v2/profiles/compatible?${new URLSearchParams({ vendor: machine.vendor, machine: machine.name })}`,
          );
          const process = values.process
            ? pickProfile("process", String(values.process), compat.processes)
            : (compat.processes.find(
                (p) => p.name === compat.default_print_profile,
              ) ?? compat.processes.find((p) => p.is_default));
          const filament = values.filament
            ? pickProfile("filament", String(values.filament), compat.filaments)
            : (compat.filaments.find(
                (f) => f.name === compat.default_filament_profile,
              ) ?? compat.filaments.find((f) => f.is_default));
          const choices = (list: Profile[]) =>
            list
              .slice(0, 15)
              .map((p) => p.name)
              .join(" | ");
          if (!process)
            throw new Error(
              `${machine.name} has no default process. Pass process as one of: ${choices(compat.processes)}`,
            );
          if (!filament)
            throw new Error(
              `${machine.name} has no default filament. Pass filament as one of: ${choices(compat.filaments)}`,
            );
          const defaultBed = compat.machine_model?.default_bed_type;
          const bedType = String(
            values.bed_type ??
              (defaultBed && BED_TYPES.includes(defaultBed)
                ? defaultBed
                : "Textured PEI Plate"),
          );
          const configuration: Record<
            string,
            Record<string, unknown> | string
          > = {
            printer: {
              profile: { vendor: machine.vendor, name: machine.name },
            },
            process: {
              profile: { vendor: process.vendor, name: process.name },
            },
            filament: {
              profile: { vendor: filament.vendor, name: filament.name },
            },
            bed_type: bedType,
          };

          // Each override goes to the section that defines the key across the
          // whole Orca catalog; the backend reports unknown keys.
          const overrides = values.overrides
            ? jsonObject(values.overrides)
            : {};
          for (const [key, value] of Object.entries(overrides)) {
            const target = configuration[
              SETTING_SECTIONS[key] ?? "process"
            ] as { overrides?: Record<string, Json> };
            target.overrides = {
              ...target.overrides,
              [key]: settingValue(value),
            };
          }

          const created = await jsonRequest(
            ctx,
            "/v2/configurations",
            configurationBody({ configuration } as Json),
          );
          if (!created.ok) {
            const data = created.data as { error?: string; issues?: unknown[] };
            throw new Error(
              `Configuration rejected: ${data.error ?? ""} ${JSON.stringify(data.issues ?? []).slice(0, 1500)}`,
            );
          }
          const configurationId = (created.data as { id: string }).id;
          const job = await jsonRequest(
            ctx,
            `/v2/jobs?configuration=${configurationId}`,
            {
              method: "POST",
              headers: { "Content-Type": "model/stl" },
              body: model,
            },
          );
          if (!job.ok) {
            const data = job.data as { error?: string };
            throw new Error(
              `Slice job rejected (HTTP ${job.http_status}): ${data.error ?? JSON.stringify(data).slice(0, 800)}`,
            );
          }
          return jobSummary(
            await waitForJob(ctx, (job.data as { id: string }).id, 50),
          );
        },
      ),
      sliceStatus: query(
        {
          description:
            "Short summary of a slice job by jobId (status, profiles, overrides, estimates, warnings, file_url). Waits up to 30 s for it to finish.",
          input: JobInput,
          output: json(),
        },
        async (ctx: QueryContext<typeof requirements>, { jobId }) =>
          jobSummary(await waitForJob(ctx, jobId, 30)),
      ),
      health: query(
        {
          description: "Check the native OrcaSlicer service and its limits.",
          input: object({}),
          output: json(),
        },
        async (ctx: QueryContext<typeof requirements>) => {
          const response = await ctx.fetch(`${ORIGIN}/healthz`, {
            signal: ctx.signal,
            redirect: "manual",
          });
          if (!response.ok)
            throw new Error(`Orca health failed (HTTP ${response.status}).`);
          return response.json();
        },
      ),
      presets: query(
        {
          description:
            "List supported printer, nozzle, material, and process presets. Select a matching preset before slicing.",
          input: object({}),
          output: json(),
        },
        async (ctx: QueryContext<typeof requirements>) => {
          const response = await ctx.fetch(`${ORIGIN}/v1/presets`, {
            signal: ctx.signal,
            redirect: "manual",
          });
          if (!response.ok)
            throw new Error(`Preset lookup failed (HTTP ${response.status}).`);
          return response.json();
        },
      ),
      createJob: mutation(
        {
          description:
            "Slice using the legacy fixed 0.4 mm preset. For configurable printer/nozzle/material/process settings, use createConfiguration then createConfiguredJob. Supply exactly one of sourceUrl (HTTPS, max 20 MiB) or stlBase64 (max 4 MiB decoded). Never starts a print.",
          input: LegacyJobInput,
          output: json(),
        },
        async (ctx: MutationContext<typeof requirements>, input) => {
          const data = await loadStl(ctx, modelInput(input));
          const preset = jsonObject(input).preset ?? "bambu-a1-mini-0.4-pla";
          return (
            await request(
              ctx,
              `/v1/jobs?preset=${encodeURIComponent(String(preset))}`,
              {
                method: "POST",
                headers: { "Content-Type": "model/stl" },
                body: data,
              },
            )
          ).json();
        },
      ),
      profiles: query(
        {
          description:
            "Search the pinned official Orca profile catalog by kind, vendor, and name query. Read the matching printer/nozzle, process, and filament names before resolving a configuration. Returns {ok,http_status,data}.",
          input: jsonSchema({
            type: "object",
            properties: {
              kind: {
                type: "string",
                enum: ["machine", "process", "filament"],
              },
              vendor: { type: "string", minLength: 1, maxLength: 128 },
              q: { type: "string", maxLength: 256 },
              offset: { type: "integer", minimum: 0 },
              limit: { type: "integer", minimum: 1, maximum: 100 },
            },
            required: ["kind"],
            additionalProperties: false,
          }),
          output: json(),
        },
        async (ctx: QueryContext<typeof requirements>, input) => {
          const params = new URLSearchParams();
          for (const [key, value] of Object.entries(jsonObject(input)))
            params.set(key, String(value));
          return jsonRequest(ctx, `/v2/profiles?${params}`, {}, false);
        },
      ),
      settings: query(
        {
          description:
            "Read native Orca setting definitions and service restrictions before constructing complete profiles or overrides. This describes configuration, not physical printer safety. Returns {ok,http_status,data}.",
          input: jsonSchema({ type: "object", additionalProperties: false }),
          output: json(),
        },
        async (ctx: QueryContext<typeof requirements>) =>
          jsonRequest(ctx, "/v2/settings", {}, false),
      ),
      resolveConfiguration: query(
        {
          description:
            "Resolve configuration JSON without retaining a handle. configuration contains printer, process, filament, and bed_type; each profile is {profile:{vendor,name},overrides:{...}} or {settings:{...}}. Returns {ok,http_status,data} with flattened settings, provenance, and validation issues. Static validation is not a native slice.",
          input: ConfigurationInput,
          output: json(),
        },
        async (ctx: QueryContext<typeof requirements>, input) =>
          jsonRequest(ctx, "/v2/profiles/resolve", configurationBody(input)),
      ),
      createConfiguration: mutation(
        {
          description:
            "Retain an immutable configuration for later raw-STL jobs. Pass the same configuration object as resolveConfiguration, up to 1 MiB. Returns {ok,http_status,data}; only HTTP 201 creates a handle at data.id. Inspect validation/provenance: creation does not prove Orca applied the settings or that printing is safe.",
          input: ConfigurationInput,
          output: json(),
        },
        async (ctx: MutationContext<typeof requirements>, input) =>
          jsonRequest(ctx, "/v2/configurations", configurationBody(input)),
      ),
      getConfiguration: query(
        {
          description:
            "Read an immutable configuration handle, its expiry, requested/resolved settings, and static validation. Returns {ok,http_status,data}; a missing or expired handle is an error, never a fallback to the fixed preset.",
          input: ConfigurationIdInput,
          output: json(),
        },
        async (ctx: QueryContext<typeof requirements>, input) =>
          jsonRequest(ctx, `/v2/configurations/${configurationId(input)}`),
      ),
      deleteConfiguration: mutation(
        {
          description:
            "Delete a retained configuration handle. Already-admitted jobs keep their copied configuration. Returns {ok,http_status,data}; HTTP 204 confirms deletion.",
          input: ConfigurationIdInput,
          output: json(),
        },
        async (ctx: MutationContext<typeof requirements>, input) =>
          jsonRequest(ctx, `/v2/configurations/${configurationId(input)}`, {
            method: "DELETE",
          }),
      ),
      createConfiguredJob: mutation(
        {
          description:
            "Slice an STL using an immutable configurationId from createConfiguration. Supply exactly one HTTPS sourceUrl (20 MiB maximum, no redirects) or stlBase64 (4 MiB decoded maximum). Returns {ok,http_status,data}; HTTP 202 accepts data.id. Poll getJob and inspect native/field/output evidence, not only status. Never retry an ambiguous upload or start a print.",
          input: ConfiguredJobInput,
          output: json(),
        },
        async (ctx: MutationContext<typeof requirements>, input) => {
          const id = configurationId(input);
          const data = await loadStl(ctx, modelInput(input));
          return jsonRequest(ctx, `/v2/jobs?configuration=${id}`, {
            method: "POST",
            headers: { "Content-Type": "model/stl" },
            body: data,
          });
        },
      ),
      getJob: query(
        {
          description:
            "Read a legacy or configured job, including failure diagnostics and configuration/output evidence. Wait for succeeded or failed. For configured jobs compare requested/resolved/exported settings and reported checks; neither succeeded nor exported settings proves physical safety. output_bytes/output_sha256 identify G-code.",
          input: JobInput,
          output: json(),
        },
        async (ctx: QueryContext<typeof requirements>, { jobId }) =>
          (await request(ctx, jobPath(jobId))).json(),
      ),
      deleteJob: mutation(
        {
          description:
            "Delete a succeeded or failed job and its retained output to free capacity. Download any needed output first. Active jobs cannot be deleted.",
          input: JobInput,
          output: json(),
        },
        async (ctx: MutationContext<typeof requirements>, { jobId }) => {
          const response = await request(ctx, jobPath(jobId), {
            method: "DELETE",
          });
          return response.status === 204
            ? { id: jobId, deleted: true }
            : response.json();
        },
      ),
      getGcode: query(
        {
          description:
            "Read completed G-code as text (maximum 1 MiB). For larger output, use the native authenticated download URL from getJob. This does not send G-code to a printer.",
          input: JobInput,
          output: object({ jobId: string(), bytes: number(), text: string() }),
        },
        async (ctx: QueryContext<typeof requirements>, { jobId }) => {
          const response = await request(ctx, `${jobPath(jobId)}/gcode`);
          if (
            response.status !== 200 ||
            response.headers.get("content-type")?.split(";")[0].trim() !==
              "text/x.gcode"
          ) {
            await response.body?.cancel();
            throw new Error("Unexpected G-code response.");
          }
          const bytes = await readBounded(response, 1024 * 1024);
          const length = response.headers.get("content-length");
          const encoding = response.headers.get("content-encoding");
          if (
            length !== null &&
            (!encoding || encoding === "identity") &&
            Number(length) !== bytes.length
          ) {
            throw new Error("Incomplete G-code download.");
          }
          return {
            jobId,
            bytes: bytes.length,
            text: new TextDecoder().decode(bytes),
          };
        },
      ),
    },
    {
      title: "OrcaSlicer",
      description:
        "Native OrcaSlicer jobs on the homelab, with credentials resolved server-side from Infisical.",
      instructions:
        "Use slice for nearly everything: give the STL (sourceUrl or stlBase64, millimeters), the printer as people name it, and optionally nozzle, process, filament, overrides and bed_type; it returns a short summary and file_url. To print the result on a Bambu printer, pass file_url to bambu-printers print_file with the printer's serial; check that printer_status shows the same nozzle size first. If a name is ambiguous the error lists exact choices: retry with one of them. sliceStatus re-reads a job. " +
        "The lower-level tools remain for full control and return large raw records: for configurable slicing, use profiles and settings, then resolveConfiguration or createConfiguration with printer/process/filament/bed_type. Check ok and http_status on v2 tool results; detailed backend data, including validation failures, is preserved in data. Static configuration acceptance is not native validation. Use the immutable configurationId with createConfiguredJob; sourceUrl accepts public HTTPS STL up to 20 MiB and stlBase64 accepts up to 4 MiB decoded. STL units are millimeters. Keep data.id and poll getJob in later calls. Examine requested/resolved/exported values, native diagnostics, field comparisons and output checks; distinguish loaded settings from observed toolpath behavior, and never infer physical safety. Unknown or unverified settings are not proof of correctness. createJob/presets are the legacy fixed-preset path. Never retry an upload after an ambiguous network failure. getGcode returns at most 1 MiB; larger files use authenticated native HTTP. Jobs and configuration handles expire after 24 hours. Delete retained terminal jobs/unused handles to free capacity. These tools never print, move axes, or connect to a printer.",
    },
  ),
});
