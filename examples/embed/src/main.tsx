import { StrictMode, useState } from "react";
import { createRoot } from "react-dom/client";
import { OrcaSlicer, type OrcaSliceResult } from "@lordbagel42/orca-react";
import "@lordbagel42/orca-react/styles.css";
import { atlantisTheme } from "./atlantisTheme";

// A host page with a restricted slicer: Prepare and Preview only, no downloads, one plate, no engine
// settings, a fixed printer and three settings. Every API request goes to this app's own /orca route,
// which adds the API key on the server.
const css = `
html, body, #root { height: 100%; margin: 0; }
body { background: #0a0a0b; color: #e4e4e7; font: 14px/1.5 system-ui, sans-serif; }
.host { height: 100%; display: flex; flex-direction: column; }
.host-bar { display: flex; align-items: center; gap: 16px; padding: 8px 16px; border-bottom: 1px solid #27272a; }
.host-bar h1 { margin: 0; font-size: 16px; }
.host-slicer { flex: 1; min-height: 0; }
.host-bar label { margin-left: auto; display: flex; gap: 6px; align-items: center; }
`;

function App() {
  const [stats, setStats] = useState<OrcaSliceResult["stats"] | null>(null);
  const [theme, setTheme] = useState(() => new URLSearchParams(location.search).get("theme") ?? "atlantis");
  return (
    <div className="host">
      <style>{css}</style>
      <header className="host-bar">
        <h1>Embed example</h1>
        <span data-host-stats>
          {stats ? `Sliced: ${stats.printTimeLabel}, ${stats.filamentGrams} g, ${stats.layers} layers` : "Not sliced yet"}
        </span>
        <label>
          Theme
          <select value={theme} onChange={(e) => setTheme(e.target.value)}>
            <option value="atlantis">Atlantis</option>
            <option value="default">Default</option>
          </select>
        </label>
      </header>
      <div className="host-slicer">
        <OrcaSlicer
          api={{ baseUrl: "/orca" }}
          persistence={false}
          theme={theme === "atlantis" ? atlantisTheme : undefined}
          features={{ tabs: ["prepare", "preview"], export: false, multiPlate: false, backendSettings: false }}
          profiles={{ printers: [{ vendor: "BBL", name: "Bambu Lab A1 mini 0.4 nozzle" }], lockPrinter: true }}
          settings={{ visible: ["layer_height", "sparse_infill_density", "enable_support"] }}
          onSliced={(result) => setStats(result.stats)}
        />
      </div>
    </div>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>
);
