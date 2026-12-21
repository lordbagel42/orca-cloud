import { useState } from "react";
import { OrcaSlicer, type OrcaSliceResult } from "@lordbagel42/orca-react";

// Dev-only example at /embed-demo: two <OrcaSlicer> instances inside a host layout that has its own
// --accent. The right one is the "dumbed down" embed: Prepare and Preview only, no exports, one
// plate, no engine settings, a fixed printer and three settings.
const HOST_CSS = `
.embed-demo { --accent: #f97316; height: 100%; display: flex; flex-direction: column; gap: 12px; padding: 12px; box-sizing: border-box; background: #f4f1ec; color: #1c1917; font: 14px/1.5 Georgia, serif; overflow: auto; }
.embed-demo-header { display: flex; align-items: center; gap: 12px; }
.embed-demo-header h1 { margin: 0; font-size: 20px; }
.embed-demo-button { background: var(--accent); color: #fff; border: 0; border-radius: 999px; padding: 6px 14px; font: inherit; cursor: pointer; }
.embed-demo-grid { flex: 1; min-height: 640px; display: grid; grid-template-columns: 1fr 1fr; gap: 12px; }
.embed-demo-card { display: flex; flex-direction: column; min-width: 0; border: 2px solid var(--accent); border-radius: 12px; overflow: hidden; background: #fff; }
.embed-demo-card h2 { margin: 0; padding: 6px 12px; font-size: 15px; }
.embed-demo-frame { flex: 1; min-height: 0; }
.embed-demo-log { margin: 0; padding: 6px 12px; font: 12px/1.4 ui-monospace, monospace; color: #57534e; }
`;

export function EmbedDemo() {
  const [lastSlice, setLastSlice] = useState<OrcaSliceResult["stats"] | null>(null);
  return (
    <div className="embed-demo">
      <style>{HOST_CSS}</style>
      <header className="embed-demo-header">
        <h1>Host app</h1>
        <button className="embed-demo-button" type="button">
          Host button
        </button>
        <span>This page has its own --accent and fonts; the slicers below must not change them.</span>
      </header>
      <div className="embed-demo-grid">
        <section className="embed-demo-card" data-demo="full">
          <h2>Full workspace, blue theme</h2>
          <div className="embed-demo-frame">
            <OrcaSlicer
              api={{ baseUrl: "/api" }}
              persistence={{ key: "embed-demo-full" }}
              theme={{ accent: "#3b82f6", "accent-hover": "#2563eb", "accent-text": "#60a5fa", "accent-tint": "rgba(59, 130, 246, 0.14)" }}
            />
          </div>
        </section>
        <section className="embed-demo-card" data-demo="restricted">
          <h2>Restricted embed</h2>
          <div className="embed-demo-frame">
            <OrcaSlicer
              api={{ baseUrl: "/api" }}
              persistence={{ key: "embed-demo-restricted" }}
              features={{ tabs: ["prepare", "preview"], export: false, multiPlate: false, backendSettings: false }}
              profiles={{ printers: [{ vendor: "BBL", name: "Bambu Lab A1 mini 0.4 nozzle" }], lockPrinter: true }}
              settings={{ visible: ["layer_height", "sparse_infill_density", "enable_support"] }}
              onSliced={(result) => setLastSlice(result.stats)}
            />
          </div>
          <p className="embed-demo-log" data-demo-log>
            onSliced: {lastSlice ? `${lastSlice.printTimeLabel} · ${lastSlice.filamentGrams} g · ${lastSlice.layers} layers` : "—"}
          </p>
        </section>
      </div>
    </div>
  );
}
