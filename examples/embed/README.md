# Embed example

A host app that embeds a restricted `<OrcaSlicer>`: Prepare and Preview only, no downloads, one plate, no engine settings, a fixed A1 mini and three settings. The host bar shows the stats from `onSliced`.

The page calls only its own `/orca` route. [server.ts](server.ts) serves the built page and forwards `/orca/*` to the Orca API with `createOrcaForwarder`, which adds the key on the server. The browser never receives the key.

The page uses the built package (`dist`), as an outside app would.

## Run

```sh
pnpm install
pnpm --filter @lordbagel42/orca-react build
pnpm --filter orca-cloud-example-embed build
ORCA_API_KEY=… pnpm --filter orca-cloud-example-embed start
```

Open http://127.0.0.1:3000. The server uses `https://orca.hackclub.dev` unless `ORCA_API_URL` names another API, such as a local server:

```sh
cd apps/server
REQUIRE_KEY_EVERYWHERE=1 DIRECT_API=0 ORCA_API_KEY=… HTTP_BIND=127.0.0.1:8090 DATA_DIR=/tmp/orca-data ORCA_BIN=… bun src/server.ts
```

Then start the example with `ORCA_API_URL=http://127.0.0.1:8090` and the same key.
