# Orca Cloud — Native OrcaSlicer Web UI & HTTP API

Full-parity browser workspace (**Prepare**, **Preview**, **Device**, and **Calibration**, no accounts) backed by the unmodified official **OrcaSlicer v2.5.0** engine behind a bounded HTTP API on Bun.

- Web UI (`apps/web/`): React 19, TypeScript, Vite, Three.js, self-hosted Geist & Geist Mono, IndexedDB local autosave.
- Embeddable library (`packages/orca-react/`, package `@lordbagel42/orca-react`): the workspace as a configurable `<OrcaSlicer>` React component that other apps embed, plus the framework-free session, API client, geometry, G-code, 3MF and toolpath code. The web UI renders through it. See [packages/orca-react/README.md](packages/orca-react/README.md).
- Native Engine API (`apps/server/`, package `orca-cloud-server`): a TypeScript service on Bun with Hono routes (`apps/server/src/`, profile data in `apps/server/catalog.json.gz`) bundling all **72 vendors & 14,275 official OrcaSlicer 2.5.0 profiles**, STL & 3MF multi-object/multi-filament slicing, native mesh repair/auto-orient/inspect, and optional no-account mode (`AUTH_MODE=none`).
- Live: https://orca.bagelindustries.com serves the web UI and the API (`/healthz`, `/openapi.json`, `/v1/presets`, `/v2/profiles`, `/v2/settings`), all on Vercel.

## Run locally (Web UI + Native Backend)

Start the native backend (no accounts or API key needed in local mode). It needs Bun and OrcaSlicer 2.5.0; set `ORCA_BIN` to OrcaSlicer's extracted `AppRun` when it is not at `/opt/orca/AppRun`:

```sh
pnpm install
ORCA_BIN=/path/to/squashfs-root/AppRun DATA_DIR=/tmp/orca-data AUTH_MODE=none HTTP_BIND=127.0.0.1:8080 pnpm server:dev
```

Start the browser workspace:

```sh
pnpm install
pnpm web:dev
```

Or serve the production bundle directly from the backend (`STATIC_DIR=apps/web/dist`):

```sh
pnpm web:build
STATIC_DIR=apps/web/dist DATA_DIR=/tmp/orca-data AUTH_MODE=none HTTP_BIND=0.0.0.0:8080 bun apps/server/src/server.ts
```

