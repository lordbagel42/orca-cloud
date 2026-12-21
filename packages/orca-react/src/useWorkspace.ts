import { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type RefObject } from "react";
import type {
  OrcaValue,
  PrepareTool,
  PreviewColorScheme,
  SceneObject,
  SettingTabId,
  SubPartType,
  WorkspaceTab,
} from "./types";
import { getObjectWorldBounds, type PrimitiveKind } from "./lib/geometry";
import { ALL_FEATURE_TYPES, formatDuration } from "./lib/gcode";
import type { CalibrationId } from "./lib/calibration";
import { OrcaSession, type OrcaExport, type OrcaSessionOptions, type OrcaSessionState } from "./session";
import type { OrcaExportKind, ResolvedOrcaConfig } from "./config";
import type { ParsedGcode, SliceJobRecord } from "./types";

/** Camera views the viewport can jump to. */
export type CameraPresetId = "iso" | "top" | "bottom" | "front" | "back" | "left" | "right" | "fit";

/** A file an export produced, with what kind of file it is. */
export interface OrcaExportFile extends OrcaExport {
  kind: OrcaExportKind;
}

/** What `onSliced` receives after every successful slice. */
export interface OrcaSliceResult {
  job: SliceJobRecord;
  stats: {
    printTimeSeconds: number;
    /** As Orca formats it, such as "33m 5s". */
    printTimeLabel: string;
    filamentGrams: number;
    filamentMeters: number;
    layers: number;
    /** Width, depth and height in mm of the visible objects on the sliced plate, as placed. */
    sizeMm: [number, number, number];
  };
  /**
   * OrcaSlicer's warnings for a slice that succeeded anyway, such as "It seems object gear has a
   * floating cantilever. Please re-orient the object or enable support generation." Slices that
   * OrcaSlicer refuses, such as one with a floating part, fail and reach `onError` instead.
   */
  warnings: string[];
  /** The sliced G-code text. */
  getGcode: () => Promise<string>;
  /** The sliced plate as Orca's `.gcode.3mf`, downloaded on the first call. */
  getSliced3mf: () => Promise<Uint8Array>;
}

/** Host callbacks; the hook always calls the latest ones. */
export interface WorkspaceCallbacks {
  onSliced?: (result: OrcaSliceResult) => void;
  onExport?: (file: OrcaExportFile) => void;
  onChange?: (state: OrcaSessionState) => void;
  onError?: (message: string) => void;
  onTabChange?: (tab: WorkspaceTab) => void;
}

export interface WorkspaceOptions {
  config: ResolvedOrcaConfig;
  /** The instance's root element: keyboard shortcuts, narrow layout and popover positions are relative to it. */
  rootRef: RefObject<HTMLElement | null>;
  /** Read once, when the session is created. */
  session?: Omit<OrcaSessionOptions, "onNotify" | "onSliced">;
  callbacks?: RefObject<WorkspaceCallbacks>;
}

// Mounted instances, so that shortcuts typed with focus on the page body only act when there is one.
const mountedRoots = new Set<HTMLElement>();

/** Below this width the sidebar becomes a drawer, as in the stylesheet's container queries. */
const NARROW_WIDTH = 960;

export interface ToastNotice {
  id: number;
  message: string;
  kind: "info" | "error" | "success";
}

function halfHeight(obj: SceneObject): number {
  return Number((obj.geometry.bounds.size[2] / 2).toFixed(2));
}

