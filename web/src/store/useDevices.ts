import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { BambuCloudAPI } from "./useBambuCloud";
import { createBambuDriver } from "../lib/devices/bambu";
import { detectPrinterProxy, normalizeHostUrl } from "../lib/devices/http";
import { createLocalDriver, loadStoredDevices, saveStoredDevices, type StoredDevices } from "../lib/devices";
import type { DeviceDriver, DeviceKind, DeviceSnapshot, LocalDeviceConfig } from "../lib/devices/types";

export interface DeviceEntry {
  /** "bambu:<serial>" or "local:<id>" */
  id: string;
  kind: DeviceKind;
  name: string;
  subtitle: string;
  online: boolean | null;
  local?: LocalDeviceConfig;
}

const POLL_MS = 2000;

/**
 * Printers shown in the Device tab: Bambu printers from the connected
 * bambu-api account plus LAN printers saved in this browser. Polls the
 * selected printer while `active` is true.
 */
export function useDevices(bambu: BambuCloudAPI, active: boolean) {
  const [stored, setStored] = useState<StoredDevices>(() => loadStoredDevices());
  const [viaProxy, setViaProxy] = useState<boolean | null>(null);
  const [snapshot, setSnapshot] = useState<DeviceSnapshot | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState<string | null>(null);
  const pollNow = useRef<() => void>(() => {});

  useEffect(() => {
    void detectPrinterProxy().then(setViaProxy);
  }, []);

  const commit = useCallback((updater: (prev: StoredDevices) => StoredDevices) => {
    setStored((prev) => {
      const next = updater(prev);
      saveStoredDevices(next);
      return next;
    });
  }, []);

  const entries: DeviceEntry[] = useMemo(() => {
    const out: DeviceEntry[] = [];
    if (bambu.isConnected) {
      for (const p of bambu.state.printers) {
        out.push({ id: `bambu:${p.serial}`, kind: "bambu", name: p.name, subtitle: `Bambu ${p.model} · ${p.serial}`, online: p.online });
      }
    }
    for (const d of stored.devices) {
      out.push({ id: `local:${d.id}`, kind: d.kind, name: d.name, subtitle: d.url.replace(/^https?:\/\//, ""), online: null, local: d });
    }
    return out;
  }, [bambu.isConnected, bambu.state.printers, stored.devices]);

  const selected = entries.find((e) => e.id === stored.selectedId) || entries[0] || null;

  const onlineRef = useRef(true);
  onlineRef.current = selected?.online !== false;

  const driver: DeviceDriver | null = useMemo(() => {
    if (!selected) return null;
    if (selected.kind === "bambu") {
      const sn = selected.id.slice(6);
      const p = bambu.state.printers.find((x) => x.serial === sn);
      return createBambuDriver(bambu.state.apiBase, bambu.state.credential, sn, p?.model || "", () => onlineRef.current);
    }
    if (!selected.local || viaProxy === null) return null;
    return createLocalDriver(selected.local, viaProxy);
    // Recreate only when the connection identity changes, not on every printer-list refresh.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selected?.id, selected?.local, bambu.state.apiBase, bambu.state.credential, viaProxy]);

  useEffect(() => {
    setSnapshot(null);
    setError(null);
  }, [driver]);

  useEffect(() => {
    if (!driver || !active) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const tick = async () => {
      if (timer) clearTimeout(timer);
      timer = null;
      if (document.visibilityState === "visible") {
        try {
          const snap = await driver.poll();
          if (cancelled) return;
          setSnapshot(snap);
          setError(null);
        } catch (err) {
          if (cancelled) return;
          setError(err instanceof Error ? err.message : String(err));
        }
      }
      if (!cancelled) timer = setTimeout(tick, POLL_MS);
    };
    pollNow.current = () => void tick();
    void tick();
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
      pollNow.current = () => {};
    };
  }, [driver, active]);

  /** Runs a printer command, reports failures, and refreshes state soon after. */
  const run = useCallback(
    async <T,>(label: string, fn: (d: DeviceDriver) => Promise<T>): Promise<T | undefined> => {
      if (!driver) return undefined;
      setPending(label);
      try {
        const result = await fn(driver);
        setTimeout(() => pollNow.current(), 400);
        return result;
      } catch (err) {
        setError(`${label}: ${err instanceof Error ? err.message : String(err)}`);
        return undefined;
      } finally {
        setPending(null);
      }
    },
    [driver]
  );

  const select = useCallback((id: string) => commit((prev) => ({ ...prev, selectedId: id })), [commit]);

  const saveLocalDevice = useCallback(
    (cfg: Omit<LocalDeviceConfig, "id"> & { id?: string }) => {
      const id = cfg.id || Math.random().toString(36).slice(2, 10);
      const device: LocalDeviceConfig = { ...cfg, id, url: normalizeHostUrl(cfg.url), name: cfg.name.trim() || cfg.url };
      commit((prev) => ({
        devices: prev.devices.some((d) => d.id === id) ? prev.devices.map((d) => (d.id === id ? device : d)) : [...prev.devices, device],
        selectedId: `local:${id}`,
      }));
      return device;
    },
    [commit]
  );

  const removeLocalDevice = useCallback(
    (id: string) =>
      commit((prev) => ({
        devices: prev.devices.filter((d) => d.id !== id),
        selectedId: prev.selectedId === `local:${id}` ? null : prev.selectedId,
      })),
    [commit]
  );

  return {
    entries,
    selected,
    driver,
    snapshot,
    error,
    pending,
    viaProxy,
    run,
    select,
    saveLocalDevice,
    removeLocalDevice,
    clearError: () => setError(null),
  };
}

export type DevicesAPI = ReturnType<typeof useDevices>;