The engine is the unmodified official [OrcaSlicer v2.5.0 release](https://github.com/OrcaSlicer/OrcaSlicer/releases/tag/v2.5.0). Its [source](https://github.com/OrcaSlicer/OrcaSlicer/tree/v2.5.0) and [AGPL-3.0 license](https://github.com/OrcaSlicer/OrcaSlicer/blob/v2.5.0/LICENSE.txt) remain upstream; this wrapper does not claim ownership of OrcaSlicer or its printer profiles.

## Deployment (Vercel)

Everything runs in the Vercel project `orca-cloud` (team `raygen`), which serves https://orca.bagelindustries.com and https://orca-cloud.vercel.app. The root `vercel.json` defines two services and the public routes:

- `web`: the Vite build of `apps/web/`, served from Vercel's CDN with a single-page-app fallback.
- `backend`: the `apps/server/` Dockerfile on Vercel's Container Runtime. It serves `/healthz`, `/openapi.json`, `/v1/*` and `/v2/*` with bearer keys, and `/api/*` without a key for the browser workspace (`OPEN_WEB_API=1`).
- `/bambu-api/v1/*` is rewritten to bambu-api at https://bambuapi.raygen.dev for the paths the web UI uses.

Deploy from the repository root with `vercel deploy --prod`. The project's environment variables are `PORT=8080`, `HTTP_BIND=0.0.0.0:8080`, `DATA_DIR=/tmp/data`, `OPEN_WEB_API=1`, `ORCA_API_KEY`, `ORCA_API_KEY_SHA256`, and `BLOB_READ_WRITE_TOKEN`, which the connected Blob store `orca-cloud-jobs` provides. `ORCA_API_KEY_SHA256` lists SHA-256 digests of further accepted keys; it holds the digest of the Infisical key that the Executor app and existing clients use, so that key never had to be copied into Vercel.

Vercel may serve each request from a different instance and stops idle instances after five minutes, so with `BLOB_READ_WRITE_TOKEN` set the backend keeps jobs, configurations, staged meshes and outputs in the private Blob store (`apps/server/src/blobstore.ts`, through `@vercel/blob`) instead of only on local disk. Each instance slices on its own background worker. Without the token, as in local runs, everything stays on disk.

Vercel rejects request bodies over 4.5 MB before they reach the backend. Clients upload larger models straight to the Blob store instead: `POST /v2/uploads` returns a single-file `upload_url` and `headers` valid for 15 minutes, the client PUTs the file there, and then sends the usual request with `?upload=<id>` and no body, keeping its `Content-Type`. Every endpoint that takes a model accepts `upload`. The web UI, the Node client and the Executor app do this for files over 4 MiB and fall back to a request body when the backend has no Blob store. The Hobby plan gives each instance 2 GB of memory and one vCPU.

## API keys and host apps (orca.hackclub.dev)

The API-only deployment for Hack Club apps sets `REQUIRE_KEY_EVERYWHERE=1` (every route but `/healthz` and the API reference at `/` and `/openapi.json` needs a key, no `/api` alias), `DIRECT_API=0` (no fixed-preset `POST /v1/jobs?preset=…`) and connects a Vercel Global Config store (`EDGE_CONFIG` or `GLOBAL_CONFIG`) whose item `keys` lists accepted keys by SHA-256 digest. Each key gets its own jobs, configurations and limits; see [apps/server/README.md](apps/server/README.md#access-control). Without these variables the server behaves as before.

Create one key per host app; it is printed once:

```sh
export VERCEL_TOKEN=… EDGE_CONFIG_ID=ecfg_… VERCEL_TEAM_ID=team_…
pnpm keys create my-app
pnpm keys list
pnpm keys revoke my-app   # refused within 10 s
pnpm keys delete my-app
```

Browsers never hold the key. The host app forwards the library's requests from a server route with `createOrcaForwarder` (`packages/orca-react/src/forward.ts`), and the library uses that route as its API base (`/orca`):

```ts
// app/orca/[...path]/route.ts (Next.js); any Request => Response server works the same way.
import { createOrcaForwarder } from "@lordbagel42/orca-react/forward";

const forward = createOrcaForwarder({ target: "https://orca.hackclub.dev", apiKey: process.env.ORCA_API_KEY!, prefix: "/orca" });
export { forward as GET, forward as POST, forward as DELETE };
```

It forwards only `/healthz`, `/v1/jobs…` and `/v2/…` (anything else is 404), streams bodies both ways, adds `Authorization: Bearer <apiKey>`, and drops the browser's cookies and Authorization header. `/v2/uploads` keeps working: the browser PUTs large models straight to the absolute Blob upload URL it returns.

The page then renders `<OrcaSlicer api={{ baseUrl: "/orca" }} />` with whichever features it wants; [packages/orca-react/README.md](packages/orca-react/README.md) lists the props, slots and styling.

[examples/embed](examples/embed) is a complete host app: a page with a restricted slicer and a Bun server that serves it and forwards `/orca` with its key.

## Device tab

The Device tab monitors and controls printers: camera, job progress and pause/resume/stop, temperatures, fans, lights, speed, jogging and homing, extrusion, a G-code console, the printer's file list, and sending the sliced plate.

- **Bambu Lab** printers come from the Bambu Cloud account connected through bambu-api (`/bambu-api`), which adds AMS load/unload, speed modes, print options, calibration and HMS errors. Camera streams use bambu-api's MJPEG relay, so A1 and P1 cameras work; X1 and H2 cameras send H.264, which the tab cannot show yet.
- **LAN printers** are Klipper (Moonraker), OctoPrint (Marlin and others), PrusaLink, and Duet/RepRapFirmware hosts, saved in the browser. The Web UI view embeds the host's own interface (Mainsail, Fluidd, OctoPrint) like the desktop app does.

Browsers cannot call plain-HTTP LAN printers from an HTTPS page, so LAN printers need Orca Cloud running on the printers' network: `pnpm web:dev` and `vite preview` relay requests through `/printer-proxy/<host>/<path>`. The deployed site has no LAN relay; there, the browser calls the printer directly, which only works for HTTPS hosts that allow the site's origin.

## Slice a model

Use Node.js 22 or newer. No package installation is required. Save the service's API key in a private file, then run:

```sh
ORCA_API_TOKEN_FILE=/path/to/orca-api.token \
  node client/slice.mjs model.stl output.gcode
```

The client uploads the model, prints job state changes to stderr, waits for completion, and downloads the G-code. Its last stdout line is JSON with the job, output size, and SHA-256. It checks the completed artifact's size and digest before atomically publishing the output file, never overwrites an existing file, and does not retry job creation after an ambiguous network failure. Errors after acceptance retain the job ID and status URL. Its 30-minute total deadline includes queue time; cancelling the client does not cancel a server job.

Without configuration arguments, the client uses the legacy `bambu-a1-mini-0.4-pla` preset: **Bambu Lab A1 mini, 0.4 mm nozzle, Generic PLA**. STL coordinates are millimeters. For another nozzle, printer, material or process, use the configurable path below rather than relabeling the fixed preset's output.

An explicit preset is the third argument. `ORCA_API_URL` overrides the HTTPS origin:

```sh
ORCA_API_TOKEN_FILE=/path/to/orca-api.token \
  node client/slice.mjs model.stl output.gcode bambu-a1-mini-0.4-pla
```

## Configurable slicing for agents

Discover official profiles with `GET /v2/profiles?kind=machine&vendor=BBL&q=0.6&limit=50`. Kinds are `machine`, `process`, and `filament`; paginate with `offset` and `limit` (1–100). The catalog includes inherited base profiles and templates, not only directly usable printer presets. `GET /v2/settings` classifies native-exportable, official-but-unexported, metadata, and restricted settings.

The request has four keys: `printer`, `process`, `filament`, and `bed_type`. Each profile section is either `{ "profile": { "vendor": "BBL", "name": "…" }, "overrides": { … } }` or `{ "settings": { … } }`, not both. Overrides win over flattened official inheritance. Values use Orca's JSON representation: strings and arrays of strings, including numbers such as `"0.30"` and percentages such as `"20%"`. Native defaults supply unspecified fields in the settings form; they are disclosed, not silently borrowed from the A1 mini preset. Unknown, restricted and explicitly nonexportable fields are rejected.

The [0.6 mm A1 mini example](examples/a1-mini-0.6-pla.json) selects the matching printer **and process**, Generic PLA, 0.30 mm layers and 20% infill. Changing only the nozzle number is not a substitute for compatible profiles.

```sh
ORCA_API_TOKEN_FILE=/path/to/orca-api.token \
  node client/slice.mjs model.stl output.gcode \
  --configuration examples/a1-mini-0.6-pla.json
```

The client first creates an immutable configuration, then uploads raw STL against its handle. To reuse a handle, pass `--configuration-id <64-hex-id>`. Configuration files are at most 1 MiB; models remain raw uploads up to 20 MiB. Creation, upload and native failures retain structured JSON details in stderr; a failed native job includes its complete feedback and does not produce a local G-code file.

The native HTTP workflow is:

1. `POST /v2/profiles/resolve` with the configuration JSON to inspect flattened values, provenance and static validation without retaining anything.
2. `POST /v2/configurations` with the same JSON. HTTP 201 returns an immutable `id` and expiry. This proves **static validation only**, not native acceptance.
3. `POST /v2/jobs?configuration=<id>` with the raw STL body. HTTP 202 returns a job ID. The job snapshots its configuration at admission; deleting or expiring the handle cannot change it.
4. Poll `GET /v1/jobs/{id}` and inspect feedback. Status/output/delete paths are shared with v1.
5. Download `GET /v1/jobs/{id}/gcode` only after success. Delete terminal jobs and unused handles when finished. `GET` and `DELETE /v2/configurations/{id}` inspect/remove handles; up to 64 handles are retained for 24 hours.

All resolution, configuration and job operations require the same bearer key. Profile/settings discovery is public. Neither API accepts caller shell arguments, postprocessors, output paths or printer commands. Models are single-object STL and slicing is single-extruder FFF; this is broad native configuration, not every GUI feature, AMS or multi-material support.

## Read the evidence, not just `succeeded`

A configured job retains `configuration.requested`, `resolved`, `explicit_fields`, `validation`, `defaults_policy`, `build_volume_mm` and versioned `provenance`. Native feedback includes effective exported settings and hashes, native results/statistics, bounded logs with a truncation flag, and G-code inspection. Missing statistics are unknown, not zero.

`feedback.field_evidence.fields` reports each resolved field as `loaded_value_matches`, `native_value_changed`, `not_exported`, or `metadata_not_toolpath`, with exported values when available and whether the caller explicitly supplied it. Numerically equivalent formatting is normalized for comparison. Inherited official defaults can be normalized or unsupported by the pinned engine; those discrepancies remain visible rather than being declared applied. An explicit override or settings value that does not round-trip fails the job and blocks output download.

Matching an export establishes that Orca loaded a value, **not that it affected toolpaths**. `activation` identifies recognized inactive gates (for example support speed while support is disabled); otherwise activation is `not_assessed`. G-code comments, extrusion-command counts and native statistics provide additional evidence, but do not measure installed hardware. `physical_safety` remains `not_assessed`. Agents must not turn any of these claims into a blanket assurance that a physical print is safe.

## HTTP contract

Health, OpenAPI, preset, profile and setting discovery are public (on deployments with `REQUIRE_KEY_EVERYWHERE=1`, only `/healthz` and the API reference). All job requests require `Authorization: Bearer <key>`. Treat the key as full access to this single-owner service, including its retained models/results. Never put it in URLs or commit it to source control.

Create a job with a **raw STL body**, not JSON or multipart form data:

```sh
curl --fail-with-body \
  -H "Authorization: Bearer $(cat /path/to/orca-api.token)" \
  -H 'Content-Type: model/stl' \
  --data-binary @model.stl \
  'https://orca.bagelindustries.com/v1/jobs?preset=bambu-a1-mini-0.4-pla'
```

A successful upload returns HTTP 202 with `id`, `status`, `status_url`, and `output_url`. Poll `GET /v1/jobs/{id}` until the status is `succeeded` or `failed`. Then download `GET /v1/jobs/{id}/gcode` with the same bearer header. Download before success returns HTTP 409. Keep the returned job ID if a later request fails; repeat reads, not the original upload.

Limits: 20 MiB per STL upload (larger than 4 MiB through `/v2/uploads`), 64 MiB per output, one running job, four waiting jobs, five minutes per slicing process, and 24-hour result retention. At most sixteen jobs are retained; these limits apply per key (env keys share one), and queue or retained-job saturation returns HTTP 429 rather than unbounded background work. Download results before expiry, then use authenticated `DELETE /v1/jobs/{id}` to remove terminal jobs and free capacity. The queue and running limit apply per Vercel instance, and `SLICE_WORKERS` and `MAX_PENDING` change them (`DISPATCH_URL` lets Vercel start more instances); job records and outputs are shared through the Blob store.

## Executor and other agents

The **Orca Slicer** Executor app is installed as `orca-slicer`, with the existing managed Infisical account linked. It resolves only the dedicated slicing key server-side from project `923d970a-8e38-48f5-8c38-e7197c1ce36c`, environment `prod`, path `/orca-slicer`, secret `ORCA_API_KEY`. The key is never a tool argument, result, or source-code literal. The linked machine identity retains its existing secret-store permissions; the app code fixes the one secret it reads.

Most agents only need `slice`: it takes an STL (`sourceUrl` or `stlBase64`), the printer as people name it, and optional `nozzle`, `process`, `filament`, setting `overrides` and `bed_type`. It matches the names against the printer's compatible Orca profiles, routes each override to the section that defines it (`sections.ts`, regenerated with `bun executor/gen_sections.ts`), waits for the slice, and returns a short summary with `file_url`, the sliced `.gcode.3mf`. Pass that URL to bambu-api's MCP `print_file` to print it on a Bambu printer. Ambiguous names fail with the exact choices. `sliceStatus` re-reads a job.

Configurable tools are `profiles`, `settings`, `resolveConfiguration`, `createConfiguration`, `getConfiguration`, `deleteConfiguration`, and `createConfiguredJob`. They return `{ok,http_status,data}`, preserving structured backend validation errors such as HTTP 422. `resolveConfiguration` and `createConfiguration` take `{configuration: <the native configuration object>}`; use `data.id` as `configurationId` for `createConfiguredJob`.

Existing `health`, `presets`, `createJob`, `getJob`, `getGcode`, and `deleteJob` remain compatible and return their original unwrapped shapes. `getJob` also exposes the full configured-job feedback. In Executor code mode, this is the legacy fixed-preset path:

```js
return await tools["orca-slicer"].createJob({
  sourceUrl:
    "https://raw.githubusercontent.com/OrcaSlicer/OrcaSlicer/40ecc66f78ed72dc368e0c1ebe40d77f00cc8a19/tests/data/test_stl/ASCII/20mmbox-LF.stl",
  preset: "bambu-a1-mini-0.4-pla",
});
```

This example slices Orca's pinned upstream 20 mm test cube. Replace its URL with your model. Supply exactly one of a public HTTPS `sourceUrl` (20 MiB maximum; redirects are rejected) or standard `stlBase64` (4 MiB decoded maximum). Poll `getJob({jobId})` in subsequent calls. `getGcode({jobId})` returns text for results up to 1 MiB; larger outputs use the native HTTP download with the dedicated service key. The complete native OpenAPI document is also available for other HTTP clients.

Native Orca cannot run inside an Executor app: Executor app code runs in workerd and cannot spawn native processes. The native engine runs on Vercel; Executor is its authenticated client. No browser UI or full Orca GUI feature parity is included in this API-first release.

## Verified live

On November 10, 2026, the public Node client sliced a 23 × 17 × 9 mm STL into 211,840 bytes of G-code: 45 layers, 1.87 g PLA, 0.827 seconds of native slicing. Its downloaded SHA-256 matched completed-job metadata, and the G-code identified OrcaSlicer 2.5.0, the A1 mini, a 0.4 mm nozzle, and PLA. Executor independently sliced an 11 × 7 × 3 mm model through its managed Infisical account and returned 105,881 bytes, 15 layers, and 0.29 g PLA.

Both retained jobs remained readable after the final native deployment was replaced; Executor deletion removed its test job, and a subsequent status request returned 404. A fresh post-redeployment Node slice also succeeded. Public checks covered authentication, invalid STL, unsupported presets/media types, and the actual oversized-upload rejection. No physical printer or print was tested.

The URL-based Executor example above also passed after redeployment: 364,709 bytes, 100 layers, and 3.65 g PLA. Its native download matched the completed byte count and SHA-256. Verification jobs were deleted after their outputs were checked.

## Local checks

```sh
node --check client/slice.mjs
node --test client/*.test.mjs
ORCA_BIN=/path/to/squashfs-root/AppRun pnpm server:test
```

The client tests exercise its HTTP contract with fake responses. `pnpm server:test` starts the Bun server against the real OrcaSlicer and slices, repairs and inspects test models. They do not prove the native slicer or the deployed host works; that needs a real STL upload and inspection of downloaded G-code.
