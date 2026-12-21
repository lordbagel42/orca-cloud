import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import type {
  OrcaValue,
  PrepareTool,
  PreviewColorScheme,
  SceneObject,
  SettingTabId,
  SubPartType,
  WorkspaceTab,
} from "@orca-cloud/react/types";
import type { PrimitiveKind } from "@orca-cloud/react/lib/geometry";
import { ALL_FEATURE_TYPES } from "@orca-cloud/react/lib/gcode";
import type { CalibrationId } from "@orca-cloud/react/lib/calibration";
import { OrcaSession, type OrcaExport } from "@orca-cloud/react/session";

export interface ToastNotice {
  id: number;
  message: string;
  kind: "info" | "error" | "success";
}

function halfHeight(obj: SceneObject): number {
  return Number((obj.geometry.bounds.size[2] / 2).toFixed(2));
}

export function useWorkspace() {
  const [tab, setTab] = useState<WorkspaceTab>("prepare");
  const [sidebarOpen, setSidebarOpen] = useState(() =>
    typeof window !== "undefined" ? window.innerWidth >= 960 : true
  );
  useEffect(() => {
    const onResize = () => {
      if (window.innerWidth < 960) setSidebarOpen(false);
    };
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);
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
    if (toastTimer.current) window.clearTimeout(toastTimer.current);
    setToast({ id: Date.now(), message, kind });
    toastTimer.current = window.setTimeout(() => setToast(null), kind === "error" ? 9000 : 4200);
  }, []);

  // Profiles, plates, history, backend and slicing live in the session; this hook adds the UI around it.
  const [session] = useState(
    () =>
      new OrcaSession({
        onNotify: notify,
        onSliced: (parsed) => {
          const maxL = Math.max(0, parsed.layers.length - 1);
          setLayerBottom(0);
          setLayerTop(maxL);
          setMoveIndex(parsed.layers[maxL]?.endSegment ?? parsed.segmentCount);
          setSectionCutEnabled(false);
          setSectionCutPosition(Number(((parsed.bounds.min[1] + parsed.bounds.max[1]) * 0.5).toFixed(1)));
          setIsPlaying(false);
          setTab("preview");
        },
      })
  );
  useEffect(() => {
    session.start();
    return session.dispose;
  }, [session]);
  const state = useSyncExternalStore(session.subscribe, session.getState);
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

  // Export downloads
  const exportPlateSTLFile = useCallback(() => saveExport(session.exportPlateSTLFile()), [session]);
  const exportSelectedObjectSTL = useCallback(() => saveExport(session.exportSelectedObjectSTL()), [session]);
  const exportProject3MFFile = useCallback(() => saveExport(session.exportProject3MFFile()), [session]);
  const exportSlicedGcodeFile = useCallback(() => saveExport(session.exportSlicedGcodeFile()), [session]);
  const exportSliced3MFFile = useCallback(async () => saveExport(await session.exportSliced3MFFile()), [session]);

  const sliceActivePlate = useCallback(async () => {
    if (activePlate.objects.some((o) => o.visible) && typeof window !== "undefined" && window.innerWidth < 960) {
      setSidebarOpen(false);
    }
    await session.sliceActivePlate();
  }, [session, activePlate]);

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

  // OrcaSlicer desktop keyboard shortcuts
  useEffect(() => {
    const emitCamera = (preset: string) => {
      window.dispatchEvent(new CustomEvent("orca-camera-preset", { detail: preset }));
    };

    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      const editing =
        target &&
        (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.tagName === "SELECT" || target.isContentEditable);
      if (editing) return;

      const mod = e.metaKey || e.ctrlKey;
      const key = e.key;
      const k = key.toLowerCase();

      // OrcaSlicer desktop Tab: toggle Prepare <-> Preview (auto-slices if unsliced/stale with models loaded)
      if (key === "Tab" && !mod && !e.altKey && tab !== "device") {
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
        window.dispatchEvent(new CustomEvent("orca-open-shortcuts"));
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
        cloneSelected(1);
        return;
      }
      if (mod && k === "i") {
        e.preventDefault();
        window.dispatchEvent(new CustomEvent("orca-trigger-import"));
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
      if (tab !== "calibration" && tab !== "device") {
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
        else if (k === "m" && selectedObject) setTool((t) => (t === "move" ? "select" : "move"));
        else if (k === "r" && selectedObject) setTool((t) => (t === "rotate" ? "select" : "rotate"));
        else if (k === "s" && selectedObject) setTool((t) => (t === "scale" ? "select" : "scale"));
        else if (k === "f" && selectedObject) setTool((t) => (t === "lay_on_face" ? "select" : "lay_on_face"));
        else if (k === "c" && selectedObject) setTool((t) => (t === "cut" ? "select" : "cut"));
        else if (k === "l" && selectedObject) setTool((t) => (t === "paint_support" ? "select" : "paint_support"));
        else if (k === "p" && selectedObject) setTool((t) => (t === "paint_seam" ? "select" : "paint_seam"));
        else if (k === "n" && selectedObject) setTool((t) => (t === "paint_color" ? "select" : "paint_color"));
        else if (k === "v" && selectedObject) setTool((t) => (t === "variable_layer" ? "select" : "variable_layer"));
        else if (k === "t") setTool((t) => (t === "text_emboss" ? "select" : "text_emboss"));
        else if (k === "u") { setMeasurePoints([]); setTool((t) => (t === "measure" ? "select" : "measure")); }
        else if (k === "a") arrangeActivePlate();
        else if (k === "o" && selectedObject) autoOrientSelectedNative();
        else if (k === "w") setWireframe((v) => !v);
        else if (k === "h") setShowOverhangs((v) => !v);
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
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [
    tab,
    activePlate,
    sliceStale,
    undo,
    redo,
    cloneSelected,
    slicing,
    sliceActivePlate,
    arrangeActivePlate,
    autoOrientSelectedNative,
    deleteSelected,
    deleteAllObjectsOnPlate,
    exportSlicedGcodeFile,
    selectedObject,
    parsedGcode,
    layerBottom,
    layerTop,
    isPlaying,
    moveIndex,
    toggleFeatureVisibility,
  ]);

  return {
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
  };
}

export type WorkspaceAPI = ReturnType<typeof useWorkspace>;

function saveExport(file: OrcaExport | null) {
  if (file) triggerBlobDownload(file.blob, file.fileName);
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