export function useWorkspace({ config, rootRef, session: sessionOptions, callbacks }: WorkspaceOptions) {
  const configRef = useRef(config);
  configRef.current = config;
  const cbs = (): WorkspaceCallbacks => callbacks?.current ?? {};

  const [tab, setTabState] = useState<WorkspaceTab>(() => (config.tabs.includes("prepare") ? "prepare" : config.tabs[0]));
  const setTab = useCallback((next: WorkspaceTab) => {
    if (configRef.current.tabs.includes(next)) setTabState(next);
  }, []);
  useEffect(() => {
    if (!config.tabs.includes(tab)) setTabState(config.tabs.includes("prepare") ? "prepare" : config.tabs[0]);
  }, [config.tabs, tab]);
  useEffect(() => {
    cbs().onTabChange?.(tab);
  }, [tab]);

  const rootWidth = useCallback(
    () => rootRef.current?.clientWidth || (typeof window !== "undefined" ? window.innerWidth : NARROW_WIDTH),
    [rootRef]
  );
  /** The root's box in viewport coordinates; fixed popovers inside the root are positioned relative to it. */
  const rootRect = useCallback((): { left: number; top: number; width: number; height: number } => {
    const el = rootRef.current;
    if (el) {
      const r = el.getBoundingClientRect();
      return { left: r.left, top: r.top, width: r.width, height: r.height };
    }
    return { left: 0, top: 0, width: window.innerWidth, height: window.innerHeight };
  }, [rootRef]);

  const [sidebarOpen, setSidebarOpen] = useState(true);
  useLayoutEffect(() => {
    if (rootWidth() < NARROW_WIDTH) setSidebarOpen(false);
    const el = rootRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => {
      if (rootWidth() < NARROW_WIDTH) setSidebarOpen(false);
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [rootRef, rootWidth]);

  useEffect(() => {
    const el = rootRef.current;
    if (!el) return;
    mountedRoots.add(el);
    return () => {
      mountedRoots.delete(el);
    };
  }, [rootRef]);
  const [processScope, setProcessScope] = useState<"global" | "objects">("global");
  const [settingTab, setSettingTab] = useState<SettingTabId>("quality");
  const [advancedMode, setAdvancedMode] = useState(false);

  // Prepare Tools
  const [tool, setTool] = useState<PrepareTool>("select");
  const [showOverhangs, setShowOverhangs] = useState(false);
  const [wireframe, setWireframe] = useState(false);
  const [cutHeight, setCutHeight] = useState<number>(10);
  const [paintMode, setPaintMode] = useState<"enforce" | "block" | "erase">("enforce");
  const [paintBrushRadius, setPaintBrushRadius] = useState<number>(3.5);
  const [paintFilamentIndex, setPaintFilamentIndex] = useState<number>(0);
  const [measurePoints, setMeasurePoints] = useState<Array<[number, number, number]>>([]);

  // Preview Controls
  const [colorScheme, setColorScheme] = useState<PreviewColorScheme>("line_type");
  const [layerTop, setLayerTop] = useState<number>(0);
  const [layerBottom, setLayerBottom] = useState<number>(0);
  const [moveIndex, setMoveIndex] = useState<number>(0);
  const [hiddenFeatures, setHiddenFeatures] = useState<Set<string>>(() => new Set(["Travel"]));
  const [showRetractions, setShowRetractions] = useState(false);
  const [showSeams, setShowSeams] = useState(true);
  const [showNozzle, setShowNozzle] = useState(true);
  const [showGhost, setShowGhost] = useState(false);
  const [realisticGloss, setRealisticGloss] = useState(true);
  const [dimLowerLayers, setDimLowerLayers] = useState(false);
  const [sectionCutEnabled, setSectionCutEnabled] = useState(false);
  const [sectionCutAxis, setSectionCutAxis] = useState<"x" | "y" | "z">("y");
  const [sectionCutPosition, setSectionCutPosition] = useState<number>(90);
  const [isPlaying, setIsPlaying] = useState(false);
  const [playSpeed, setPlaySpeed] = useState<number>(8);

  // Toast
  const [toast, setToast] = useState<ToastNotice | null>(null);
  const toastTimer = useRef<number | null>(null);

  const notify = useCallback((message: string, kind: ToastNotice["kind"] = "info") => {
    if (kind === "error") cbs().onError?.(message);
    if (toastTimer.current) window.clearTimeout(toastTimer.current);
    setToast({ id: Date.now(), message, kind });
    toastTimer.current = window.setTimeout(() => setToast(null), kind === "error" ? 9000 : 4200);
  }, []);

  // Profiles, plates, history, backend and slicing live in the session; this hook adds the UI around it.
  const [session] = useState(
    () =>
      new OrcaSession({
        ...sessionOptions,
        onNotify: notify,
        onSliced: (parsed, job) => {
          const maxL = Math.max(0, parsed.layers.length - 1);
          setLayerBottom(0);
          setLayerTop(maxL);
          setMoveIndex(parsed.layers[maxL]?.endSegment ?? parsed.segmentCount);
          setSectionCutEnabled(false);
          setSectionCutPosition(Number(((parsed.bounds.min[1] + parsed.bounds.max[1]) * 0.5).toFixed(1)));
          setIsPlaying(false);
          setTab("preview");
          cbs().onSliced?.(sliceResult(session, parsed, job));
        },
      })
  );
  useEffect(() => {
    session.start();
    return session.dispose;
  }, [session]);
  useEffect(() => {
    session.setLockedProcessSettings(config.lockedSettings);
  }, [session, config.lockedSettings]);
  const state = useSyncExternalStore(session.subscribe, session.getState);
  useEffect(() => {
    cbs().onChange?.(state);
  }, [state]);

  // Within-instance messages: the file picker, the shortcuts dialog and camera presets.
  const fileInputRef = useRef<HTMLInputElement>(null);
  const openImportDialog = useCallback(() => {
    if (configRef.current.import) fileInputRef.current?.click();
  }, []);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const cameraListeners = useRef(new Set<(preset: CameraPresetId) => void>());
  const requestCameraPreset = useCallback((preset: CameraPresetId) => {
    for (const listener of cameraListeners.current) listener(preset);
  }, []);
  const onCameraPreset = useCallback((listener: (preset: CameraPresetId) => void) => {
    cameraListeners.current.add(listener);
    return () => {
      cameraListeners.current.delete(listener);
    };
  }, []);
  const { plates, activePlateId, selectedObjectId, selectedSubPartId, parsedGcode, sliceStale, slicing } = state;
  const {
    undo,
    redo,
    cloneSelected,
    arrangeActivePlate,
    autoOrientSelectedNative,
    deleteSelected,
    deleteAllObjectsOnPlate,
  } = session;

  const activePlate = plates.find((p) => p.id === activePlateId) || plates[0];
  const selectedObject = activePlate?.objects.find((o) => o.id === selectedObjectId) || null;
  const selectedSubPart = selectedObject?.subParts.find((s) => s.id === selectedSubPartId) || null;

  const addPrimitive = useCallback(
    (kind: PrimitiveKind, size?: number) => {
      setCutHeight(halfHeight(session.addPrimitive(kind, size)));
    },
    [session]
  );

  const addTextEmboss = useCallback(
    (text: string, heightMm: number, depthMm: number) => {
      setCutHeight(halfHeight(session.addTextEmboss(text, heightMm, depthMm)));
    },
    [session]
  );

  const importFiles = useCallback(
    async (files: FileList | File[]) => {
      const added = await session.importFiles(files);
      if (added.length > 0) {
        setCutHeight(halfHeight(added[added.length - 1]));
        setTab("prepare");
      }
    },
    [session]
  );

  const cutSelectedAtZ = useCallback(
    (zMm: number, mode: "both" | "upper" | "lower") => {
      if (session.cutSelectedAtZ(zMm, mode)) setTool("select");
    },
    [session]
  );

  const addSubPartToSelected = useCallback(
    (subtype: SubPartType, shape?: "cube" | "cylinder" | "sphere") => {
      if (session.addSubPartToSelected(subtype, shape)) setProcessScope("objects");
    },
    [session]
  );

  const newProject = useCallback(() => {
    session.newProject();
    setTab("prepare");
  }, [session]);

  // Process override helpers (Global or Selected Object / SubPart)
  const setSettingValue = useCallback(
    (key: string, value: OrcaValue | undefined) => session.setSettingValue(key, value, processScope),
    [session, processScope]
  );

  const applyCalibration = useCallback(
    (id: CalibrationId, params: Record<string, number | string>) => {
      setCutHeight(halfHeight(session.applyCalibration(id, params)));
      setTab("prepare");
    },
    [session]
  );

  // Exports go to the host's onExport, or else download in the browser. Disabled kinds do nothing.
  const saveExport = useCallback((kind: OrcaExportKind, file: OrcaExport | null) => {
    if (!file) return;
    const onExport = cbs().onExport;
    if (onExport) onExport({ ...file, kind });
    else triggerBlobDownload(file.blob, file.fileName);
  }, []);
  const exportPlateSTLFile = useCallback(() => {
    if (configRef.current.exports.stl) saveExport("stl", session.exportPlateSTLFile());
  }, [session, saveExport]);
  const exportSelectedObjectSTL = useCallback(() => {
    if (configRef.current.exports.stl) saveExport("stl", session.exportSelectedObjectSTL());
  }, [session, saveExport]);
  const exportProject3MFFile = useCallback(() => {
    if (configRef.current.exports.project3mf) saveExport("project3mf", session.exportProject3MFFile());
  }, [session, saveExport]);
  const exportSlicedGcodeFile = useCallback(() => {
    if (configRef.current.exports.gcode) saveExport("gcode", session.exportSlicedGcodeFile());
  }, [session, saveExport]);
  const exportSliced3MFFile = useCallback(async () => {
    if (configRef.current.exports.sliced3mf) saveExport("sliced3mf", await session.exportSliced3MFFile());
  }, [session, saveExport]);

  const sliceActivePlate = useCallback(async () => {
    if (activePlate.objects.some((o) => o.visible) && rootWidth() < NARROW_WIDTH) {
      setSidebarOpen(false);
    }
    await session.sliceActivePlate();
  }, [session, activePlate, rootWidth]);

  // Preview playback loop
  useEffect(() => {
    if (!isPlaying || !parsedGcode) return;
    const layer = parsedGcode.layers[layerTop];
    if (!layer) {
      setIsPlaying(false);
      return;
    }
    const raf = window.setInterval(() => {
      setMoveIndex((prev) => {
        const next = prev + playSpeed;
        if (next >= layer.endSegment) {
          if (layerTop < parsedGcode.layers.length - 1) {
            const nextL = layerTop + 1;
            setLayerTop(nextL);
            return parsedGcode.layers[nextL].startSegment;
          }
          setIsPlaying(false);
          return layer.endSegment;
        }
        return next;
      });
    }, 33);
    return () => window.clearInterval(raf);
  }, [isPlaying, parsedGcode, layerTop, playSpeed]);

  const toggleFeatureVisibility = useCallback((feature: string) => {
    setHiddenFeatures((prev) => {
      const next = new Set(prev);
      if (next.has(feature)) next.delete(feature);
      else next.add(feature);
      return next;
    });
  }, []);

  // OrcaSlicer desktop keyboard shortcuts. The handler is rebuilt every render and read through a ref.
  const keyHandlerRef = useRef<(e: KeyboardEvent) => void>(() => {});
  {
    const emitCamera = requestCameraPreset;
    const cfg = config;
    const toolOn = (id: Parameters<typeof cfg.tools.has>[0]) => cfg.tools.has(id);
    const builtinTab = tab === "prepare" || tab === "preview" || tab === "calibration";

    keyHandlerRef.current = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      const editing =
        target &&
        (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.tagName === "SELECT" || target.isContentEditable);
      if (editing) return;

      const mod = e.metaKey || e.ctrlKey;
      const key = e.key;
      const k = key.toLowerCase();

      // OrcaSlicer desktop Tab: toggle Prepare <-> Preview (auto-slices if unsliced/stale with models loaded)
      if (key === "Tab" && !mod && !e.altKey && builtinTab && cfg.tabs.includes("preview")) {
        e.preventDefault();
        if (tab === "preview") {
          setTab("prepare");
        } else {
          const hasVisible = activePlate.objects.some((o) => o.visible);
          if (hasVisible && (!parsedGcode || sliceStale)) {
            if (!slicing) void sliceActivePlate();
          } else {
            setTab("preview");
          }
        }
        return;
      }

      if (key === "?" || (e.shiftKey && key === "/")) {
        e.preventDefault();
        setShortcutsOpen((v) => !v);
        return;
      }

      if (mod && k === "z") {
        e.preventDefault();
        if (e.shiftKey) redo();
        else undo();
        return;
      }
      if (mod && k === "y") {
        e.preventDefault();
        redo();
        return;
      }
      if (mod && k === "k") {
        e.preventDefault();
        if (toolOn("clone")) cloneSelected(1);
        return;
      }
      if (mod && k === "i") {
        e.preventDefault();
        openImportDialog();
        return;
      }
      if (mod && k === "g") {
        e.preventDefault();
        if (parsedGcode) exportSlicedGcodeFile();
        return;
      }
      if (mod && k === "b") {
        e.preventDefault();
        setSidebarOpen((v) => !v);
        return;
      }
      if (mod && (k === "r" || (e.shiftKey && k === "s"))) {
        e.preventDefault();
        if (!slicing) sliceActivePlate();
        return;
      }

      if (mod || e.altKey) return;

      // OrcaSlicer desktop camera view number keys (0=Iso, 1=Top, 2=Bottom, 3=Front, 4=Back, 5=Left, 6=Right)
      if (tab === "prepare" || tab === "preview") {
        if (key === "0") { emitCamera("iso"); return; }
        if (key === "1") { emitCamera("top"); return; }
        if (key === "2") { emitCamera("bottom"); return; }
        if (key === "3") { emitCamera("front"); return; }
        if (key === "4") { emitCamera("back"); return; }
        if (key === "5") { emitCamera("left"); return; }
        if (key === "6") { emitCamera("right"); return; }
        if (e.shiftKey && k === "f") { e.preventDefault(); emitCamera("fit"); return; }
      }

      if (tab === "prepare") {
        if (k === "escape") { setTool("select"); setMeasurePoints([]); }
        else if (k === "m" && selectedObject && toolOn("move")) setTool((t) => (t === "move" ? "select" : "move"));
        else if (k === "r" && selectedObject && toolOn("rotate")) setTool((t) => (t === "rotate" ? "select" : "rotate"));
        else if (k === "s" && selectedObject && toolOn("scale")) setTool((t) => (t === "scale" ? "select" : "scale"));
        else if (k === "f" && selectedObject && toolOn("lay_on_face")) setTool((t) => (t === "lay_on_face" ? "select" : "lay_on_face"));
        else if (k === "c" && selectedObject && toolOn("cut")) setTool((t) => (t === "cut" ? "select" : "cut"));
        else if (k === "l" && selectedObject && toolOn("paint_support")) setTool((t) => (t === "paint_support" ? "select" : "paint_support"));
        else if (k === "p" && selectedObject && toolOn("paint_seam")) setTool((t) => (t === "paint_seam" ? "select" : "paint_seam"));
        else if (k === "n" && selectedObject && toolOn("paint_color")) setTool((t) => (t === "paint_color" ? "select" : "paint_color"));
        else if (k === "v" && selectedObject && toolOn("variable_layer")) setTool((t) => (t === "variable_layer" ? "select" : "variable_layer"));
        else if (k === "t" && toolOn("text_emboss")) setTool((t) => (t === "text_emboss" ? "select" : "text_emboss"));
        else if (k === "u" && toolOn("measure")) { setMeasurePoints([]); setTool((t) => (t === "measure" ? "select" : "measure")); }
        else if (k === "a" && toolOn("arrange")) arrangeActivePlate();
        else if (k === "o" && selectedObject && toolOn("orient")) autoOrientSelectedNative();
        else if (k === "w") setWireframe((v) => !v);
        else if (k === "h" && toolOn("overhangs")) setShowOverhangs((v) => !v);
        else if (e.shiftKey && (key === "Delete" || key === "Backspace")) deleteAllObjectsOnPlate();
        else if (key === "Delete" || key === "Backspace") deleteSelected();
      } else if (tab === "preview" && parsedGcode) {
        const activeLayer = parsedGcode.layers[layerTop];
        const lStart = activeLayer?.startSegment ?? 0;
        const lEnd = activeLayer?.endSegment ?? parsedGcode.segmentCount;

        if (key === " ") {
          e.preventDefault();
          if (!isPlaying && moveIndex >= lEnd) setMoveIndex(lStart);
          setIsPlaying((v) => !v);
        } else if (key === "ArrowUp") {
          e.preventDefault();
          const step = e.shiftKey ? 10 : 1;
          setLayerTop((l) => {
            const next = Math.min(parsedGcode.layers.length - 1, l + step);
            setMoveIndex(parsedGcode.layers[next]?.endSegment ?? parsedGcode.segmentCount);
            return next;
          });
        } else if (key === "ArrowDown") {
          e.preventDefault();
          const step = e.shiftKey ? 10 : 1;
          setLayerTop((l) => {
            const next = Math.max(layerBottom, l - step);
            setMoveIndex(parsedGcode.layers[next]?.endSegment ?? parsedGcode.segmentCount);
            return next;
          });
        } else if (key === "ArrowRight") {
          e.preventDefault();
          setIsPlaying(false);
          const step = e.shiftKey ? 100 : 10;
          setMoveIndex((m) => Math.min(lEnd, Math.max(lStart, m) + step));
        } else if (key === "ArrowLeft") {
          e.preventDefault();
          setIsPlaying(false);
          const step = e.shiftKey ? 100 : 10;
          setMoveIndex((m) => Math.max(lStart, Math.min(lEnd, m) - step));
        } else if (key === "Home") {
          e.preventDefault();
          setLayerTop(layerBottom);
          setMoveIndex(parsedGcode.layers[layerBottom]?.endSegment ?? 0);
        } else if (key === "End") {
          e.preventDefault();
          const top = Math.max(0, parsedGcode.layers.length - 1);
          setLayerTop(top);
          setMoveIndex(parsedGcode.layers[top]?.endSegment ?? parsedGcode.segmentCount);
        } else if (k === "t") {
          toggleFeatureVisibility("Travel");
        } else if (k === "g") {
          setShowGhost((v) => !v);
        } else if (k === "x") {
          setSectionCutEnabled((v) => !v);
        } else if (k === "h") {
          setShowNozzle((v) => !v);
        }
      }
    };
  }

  /**
   * Whether a key event is meant for this instance: focus is inside its root, or focus is on the
   * page body and this is the only instance on the page. Off when `features.shortcuts` is false.
   */
  const owns = useCallback(
    (target: EventTarget | Element | null) => {
      const root = rootRef.current;
      if (!root) return false;
      if (target instanceof Node && target !== document.body && target !== document.documentElement && target !== document) {
        return root.contains(target);
      }
      return mountedRoots.size === 1 && mountedRoots.has(root);
    },
    [rootRef]
  );

  /** Whether a key or pointer event belongs to this instance, by the same rule as its shortcuts. */
  const ownsEvent = useCallback((e: Event) => owns(e.target instanceof Node ? e.target : document.activeElement), [owns]);

  /** Whether this instance has the page's focus, for input that has no target, such as a 3D mouse. */
  const hasFocus = useCallback(() => owns(document.activeElement), [owns]);

  const acceptsShortcut = useCallback(
    (e: KeyboardEvent) => configRef.current.shortcuts && ownsEvent(e),
    [ownsEvent]
  );

  // Every keydown listener of this instance (the shortcuts here, Escape in dialogs and menus) runs
  // from one place. Keys typed inside the instance are handled on its root and stop there, before
  // they reach the host page's document listeners; keys typed on the page body still reach a single
  // instance through the window.
  const keyListeners = useRef(new Set<(e: KeyboardEvent) => void>());
  const addKeyListener = useCallback((listener: (e: KeyboardEvent) => void) => {
    keyListeners.current.add(listener);
    return () => {
      keyListeners.current.delete(listener);
    };
  }, []);
  useEffect(() => {
    const dispatch = (e: KeyboardEvent) => {
      if (acceptsShortcut(e)) keyHandlerRef.current(e);
      for (const listener of [...keyListeners.current]) listener(e);
    };
    const root = rootRef.current;
    const onRootKeyDown = (e: KeyboardEvent) => {
      dispatch(e);
      e.stopPropagation();
    };
    const onWindowKeyDown = (e: KeyboardEvent) => {
      if (!(e.target instanceof Node && root?.contains(e.target)) && ownsEvent(e)) dispatch(e);
    };
    root?.addEventListener("keydown", onRootKeyDown);
    window.addEventListener("keydown", onWindowKeyDown);
    return () => {
      root?.removeEventListener("keydown", onRootKeyDown);
      window.removeEventListener("keydown", onWindowKeyDown);
    };
  }, [acceptsShortcut, ownsEvent, rootRef]);

  /** Runs a shortcut as if typed in this instance, such as from a 3D mouse button. */
  const runShortcut = useCallback((key: string, mods: { ctrl?: boolean; shift?: boolean } = {}) => {
    if (!configRef.current.shortcuts) return;
    keyHandlerRef.current(new KeyboardEvent("keydown", { key, ctrlKey: mods.ctrl, shiftKey: mods.shift }));
  }, []);

  return {
    ownsEvent,
    hasFocus,
    /** Adds a keydown listener for this instance; it receives keys typed in the instance, and on the page body when this is the only instance. Returns its removal. */
    addKeyListener,
    api: state.api,
    tab, setTab,
    sidebarOpen, setSidebarOpen,
    processScope, setProcessScope,
    settingTab, setSettingTab,
    advancedMode, setAdvancedMode,
    printer: state.printer, setPrinter: session.selectPrinter,
    printerSettings: state.printerSettings,
    printerOverrides: state.printerOverrides, setPrinterOverrides: session.setPrinterOverrides,
    buildVolume: state.buildVolume, setBuildVolume: session.setBuildVolume,
    bedExcludeArea: state.bedExcludeArea,
    machineModel: state.machineModel,
    compatibleProfiles: state.compatibleProfiles,
    process: state.process, setProcess: session.setProcess,
    processSettings: state.processSettings,
    processOverrides: state.processOverrides, setProcessOverrides: session.setProcessOverrides,
    bedType: state.bedType, setBedType: session.setBedType,
    filaments: state.filaments,
    addFilamentSlot: session.addFilamentSlot,
    removeFilamentSlot: session.removeFilamentSlot,
    updateFilamentSlot: session.updateFilamentSlot,
    syncFilamentsFromAms: session.syncFilamentsFromAms,
    flushMatrix: state.flushMatrix, setFlushMatrix: session.setFlushMatrix,
    plates, activePlate, activePlateId, setActivePlateId: session.setActivePlateId,
    addPlate: session.addPlate, duplicateActivePlate: session.duplicateActivePlate, deletePlate: session.deletePlate, newProject,
    selectedObject, selectedObjectId, setSelectedObjectId: session.setSelectedObjectId,
    selectedSubPart, selectedSubPartId, setSelectedSubPartId: session.setSelectedSubPartId,
    tool, setTool,
    showOverhangs, setShowOverhangs,
    wireframe, setWireframe,
    cutHeight, setCutHeight,
    paintMode, setPaintMode,
    paintBrushRadius, setPaintBrushRadius,
    paintFilamentIndex, setPaintFilamentIndex,
    measurePoints, setMeasurePoints,
    canUndo: state.canUndo,
    canRedo: state.canRedo,
    undo, redo,
    addPrimitive, addTextEmboss, importFiles,
    updateObject: session.updateObject, deleteSelected, deleteAllObjectsOnPlate, cloneSelected, mirrorSelected: session.mirrorSelected,
    splitSelectedToObjects: session.splitSelectedToObjects, cutSelectedAtZ,
    arrangeActivePlate, centerSelected: session.centerSelected, dropSelectedToBed: session.dropSelectedToBed,
    repairSelectedNative: session.repairSelectedNative, autoOrientSelectedNative,
    addSubPartToSelected, updateSubPart: session.updateSubPart,
    setSettingValue,
    applyCalibration,
    exportPlateSTLFile, exportSelectedObjectSTL, exportProject3MFFile, exportSlicedGcodeFile, exportSliced3MFFile,
    getSliced3MFBytes: session.getSliced3MFBytes,
    health: state.health, backendOnline: state.backendOnline, backendUrl: state.backendUrl, bearerToken: state.bearerToken,
    updateBackendConnection: session.updateBackendConnection, refreshHealth: session.refreshHealth,
    slicing, sliceStatusText: state.sliceStatusText, sliceActivePlate, currentJob: state.currentJob, parsedGcode, sliceStale,
    colorScheme, setColorScheme,
    layerTop, setLayerTop, layerBottom, setLayerBottom,
    moveIndex, setMoveIndex,
    hiddenFeatures, toggleFeatureVisibility,
    showRetractions, setShowRetractions,
    showSeams, setShowSeams,
    showNozzle, setShowNozzle,
    showGhost, setShowGhost,
    realisticGloss, setRealisticGloss,
    dimLowerLayers, setDimLowerLayers,
    sectionCutEnabled, setSectionCutEnabled,
    sectionCutAxis, setSectionCutAxis,
    sectionCutPosition, setSectionCutPosition,
    isPlaying, setIsPlaying, playSpeed, setPlaySpeed,
    toast, notify,
    allFeatureTypes: ALL_FEATURE_TYPES,
    config,
    session,
    rootRect,
    fileInputRef, openImportDialog,
    shortcutsOpen, setShortcutsOpen,
    requestCameraPreset, onCameraPreset,
    acceptsShortcut, runShortcut,
  };
}

export type WorkspaceAPI = ReturnType<typeof useWorkspace>;

function sliceResult(session: OrcaSession, parsed: ParsedGcode, job: SliceJobRecord): OrcaSliceResult {
  const summary = job.summary;
  const native = summary?.statistics;
  const num = (v: string | undefined) => (v !== undefined && Number.isFinite(Number(v)) ? Number(v) : undefined);
  const printTimeSeconds = native?.time ?? parsed.stats.estimatedTimeSeconds;
  const api = session.getState().api;
  let sliced3mf: Promise<Uint8Array> | null = null;
  return {
    job,
    stats: {
      printTimeSeconds,
      printTimeLabel: summary?.estimated_print_time || (native?.time ? formatDuration(native.time) : parsed.stats.estimatedTimeLabel),
      filamentGrams: num(summary?.filament_used_grams) ?? native?.weight ?? parsed.stats.filamentGrams,
      filamentMeters: (num(summary?.filament_used_mm) ?? parsed.stats.filamentLengthMm) / 1000,
      layers: parsed.layers.length,
      sizeMm: plateSize(session),
    },
    warnings: sliceWarnings(job),
    getGcode: async () => parsed.rawText,
    getSliced3mf: () => {
      sliced3mf ??= api.download3mf(job.id).then(
        async (blob) => new Uint8Array(await blob.arrayBuffer()),
        (err) => {
          sliced3mf = null;
          throw err;
        }
      );
      return sliced3mf;
    },
  };
}

function plateSize(session: OrcaSession): [number, number, number] {
  const { plates, activePlateId } = session.getState();
  const plate = plates.find((p) => p.id === activePlateId) ?? plates[0];
  const bounds = plate.objects.filter((o) => o.visible).map(getObjectWorldBounds);
  if (bounds.length === 0) return [0, 0, 0];
  const round = (v: number) => Math.round(v * 100) / 100;
  return [0, 1, 2].map((axis) =>
    round(Math.max(...bounds.map((b) => b.max[axis])) - Math.min(...bounds.map((b) => b.min[axis])))
  ) as [number, number, number];
}

function sliceWarnings(job: SliceJobRecord): string[] {
  const native = job.feedback?.native_result;
  const texts = (native?.warnings ?? []).map((w) => (typeof w === "string" ? w : w.text ?? w.message ?? ""));
  for (const plate of native?.sliced_plates ?? []) texts.push(plate.warning_message ?? "");
  return [...new Set(texts.map((t) => t.trim()).filter(Boolean))];
}

function triggerBlobDownload(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 5000);
}
