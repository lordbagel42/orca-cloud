import { useState } from "react";
import { Printer } from "lucide-react";
import { OrcaSlicer, useOrcaSlicer, type OrcaExtraTab } from "@lordbagel42/orca-react";
import { useBambuCloud, type BambuCloudAPI } from "./store/useBambuCloud";
import { useDevices, type DevicesAPI } from "./store/useDevices";
import { DeviceView } from "./components/DeviceView";
import { BambuCloudModal } from "./components/BambuCloudModal";
import { PrintPlateModal } from "./components/PrintPlateModal";
import { AmsSyncButton, BambuCloudPill, BambuPrinterSwitcher } from "./components/BambuSlots";

/** The full Orca Cloud app: every library feature, plus the Device tab and Bambu Cloud through the slots. */
export function App() {
  const bambu = useBambuCloud();
  const [tab, setTab] = useState("prepare");
  const devices = useDevices(bambu, tab === "device");
  const [bambuOpen, setBambuOpen] = useState(false);
  const [printOpen, setPrintOpen] = useState(false);
  const openBambu = () => setBambuOpen(true);
  const openPrint = () => setPrintOpen(true);

  const deviceTab: OrcaExtraTab = {
    id: "device",
    label: "Device",
    icon: <Printer size={13} />,
    render: (ws) => (
      <DeviceView ws={ws} bambu={bambu} devices={devices} onOpenBambuCloud={openBambu} onOpenPrintPlate={openPrint} />
    ),
  };

  return (
    <OrcaSlicer
      api={{ baseUrl: "/api" }}
      features={{ tabs: ["prepare", "preview", "device", "calibration"] }}
      extraTabs={[deviceTab]}
      onTabChange={setTab}
      topBarActions={<BambuCloudPill bambu={bambu} onOpen={openBambu} />}
      sidebarPrinterExtras={(ws) => <BambuPrinterSwitcher ws={ws} bambu={bambu} onManage={openBambu} />}
      sidebarFilamentActions={(ws) => <AmsSyncButton ws={ws} bambu={bambu} />}
      onPrintPlate={openPrint}
    >
      <BambuDialogs
        bambu={bambu}
        devices={devices}
        bambuOpen={bambuOpen}
        printOpen={printOpen}
        onCloseBambu={() => setBambuOpen(false)}
        onClosePrint={() => setPrintOpen(false)}
        onOpenBambu={openBambu}
      />
    </OrcaSlicer>
  );
}

function BambuDialogs({
  bambu,
  devices,
  bambuOpen,
  printOpen,
  onCloseBambu,
  onClosePrint,
  onOpenBambu,
}: {
  bambu: BambuCloudAPI;
  devices: DevicesAPI;
  bambuOpen: boolean;
  printOpen: boolean;
  onCloseBambu: () => void;
  onClosePrint: () => void;
  onOpenBambu: () => void;
}) {
  const ws = useOrcaSlicer();
  return (
    <>
      <BambuCloudModal open={bambuOpen} onClose={onCloseBambu} bambu={bambu} ws={ws} />
      <PrintPlateModal
        open={printOpen}
        onClose={onClosePrint}
        onOpenConnect={onOpenBambu}
        bambu={bambu}
        devices={devices}
        ws={ws}
      />
    </>
  );
}
