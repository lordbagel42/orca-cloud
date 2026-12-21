# @lordbagel42/orca-react

The Orca Cloud slicer as one embeddable React component, `<OrcaSlicer>`, plus the framework-free pieces it is built on (`OrcaSession`, `createOrcaApi`, the types) and a server-side forwarder (`@lordbagel42/orca-react/forward`).

```tsx
import { OrcaSlicer } from "@lordbagel42/orca-react";
import "@lordbagel42/orca-react/styles.css";

export function Slicer() {
  return (
    <div style={{ height: 720 }}>
      <OrcaSlicer api={{ baseUrl: "/orca" }} />
    </div>
  );
}
```

## Install

The package is on GitHub Packages, not npm. Tell your package manager where the `@lordbagel42` scope lives, with a GitHub token that has `read:packages`:

```ini
# .npmrc
@lordbagel42:registry=https://npm.pkg.github.com
//npm.pkg.github.com/:_authToken=${GITHUB_TOKEN}
```

Then run `pnpm add @lordbagel42/orca-react`.

## Pages without a bundler

Each [release](https://github.com/lordbagel42/orca-cloud/releases) also attaches `orca-slicer.js` and `orca-slicer.css`, a standalone build with React included. They download without a token, so a server-rendered page (Django, Rails, plain HTML) can serve them as static files:

```html
<link rel="stylesheet" href="/static/orca-slicer.css" />
<div id="slicer" style="height: 720px"></div>
<script type="module">
  import { mountOrcaSlicer } from "/static/orca-slicer.js";
  const slicer = mountOrcaSlicer(document.getElementById("slicer"), {
    api: { baseUrl: "/orca" },
    persistence: false,
    features: { tabs: ["prepare", "preview"], export: false },
  });
  await slicer.importUrl("/media/ship-12/model.stl");
</script>
```

`mountOrcaSlicer(element, props)` takes the same props as `<OrcaSlicer>` and returns `update(props)`, `importUrl(url, name?)` (STL, OBJ or 3MF), `importFiles(files)` and `unmount()`. `importUrl` works even when `features.import` is off, so a page can load its own model while users cannot add others. The same build is in the package as `@lordbagel42/orca-react/standalone` and `/standalone.css`.

## Usage

`api.baseUrl` is the host's own route that forwards to the slicing API and adds the API key on the server (see `createOrcaForwarder` in the repository README). Browsers never hold the key. The component fills its container, so give the container a height.

React 19 and react-dom are peer dependencies. `three`, `lucide-react` and `fflate` are dependencies that the build leaves external, so a host that also uses three gets a single copy when its version range matches (^0.176).

## Props

Everything except `api` is optional, and the defaults reproduce the full Orca Cloud workspace.

| Prop | Type | Default |
| --- | --- | --- |
| `api` | `{ baseUrl: string; fetch?: typeof fetch; headers?: Record<string, string> \| (() => Record<string, string>) }` | required |
| `features.tabs` | `string[]`: `"prepare"`, `"preview"`, `"calibration"` and `extraTabs` ids, in order | built-ins, then extra tabs |
| `features.export` | `boolean \| { stl?, project3mf?, gcode?, sliced3mf?: boolean }` | `true` |
| `features.tools` | `OrcaToolId[]`: Prepare tools to show (`"move"`, `"cut"`, `"paint_support"`, `"arrange"`, `"mirror"`, …) | all |
| `features.multiPlate` | `boolean`: plate add, duplicate and delete, and the plate list | `true` |
| `features.backendSettings` | `boolean`: the engine endpoint and token popover | `true` |
| `features.import` | `boolean`: File menu, toolbar, drag and drop, Ctrl+I | `true` |
| `features.primitives` | `boolean`: built-in shapes, including "Load Test Boat" | `true` |
| `features.shortcuts` | `boolean`: all keyboard shortcuts | `true` |
| `profiles.printers` | `ProfileRef[]`: the only printers the picker offers | any |
| `profiles.lockPrinter` | `boolean`: fixes the printer to `defaultPrinter` or the first of `printers` | `false` |
| `profiles.defaultPrinter` / `defaultProcess` / `defaultFilament` | `ProfileRef` for new projects; a printer alone brings its own default process and filament | A1 mini, 0.20mm Standard, Bambu PLA Basic |
| `profiles.processes` / `profiles.filaments` | `ProfileRef[]`: the only process or filament profiles offered | any compatible |
| `settings.visible` | `string[]`: the only Orca process keys shown (no category tabs) | all |
| `settings.locked` | `Record<string, OrcaValue>`: process values sent with every slice; shown read-only | none |
| `settings.advanced` | `boolean`: the Basic/Advanced toggle and the all-native-settings editor | `true`, or `false` when `visible` is set |
| `persistence` | `false \| { key: string }`: IndexedDB record for the project | `{ key: "active" }` |
| `theme` | `OrcaTheme`: design tokens, such as `{ accent: "#3b82f6" }`; see [Themes](#themes) | DESIGN.md tokens |
| `className`, `style` | applied to the root element | |
| `onSliced` | `(result: OrcaSliceResult) => void`: `job`, `stats` (`printTimeSeconds`, `printTimeLabel`, `filamentGrams`, `filamentMeters`, `layers`, `sizeMm` as [width, depth, height] of the plate's visible objects), `warnings` (OrcaSlicer's texts for a slice that succeeded anyway, such as a floating cantilever; a slice OrcaSlicer refuses, such as one with a floating part, reaches `onError`), `getGcode()`, `getSliced3mf()` (downloads on first call) | |
| `onExport` | `(file: { blob, fileName, kind }) => void`: receives exports instead of a browser download | download |
| `onChange` | `(state: OrcaSessionState) => void` | |
| `onError` | `(message: string) => void`: every error message, also shown as a toast | |
| `onTabChange` | `(tab: string) => void` | |

`api`, `persistence` and the default profiles are read when the instance mounts; remount it (for example with a React `key`) to change them. Two instances on one page need different `persistence` keys, or they save over each other.

## Slots

Slots let an app add its own features without the library knowing about them. apps/web adds its Device tab, Bambu Cloud and Print Plate this way.

| Slot | What it does |
| --- | --- |
| `topBarActions` | Extra buttons at the start of the top bar's right-hand cluster (apps/web: the Bambu Cloud pill). |
| `extraTabs` | `{ id, label, icon?, render(ws) }[]`: full-size tabs; place them with `features.tabs` (apps/web: Device). The sidebar is hidden there, and the Tab, camera and Prepare-only shortcuts do not apply. |
| `sidebarPrinterExtras` | Content at the top of the sidebar's printer section (apps/web: saved Bambu printers). |
| `sidebarFilamentActions` | Buttons in the filament header (apps/web: sync from AMS). |
| `onPrintPlate` | `(ws) => void`. When set, Preview's main button becomes "Print Plate" and the export menu starts with "Print Plate…". |
| `children` | Rendered inside the instance, for the host's dialogs. |

Slots take a node or a function of the instance's workspace. Inside slot content and `children`, `useOrcaSlicer()` returns that workspace (`ws`): the session state, the actions (`setPrinter`, `syncFilamentsFromAms`, `notify`, `getSliced3MFBytes`, …) and the UI state.

## Keyboard shortcuts

Shortcuts belong to one instance. A key acts in an instance when focus is inside it; clicking anywhere in an instance moves focus there. A key typed while focus is on the page body acts only when exactly one instance is mounted. Keys typed into inputs, and keys typed in other parts of the host page, never act. `features.shortcuts: false` turns them off.

## Styles

`@lordbagel42/orca-react/styles.css` scopes every rule under `.orca-slicer`, the root of each instance, so it does not restyle the host page. The design tokens from DESIGN.md (`--accent`, `--bg-panel`, `--text-primary`, …) are custom properties on that root; override them with `theme` or with a more specific rule such as `.my-app .orca-slicer { --accent: #3b82f6; }`. Fonts come from `--orca-font-sans` and `--orca-font-mono`, falling back to Geist when the page loads it and to system fonts otherwise.

The layout responds to the instance's width (container queries), not the viewport's, and dialogs, menus and toasts stay inside the instance.

## Themes

Every color, shadow and radius in the UI and the 3D view's background comes from a token, so `theme` restyles all of it. `OrcaTheme` lists the tokens with their roles:

- Surfaces: `bg-stage`, `bg-frame`, `bg-panel`, `bg-surface`, `bg-hover`, `bg-active`, `bg-overlay`, `bg-popover`.
- Lines and text: `border-subtle`, `border-default`, `border-strong`, `border-overlay`, `text-primary`, `text-secondary`, `text-muted`.
- Accent: `accent`, then `accent-hover`, `accent-fg` (text on an accent fill), `accent-tint`, `accent-line` and `accent-text`. The other accent tokens follow `accent`, so one color is often enough.
- Status: `success`, `warning`, `danger`, `danger-text`, `info`.
- Depth: `scrim`, `shadow-sm`, `shadow-md`, `shadow-lg`, and `radius-sm` to `radius-xl`.
- 3D view: `viewport-top`, `viewport-middle`, `viewport-bottom`. The view reads them when it starts and when `theme` changes.
- Model: `filament`, the first filament's color in a new project and so the model's color before slicing. It must be a `#rrggbb` value, because it is project data: it is read on mount, saved with the project and sent to Orca.

A token can point at the host page's own variables, so the slicer follows the page: `{ "bg-panel": "var(--surface, #111f30)" }`. G-code line-type colors, the colors of added filaments and the X/Y/Z axis colors stay as in OrcaSlicer, because they carry meaning.

[examples/embed/src/atlantisTheme.ts](../../examples/embed/src/atlantisTheme.ts) is a complete theme for the Hack Club Atlantis reviewer pages ("dark oceanic"). It follows their `--oc-*` variables and falls back to the same colors.

## Building

`pnpm build` writes ESM (`dist/index.js`, `dist/session.js`, `dist/forward.js`), declarations (`dist/*.d.ts`), `dist/styles.css` and the standalone build (`dist/standalone/`). The package `exports` point consumers at `dist/`. Inside this workspace, apps/web resolves the `orca-cloud-source` export condition (Vite `resolve.conditions`, esbuild `conditions`, TypeScript `customConditions`) to `src/`, so it needs no package build and library edits reload like app code.

Pushing a tag `orca-react-v<version>` that matches `package.json` publishes the package to GitHub Packages and creates the release with the standalone files (`.github/workflows/release-orca-react.yml`).

apps/web serves a dev-only example at `/embed-demo` (`apps/web/src/dev/EmbedDemo.tsx`): two instances side by side in a host page, one of them restricted.
