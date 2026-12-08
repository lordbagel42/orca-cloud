# Handoff — Orca Cloud web UI and Bambu Send & Print

State as of 2026-11-29. Source thread: https://ampcode.com/threads/T-01a20cfc-f176-7311-8bb9-512d79dbc46b

## What is live

- **Web UI**: https://orca.bagelindustries.com, served by the Cloudflare Worker `orca-cloud-web` (`web/worker/index.ts`, `web/wrangler.jsonc`). Worker observability (logs) is enabled.
- **Slicing backend**: the native OrcaSlicer 2.5.0 API (`backend/`). The Worker proxies it at `/api/*` and serves `/v1/*`, `/v2/*`, `/healthz` and `/openapi.json` directly.
- **Bambu Cloud proxy**: the Worker forwards `/bambu-api/*` to `https://bambuapi.raygen.dev` (bambu-api from `lordbagel42/bambu-rea`) and `PUT /bambu-upload` to Bambu's presigned S3 URLs. Bambu credentials and printers live only in the browser's `localStorage`; there are no Orca Cloud accounts.

Every push to `main` deploys the Worker through Cloudflare Workers Builds (trigger "Deploy production (main)" on `orca-cloud-web`): it runs `pnpm install --frozen-lockfile && pnpm run build` and `npx wrangler deploy` in `web/`, with `PNPM_VERSION=12.0.0`. Build logs are in the Worker's Deployments tab in the Cloudflare dashboard. To deploy by hand from `web/`:

```sh
pnpm web:build
pnpm --allow-build=esbuild --allow-build=workerd dlx wrangler@4 deploy
```

Checks: `pnpm check && pnpm test && pnpm web:build`.

## Feature state

Done and deployed:

- Prepare, Preview and Calibration workspaces (no Device tab), OrcaSlicer 2.5.0 viewer shaders, SpaceMouse, mobile layout, and a bundled dev mode for fast portal loads.
- Bambu Cloud sign-in (password, 2FA code, or `bk_…` API key), printer list, live state and AMS tray sync.
- The Print Plate dialog: it uploads the sliced `.gcode.3mf` to Bambu Cloud with the same project → S3 → notification → upload slot → S3 → PATCH steps Bambu Studio uses. All of these return success. The dialog also fills in the empty `printer_model_id` that the OrcaSlicer CLI writes into `slice_info.config`, and S3 PUTs go out without a `Content-Type` header (Bambu's SigV2 presigner signs an empty one).

**Not working: the print never starts.** The last call, `POST /v1/cloud/user-service/my/task` (create the cloud print task), always returns a generic HTTP 400 from Bambu Cloud. It does so for the real A1 mini (`0300CA631305524`) and for a fake device ID, so the body is being parsed (missing fields produce `field "cover" is not set` and similar) but rejected without detail. The rest of the pipeline was re-verified by hand on 2026-11-29 with test project `1200056068`.

## Why /my/task fails (best current explanation, not proven)

According to the reverse-engineering notes in [ClusterM/open-bamboo-networking](https://github.com/ClusterM/open-bamboo-networking) (`research/06.06-cloud-rest.md`, `08.08-print-abi.md` §8.8.3–8.8.8, `10.05-http-pop.md`, `13.05-cloud-print.md`, `src/cloud_print.cpp`):

- `/my/task` is only accepted from a client that identifies as Bambu Studio (`X-BBL-Client-Name: BambuStudio`) with an `X-BBL-OS-Type` matching the app certificate in use.
- Printers that are not in Developer Mode also need proof-of-possession headers signed with Studio's shared app key.
- After that, the cloud sends the signed print command to the printer itself, so no client-side MQTT is needed.

bambu-api currently identifies as the Bambu Handy Android app and signs with Handy's certificate. That mismatch is the likely cause. The request body shape (Handy's `CreatePrintRequestBody` vs Studio's `build_task_body`) is the other suspect.

The fix belongs in bambu-api (`lordbagel42/bambu-rea`, deployed source in `/home/amp/workspaces/bambu-rea/.amp/in/telemetry-worktree` on homelab-amp, Nomad `192.168.0.230:4646`). An Amp thread started on it was stopped by the model's cyber-safety check before it finished. It may have left uncommitted edits in that checkout, which no one has checked.

## Options to finish Send & Print

1. **Fix it in bambu-api**, on a model that will take the work. Have it add an endpoint (for example `POST /v1/printers/{sn}/cloud-print`) that runs the whole Studio upload + `/my/task` flow server-side. Then point `sendSlicedPlateToBambuPrinter` in `web/src/lib/bambuApi.ts` at it.
2. **LAN printing**: send the file to the printer over FTPS and start it with MQTT `project_file`. This needs the printer in Developer Mode (otherwise the same signing requirement applies), plus a small relay on the LAN, because the browser can't reach the printer directly.
3. **Leave it** and rely on the dialog's "Download .gcode.3mf" button (open the file in Bambu Handy or Studio).

## Where to look

- `web/src/lib/bambuApi.ts`: Bambu client, upload pipeline, `/my/task` body, `ensureBambuPrinterModelId`.
- `web/src/components/PrintPlateModal.tsx`, `BambuCloudModal.tsx`, `web/src/store/useBambuCloud.ts`: UI and browser-local state.
- `web/worker/index.ts` and `web/vite.config.ts`: production and dev proxies for `/bambu-api` and `/bambu-upload`.
- bambu-api telemetry: Nomad allocation stdout on `192.168.0.230:4646` (LAN only; read it from homelab-amp with `bambu-telemetry`). It is not exported to Axiom.
