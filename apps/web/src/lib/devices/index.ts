import { createDuetDriver } from "./duet";
import { HostClient } from "./http";
import { createMoonrakerDriver } from "./moonraker";
import { createOctoPrintDriver } from "./octoprint";
import { createPrusaLinkDriver } from "./prusalink";
import type { DeviceDriver, LocalDeviceConfig } from "./types";

export function createLocalDriver(cfg: LocalDeviceConfig, viaProxy: boolean): DeviceDriver {
  switch (cfg.kind) {
    case "moonraker":
      return createMoonrakerDriver(new HostClient(cfg.url, viaProxy, { apiKey: cfg.apiKey }));
    case "octoprint":
      return createOctoPrintDriver(new HostClient(cfg.url, viaProxy, { apiKey: cfg.apiKey }));
    case "prusalink":
      return createPrusaLinkDriver(
        new HostClient(cfg.url, viaProxy, { apiKey: cfg.apiKey, username: cfg.username || "maker", password: cfg.password })
      );
    case "duet":
      return createDuetDriver(new HostClient(cfg.url, viaProxy), cfg.password || "");
  }
}

const STORAGE_KEY = "orca_cloud_devices_v1";

export interface StoredDevices {
  devices: LocalDeviceConfig[];
  selectedId: string | null;
}

export function loadStoredDevices(): StoredDevices {
  try {
    const parsed = JSON.parse(localStorage.getItem(STORAGE_KEY) || "{}") as Partial<StoredDevices>;
    return {
      devices: Array.isArray(parsed.devices) ? parsed.devices.filter((d) => d && d.id && d.kind && d.url) : [],
      selectedId: typeof parsed.selectedId === "string" ? parsed.selectedId : null,
    };
  } catch {
    return { devices: [], selectedId: null };
  }
}

export function saveStoredDevices(value: StoredDevices): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(value));
  } catch {
    // ignore quota errors
  }
}
