import { Cloud, RefreshCw } from "lucide-react";
import type { WorkspaceAPI } from "@lordbagel42/orca-react";
import type { BambuCloudAPI } from "../store/useBambuCloud";
import { mapBambuModelToMachineName } from "../lib/bambuApi";

/** Top bar pill that opens the Bambu Cloud dialog and shows the selected printer. */
export function BambuCloudPill({ bambu, onOpen }: { bambu: BambuCloudAPI; onOpen: () => void }) {
  return (
    <button
      className="status-pill"
      onClick={onOpen}
      title={
        bambu.isConnected
          ? `Bambu Cloud connected (${bambu.selectedPrinter?.name || bambu.state.account?.name || "Account"}) — saved in browser`
          : "Connect Bambu Cloud printers (bambuapi.raygen.dev, stored locally in browser)"
      }
      aria-label={bambu.isConnected ? "Bambu Cloud connected" : "Connect Bambu Cloud"}
    >
      {bambu.isConnected ? (
        <span className={`status-dot ${bambu.selectedPrinter?.online === false ? "offline" : ""}`} />
      ) : (
        <Cloud size={12} color="var(--text-muted)" />
      )}
      <span className="mono">
        {bambu.isConnected
          ? bambu.selectedPrinter?.name || bambu.state.account?.name || "Bambu"
          : "Bambu"}
      </span>
    </button>
  );
}

/** Sidebar switcher for the browser-saved Bambu Cloud printers (when connected). */
export function BambuPrinterSwitcher({
  ws,
  bambu,
  onManage,
}: {
  ws: WorkspaceAPI;
  bambu: BambuCloudAPI;
  onManage: () => void;
}) {
  if (!bambu.isConnected || bambu.state.printers.length === 0) return null;
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", fontSize: 10.5, color: "var(--text-muted)" }}>
        <span style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
          <Cloud size={11} color="var(--accent-text)" /> My Bambu Printers
        </span>
        <button
          className="btn btn-ghost"
          style={{ height: 18, padding: "0 4px", fontSize: 10.5 }}
          onClick={onManage}
        >
          Manage
        </button>
      </div>
      <div style={{ display: "flex", flexWrap: "wrap", gap: 4 }}>
        {bambu.state.printers.map((bp) => {
          const active = bambu.selectedPrinter?.serial === bp.serial;
          const live = bambu.state.printerStates[bp.serial];
          return (
            <button
              key={bp.serial}
              className={`btn btn-sm ${active ? "btn-primary" : ""}`}
              style={{ height: 24, fontSize: 11, padding: "0 8px", flex: "1 1 auto" }}
              onClick={() => {
                bambu.selectPrinter(bp.serial);
                const machineName = mapBambuModelToMachineName(bp.model, live?.nozzleDiameter);
                ws.setPrinter({ vendor: "BBL", name: machineName });
              }}
              title={`${bp.name} (${bp.model}) · ${bp.online ? live?.gcodeState || bp.status || "Online" : "Offline"}`}
            >
              <span
                className={`status-dot ${bp.online ? "" : "offline"}`}
                style={{
                  width: 6,
                  height: 6,
                  ...(active && bp.online ? { background: "var(--accent-fg)" } : {}),
                }}
              />
              <span style={{ overflow: "hidden", textOverflow: "ellipsis" }}>{bp.name}</span>
            </button>
          );
        })}
      </div>
    </div>
  );
}

/** Filament header button that loads the selected Bambu printer's AMS trays into the filament slots. */
export function AmsSyncButton({ ws, bambu }: { ws: WorkspaceAPI; bambu: BambuCloudAPI }) {
  if (!bambu.isConnected || !bambu.selectedPrinter) return null;
  const syncing = bambu.syncingSerial === bambu.selectedPrinter.serial;
  return (
    <button
      className="btn btn-sm"
      style={{ height: 22, padding: "0 6px", fontSize: 11 }}
      disabled={syncing}
      onClick={async () => {
        const sn = bambu.selectedPrinter!.serial;
        const live = (await bambu.refreshPrinterState(sn, true)) || bambu.state.printerStates[sn];
        if (live?.amsTrays?.length) {
          ws.syncFilamentsFromAms(live.amsTrays);
        } else {
          ws.notify("No loaded AMS or external spool filaments reported by printer", "info");
        }
      }}
      title={`Sync loaded AMS filaments from ${bambu.selectedPrinter.name}`}
    >
      <RefreshCw size={10} className={syncing ? "spin" : ""} />
      AMS
    </button>
  );
}
