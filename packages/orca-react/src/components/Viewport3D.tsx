import { useCallback, useEffect, useRef, useState } from "react";
import * as THREE from "three";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
import { TransformControls } from "three/examples/jsm/controls/TransformControls.js";
import { ChevronDown, ChevronRight, Mouse } from "lucide-react";
import type { CameraPresetId, WorkspaceAPI } from "../useWorkspace";
import { useOrcaSlicerProps } from "../context";
import type { BedType, BoundingBox, GcodeFeatureType, ParsedGcode, SceneObject, SubPartType } from "../types";
import {
  computeLayOnFaceRotation,
  getObjectWorldBounds,
  groundObjectPosition,
  type PrimitiveKind,
} from "../lib/geometry";
import { INDEX_TO_FEATURE } from "../lib/gcode";
import { loadPrinterAssetSTL, loadPrinterAssetSVG } from "../lib/printerAssets";
import { VGCodeRenderer } from "../lib/vgcodeRenderer";
import {
  createOrcaHotbedMaterial,
  createOrcaModelMaterial,
  hexToSrgbRgb,
  loadViewportRenderConfig,
  OrcaPostPipeline,
  saveViewportRenderConfig,
  type OrcaViewportRenderConfig,
} from "../lib/orcaShaders";
import {
  actionForV3dk,
  applyOrcaMotion,
  DEFAULT_SPACEMOUSE_PARAMS,
  dominantAxisOnly,
  loadSpaceMouseParams,
  saveSpaceMouseParams,
  SPACEMOUSE_PARAM_LIMITS,
  SpaceMouseInput,
  type SpaceMouseAction,
  type SpaceMouseParams,
  type SpaceMouseStatus,
} from "../lib/spacemouse";
import { loadNavigationPreset, NAVIGATION_PRESETS, orbitMouseButtons, saveNavigationPreset, type NavigationPreset } from "../lib/navigation";
import { canConnectWithoutPrompt, NavlibClient, type NavlibCommand, type NavlibState } from "../lib/navlib";

/** Orca commands offered to the 3Dconnexion driver, so users can put them on device buttons. Each runs its shortcut. */
const DRIVER_COMMANDS: Array<NavlibCommand & { key: string; ctrl?: boolean; shift?: boolean }> = [
  { id: "slice", label: "Slice plate", description: "Slice the active plate", key: "r", ctrl: true },
  { id: "toggle_preview", label: "Prepare / Preview", description: "Switch between Prepare and Preview", key: "Tab" },
  { id: "view_iso", label: "Isometric view", description: "Camera: isometric", key: "0" },
  { id: "view_fit", label: "Fit view", description: "Fit the print or build plate", key: "F", shift: true },
  { id: "arrange", label: "Arrange", description: "Auto-arrange the plate", key: "a" },
  { id: "orient", label: "Auto-orient", description: "Auto-orient the selected object", key: "o" },
  { id: "move", label: "Move tool", description: "Move gizmo", key: "m" },
  { id: "rotate", label: "Rotate tool", description: "Rotate gizmo", key: "r" },
  { id: "scale", label: "Scale tool", description: "Scale gizmo", key: "s" },
  { id: "lay_on_face", label: "Lay on face", description: "Lay the selected object on a face", key: "f" },
  { id: "cut", label: "Cut", description: "Cut plane tool", key: "c" },
  { id: "measure", label: "Measure", description: "Measure tool", key: "u" },
  { id: "clone", label: "Clone", description: "Clone the selected object", key: "k", ctrl: true },
  { id: "delete", label: "Delete", description: "Delete the selected object", key: "Delete" },
  { id: "delete_all", label: "Delete all", description: "Clear the plate", key: "Delete", shift: true },
  { id: "undo", label: "Undo", description: "Undo", key: "z", ctrl: true },
  { id: "redo", label: "Redo", description: "Redo", key: "z", ctrl: true, shift: true },
  { id: "import", label: "Import", description: "Import STL / OBJ / 3MF", key: "i", ctrl: true },
  { id: "export_gcode", label: "Export G-code", description: "Export sliced G-code", key: "g", ctrl: true },
  { id: "wireframe", label: "Wireframe", description: "Toggle wireframe", key: "w" },
  { id: "sidebar", label: "Sidebar", description: "Toggle the settings sidebar", key: "b", ctrl: true },
  { id: "play", label: "Play / Pause", description: "Play the toolpath simulation (Preview)", key: " " },
  { id: "layer_up", label: "Layer up", description: "Step one layer up (Preview)", key: "ArrowUp" },
  { id: "layer_down", label: "Layer down", description: "Step one layer down (Preview)", key: "ArrowDown" },
  { id: "escape", label: "Escape", description: "Back to Select / close menu", key: "Escape" },
];

/** Navlib's frame is x right, y up, z toward the viewer; Orca's world is Z-up with +Y into the screen in Front view. */
const NAVLIB_COORDINATE_SYSTEM = [1, 0, 0, 0, 0, 0, -1, 0, 0, 1, 0, 0, 0, 0, 0, 1];
const NAVLIB_FRONT_VIEW = [1, 0, 0, 0, 0, 0, 1, 0, 0, -1, 0, 0, 0, 0, 0, 1];

function createBedTexture(
  width: number,
  depth: number,
  bedType: BedType,
  logoImg: HTMLImageElement | null,
  excludeArea: [number, number][]
): THREE.CanvasTexture {
  const pxPerMm = 4;
  const cw = Math.min(2048, Math.max(512, Math.round(width * pxPerMm)));
  const ch = Math.min(2048, Math.max(512, Math.round(depth * pxPerMm)));
  const canvas = document.createElement("canvas");
  canvas.width = cw;
  canvas.height = ch;
  const ctx = canvas.getContext("2d")!;

  // Direct port of OrcaSlicer 2.5.0 printbed.fs radial gradient (#5d5d5d center -> #3c3c3c edge, subtly tinted per plate)
  const palette: Record<BedType, { center: string; edge: string; minor: string; major: string }> = {
    "Textured PEI Plate": { center: "#4e4d49", edge: "#353432", minor: "rgba(232,202,148,0.12)", major: "rgba(232,202,148,0.25)" },
    "Smooth PEI Plate": { center: "#4a4f57", edge: "#32363d", minor: "rgba(210,224,242,0.10)", major: "rgba(210,224,242,0.24)" },
    "Cool Plate": { center: "#464d56", edge: "#2f353d", minor: "rgba(186,210,235,0.10)", major: "rgba(186,210,235,0.24)" },
    "High Temp Plate": { center: "#4c484d", edge: "#343136", minor: "rgba(240,170,170,0.10)", major: "rgba(240,170,170,0.22)" },
    "Engineering Plate": { center: "#4b4f56", edge: "#34373d", minor: "rgba(210,220,234,0.11)", major: "rgba(210,220,234,0.25)" },
    "Textured Cool Plate": { center: "#454f5a", edge: "#2e363f", minor: "rgba(140,210,250,0.11)", major: "rgba(140,210,250,0.25)" },
  };
  const pal = palette[bedType] || palette["Textured PEI Plate"];

  const radGrad = ctx.createRadialGradient(cw * 0.5, ch * 0.5, cw * 0.04, cw * 0.5, ch * 0.5, cw * 0.65);
  radGrad.addColorStop(0, pal.center);
  radGrad.addColorStop(1, pal.edge);
  ctx.fillStyle = radGrad;
  ctx.fillRect(0, 0, cw, ch);

  // Subtle PEI speckle texture
  if (bedType.includes("Textured")) {
    ctx.fillStyle = "rgba(255,246,225,0.036)";
    for (let i = 0; i < 4200; i++) {
      const rx = (((i * 7919) % 10000) / 10000) * cw;
      const ry = (((i * 6271) % 10000) / 10000) * ch;
      ctx.fillRect(rx, ry, 2, 2);
    }
  }

  // Minor 10mm grid + Major 50mm grid
  for (let x = 0; x <= width; x += 10) {
    const px = (x / width) * cw;
    const major = x % 50 === 0;
    ctx.strokeStyle = major ? pal.major : pal.minor;
    ctx.lineWidth = major ? 1.5 : 1;
    ctx.beginPath();
    ctx.moveTo(px, 0);
    ctx.lineTo(px, ch);
    ctx.stroke();
  }
  for (let y = 0; y <= depth; y += 10) {
    const py = ch - (y / depth) * ch;
    const major = y % 50 === 0;
    ctx.strokeStyle = major ? pal.major : pal.minor;
    ctx.lineWidth = major ? 1.5 : 1;
    ctx.beginPath();
    ctx.moveTo(0, py);
    ctx.lineTo(cw, py);
    ctx.stroke();
  }

  // Official vendor SVG silkscreen texture (e.g. bbl-3dp-logo.svg) drawn cleanly above grid
  if (logoImg) {
    ctx.save();
    ctx.globalAlpha = 0.62;
    ctx.drawImage(logoImg, 0, 0, cw, ch);
    ctx.restore();
  }

  // Official printer bed exclusion area (e.g. Bambu Lab P1S front-left 18x28mm filament cutter zone)
  if (excludeArea.length >= 3) {
    ctx.save();
    ctx.beginPath();
    excludeArea.forEach(([ex, ey], idx) => {
      const px = (ex / width) * cw;
      const py = ch - (ey / depth) * ch;
      if (idx === 0) ctx.moveTo(px, py);
      else ctx.lineTo(px, py);
    });
    ctx.closePath();
    ctx.fillStyle = "rgba(239, 68, 68, 0.22)";
    ctx.fill();
    ctx.clip();
    ctx.strokeStyle = "rgba(248, 113, 113, 0.55)";
    ctx.lineWidth = 2;
    for (let d = -ch; d < cw + ch; d += 12) {
      ctx.beginPath();
      ctx.moveTo(d, 0);
      ctx.lineTo(d + ch, ch);
      ctx.stroke();
    }
    ctx.restore();

    ctx.save();
    ctx.beginPath();
    excludeArea.forEach(([ex, ey], idx) => {
      const px = (ex / width) * cw;
      const py = ch - (ey / depth) * ch;
      if (idx === 0) ctx.moveTo(px, py);
      else ctx.lineTo(px, py);
    });
    ctx.closePath();
    ctx.strokeStyle = "rgba(248, 113, 113, 0.78)";
    ctx.lineWidth = 2.5;
    ctx.stroke();
    ctx.restore();
  }

  // Subtle neutral hairline border matching desktop OrcaSlicer (no heavy colored frame)
  ctx.strokeStyle = "rgba(255, 255, 255, 0.09)";
  ctx.lineWidth = 1.5;
  ctx.strokeRect(1, 1, cw - 2, ch - 2);

  // Coordinate labels along left edge (Y) and top edge (X)
  ctx.fillStyle = "rgba(236,242,250,0.56)";
  ctx.font = `600 ${Math.round(cw * 0.016)}px monospace`;
  ctx.textAlign = "left";
  for (let x = 50; x < width; x += 50) {
    const px = (x / width) * cw;
    ctx.fillText(String(x), px + 4, Math.round(cw * 0.024));
  }
  for (let y = 50; y < depth; y += 50) {
    const py = ch - (y / depth) * ch;
    ctx.fillText(String(y), 8, py - 4);
  }
  // Only draw generic FRONT label when the printer has no official vendor bed SVG (avoids overlapping vendor markings)
  if (!logoImg) {
    ctx.textAlign = "center";
    ctx.font = `600 ${Math.round(cw * 0.019)}px sans-serif`;
    ctx.fillText(`FRONT · ${bedType.toUpperCase()}`, cw / 2, ch - 12);
  }

  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.NoColorSpace;
  tex.anisotropy = 8;
  return tex;
}

function buildObjectBufferGeometry(
  obj: SceneObject,
  baseHex: string,
  filamentsHex: string[],
  showOverhangs: boolean,
  activeTool: string
): THREE.BufferGeometry {
  const geom = new THREE.BufferGeometry();
  const pos = obj.geometry.positions;
  const norm = obj.geometry.normals;
  geom.setAttribute("position", new THREE.BufferAttribute(pos, 3));
  geom.setAttribute("normal", new THREE.BufferAttribute(norm, 3));

  const triCount = obj.geometry.triangleCount;
  const colors = new Float32Array(triCount * 9);
  const baseCol = hexToSrgbRgb(baseHex);
  const overhangCol = hexToSrgbRgb("#ef4444");
  const enforceSupCol = hexToSrgbRgb("#22c55e");
  const blockSupCol = hexToSrgbRgb("#ef4444");
  const enforceSeamCol = hexToSrgbRgb("#ffffff");
  const blockSeamCol = hexToSrgbRgb("#f43f5e");
  const slotCols = filamentsHex.map((h) => hexToSrgbRgb(h));

  // World-space rotation for overhang detection
  const rotMat = new THREE.Matrix3().setFromMatrix4(
    new THREE.Matrix4().makeRotationFromEuler(
      new THREE.Euler(
        THREE.MathUtils.degToRad(obj.rotation[0]),
        THREE.MathUtils.degToRad(obj.rotation[1]),
        THREE.MathUtils.degToRad(obj.rotation[2]),
        "XYZ"
      )
    )
  );
  const tmpN = new THREE.Vector3();

  for (let t = 0; t < triCount; t++) {
    let col = baseCol;
    const pColor = obj.paintColor?.[t] || 0;
    if (pColor > 0 && slotCols[pColor - 1]) {
      col = slotCols[pColor - 1];
    }

    if (showOverhangs) {
      tmpN.set(norm[t * 9], norm[t * 9 + 1], norm[t * 9 + 2]).applyMatrix3(rotMat).normalize();
      if (tmpN.z < -0.68) col = overhangCol;
    }

    if (activeTool === "paint_support" || obj.paintSupport) {
      const ps = obj.paintSupport?.[t] || 0;
      if (ps === 1) col = enforceSupCol;
      else if (ps === 2) col = blockSupCol;
    }

    if (activeTool === "paint_seam" || obj.paintSeam) {
      const pm = obj.paintSeam?.[t] || 0;
      if (pm === 1) col = enforceSeamCol;
      else if (pm === 2) col = blockSeamCol;
    }

    const o = t * 9;
    colors[o] = col[0]; colors[o + 1] = col[1]; colors[o + 2] = col[2];
    colors[o + 3] = col[0]; colors[o + 4] = col[1]; colors[o + 5] = col[2];
    colors[o + 6] = col[0]; colors[o + 7] = col[1]; colors[o + 8] = col[2];
  }

  geom.setAttribute("color", new THREE.BufferAttribute(colors, 3));
  geom.computeBoundingSphere();
  return geom;
}


interface ContextMenuState {
  x: number;
  y: number;
  objectId: string | null;
}

interface SubmenuState {
  id: string;
  top: number;
  left: number;
}

const CTX_PRIMITIVES: Array<{ kind: PrimitiveKind; label: string }> = [
  { kind: "benchy_test", label: "Overhang Boat Test" },
  { kind: "calibration_cube", label: "Calibration Cube (20 mm)" },
  { kind: "cube", label: "Cube (25 mm)" },
  { kind: "cylinder", label: "Cylinder" },
  { kind: "sphere", label: "Sphere" },
  { kind: "cone", label: "Cone" },
  { kind: "torus", label: "Torus" },
  { kind: "disc", label: "Disc" },
];

// A theme token as a color canvas and three.js can parse: the browser resolves var() and color-mix().
function themeColor(el: HTMLElement, token: string, fallback: string): string {
  const probe = document.createElement("span");
  probe.style.display = "none";
  probe.style.color = `var(${token}, ${fallback})`;
  el.appendChild(probe);
  const color = getComputedStyle(probe).color;
  probe.remove();
  return color || fallback;
}

function createStudioBackdropTexture(el: HTMLElement): THREE.CanvasTexture {
  const c = document.createElement("canvas");
  c.width = 512;
  c.height = 512;
  const ctx = c.getContext("2d")!;
  // OrcaSlicer dark-mode vertical viewport gradient (background.fs), overridable with --viewport-*.
  const grad = ctx.createLinearGradient(0, 0, 0, 512);
  grad.addColorStop(0, themeColor(el, "--viewport-top", "#262930"));
  grad.addColorStop(0.55, themeColor(el, "--viewport-middle", "#202329"));
  grad.addColorStop(1, themeColor(el, "--viewport-bottom", "#191c21"));
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, 512, 512);
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.NoColorSpace;
  return tex;
}

const SELECTED_COLOR = "#38bdf8";
const OUTSIDE_COLOR = "#ef4444";

function isOutsideVolume(b: BoundingBox, bw: number, bd: number, bh: number, [dx, dy]: [number, number] = [0, 0]): boolean {
  return b.min[0] + dx < -0.5 || b.max[0] + dx > bw + 0.5 || b.min[1] + dy < -0.5 || b.max[1] + dy > bd + 0.5 || b.max[2] > bh + 0.5;
}

// How long a model takes to glide to its new place after an arrange, an undo or a typed position.
const GLIDE_MS = 320;

interface Glide {
  start: number;
  fromPosition: THREE.Vector3;
  fromQuaternion: THREE.Quaternion;
  toPosition: THREE.Vector3;
  toQuaternion: THREE.Quaternion;
}

export function Viewport3D({ ws }: { ws: WorkspaceAPI }) {
  const hostRef = useRef<HTMLDivElement>(null);
  const ctxMenuRef = useRef<HTMLDivElement>(null);
  const [dragOver, setDragOver] = useState(false);
  const [ctxMenu, setCtxMenu] = useState<ContextMenuState | null>(null);
  const [submenu, setSubmenu] = useState<SubmenuState | null>(null);
  const [deviceStatus, setDeviceStatus] = useState<SpaceMouseStatus>({
    connected: false,
    source: null,
    deviceName: null,
    webHidSupported: typeof navigator !== "undefined" && "hid" in navigator,
  });
  const [driverState, setDriverState] = useState<NavlibState>("off");
  // With the driver running, it navigates; direct device input is ignored so motion is not applied twice.
  const smStatus: SpaceMouseStatus =
    driverState === "connected"
      ? { connected: true, source: "driver", deviceName: "3Dconnexion driver (3DxWare)", webHidSupported: deviceStatus.webHidSupported }
      : deviceStatus;
  const [smParams, setSmParams] = useState<SpaceMouseParams>(DEFAULT_SPACEMOUSE_PARAMS);
  const [smModes, setSmModes] = useState({ rotation: false, panzoom: false, dominant: false });
  const [smPopoverOpen, setSmPopoverOpen] = useState(false);
  const [renderCfg, setRenderCfg] = useState<OrcaViewportRenderConfig>(() => loadViewportRenderConfig());
  const [renderPopOpen, setRenderPopOpen] = useState(false);
  const [navigation, setNavigation] = useState<NavigationPreset>(loadNavigationPreset);
  const navigationRef = useRef(navigation);
  navigationRef.current = navigation;
  const smInputRef = useRef<SpaceMouseInput | null>(null);
  const navlibRef = useRef<NavlibClient | null>(null);
  const smParamsRef = useRef<SpaceMouseParams>(smParams);
  smParamsRef.current = smParams;
  const smModesRef = useRef(smModes);
  smModesRef.current = smModes;
  // Orca's free camera: the 3D mouse may roll the view; the next regular mouse orbit or a view preset levels it.
  const freeCameraRef = useRef(false);
  const renderCfgRef = useRef<OrcaViewportRenderConfig>(renderCfg);
  renderCfgRef.current = renderCfg;
  const smPopRef = useRef<HTMLDivElement>(null);
  const renderPopRef = useRef<HTMLDivElement>(null);
  const postPipelineRef = useRef<OrcaPostPipeline | null>(null);

  // Refs to Three.js scene objects
  const sceneRef = useRef<THREE.Scene | null>(null);
  const cameraRef = useRef<THREE.PerspectiveCamera | null>(null);
  const rendererRef = useRef<THREE.WebGLRenderer | null>(null);
  const controlsRef = useRef<OrbitControls | null>(null);
  const transformRef = useRef<TransformControls | null>(null);
  const bedGroupRef = useRef<THREE.Group | null>(null);
  const keyLightRef = useRef<THREE.DirectionalLight | null>(null);
  const modelsGroupRef = useRef<THREE.Group | null>(null);
  const overlayGroupRef = useRef<THREE.Group | null>(null);
  const gcodeGroupRef = useRef<THREE.Group | null>(null);
  const gcodeExtrasGroupRef = useRef<THREE.Group | null>(null);
  const vgRendererRef = useRef<{ gcode: ParsedGcode; renderer: VGCodeRenderer } | null>(null);
  const hotendGeomRef = useRef<THREE.BufferGeometry | null>(null);
  const objectMeshMapRef = useRef<Map<string, THREE.Mesh>>(new Map());
  const glidesRef = useRef<Map<string, Glide>>(new Map());
  // Puts a model being dragged back under the pointer after the scene is rebuilt.
  const showModelDragRef = useRef<() => void>(() => {});

  // Keep latest ws ref for DOM event handlers
  const wsRef = useRef(ws);
  wsRef.current = ws;

  const isPaintingRef = useRef(false);

  // Initialize Three.js Scene once
  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;

    const scene = new THREE.Scene();
    sceneRef.current = scene;

    const camera = new THREE.PerspectiveCamera(42, host.clientWidth / Math.max(1, host.clientHeight), 0.5, 4000);
    camera.up.set(0, 0, 1);
    camera.position.set(220, -190, 175);
    cameraRef.current = camera;

    const renderer = new THREE.WebGLRenderer({ antialias: true, powerPreference: "high-performance" });
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    renderer.setPixelRatio(dpr);
    renderer.setSize(host.clientWidth, host.clientHeight);
    // Keep entire pipeline in native sRGB matching OrcaSlicer's OpenGL phong.fs / printbed.fs / libvgcode / ssao.fs
    renderer.outputColorSpace = THREE.LinearSRGBColorSpace;
    renderer.toneMapping = THREE.NoToneMapping;
    renderer.shadowMap.enabled = true;
    renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    host.appendChild(renderer.domElement);
    rendererRef.current = renderer;

    const postPipeline = new OrcaPostPipeline(host.clientWidth * dpr, host.clientHeight * dpr);
    postPipelineRef.current = postPipeline;

    // Dedicated directional shadow-casting light (matches OrcaSlicer printbed_shadow.fs)
    const keyLight = new THREE.DirectionalLight(0xffffff, 1.0);
    keyLight.position.set(220, -210, 380);
    keyLight.castShadow = true;
    keyLight.shadow.mapSize.set(2048, 2048);
    keyLight.shadow.bias = -0.0004;
    keyLight.shadow.normalBias = 0.02;
    keyLight.shadow.radius = 3.0;
    keyLight.shadow.camera.near = 60;
    keyLight.shadow.camera.far = 1100;
    keyLight.shadow.camera.left = -220;
    keyLight.shadow.camera.right = 220;
    keyLight.shadow.camera.top = 220;
    keyLight.shadow.camera.bottom = -220;
    keyLight.target.position.set(90, 90, 0);
    scene.add(keyLight);
    scene.add(keyLight.target);
    keyLightRef.current = keyLight;

    const controls = new OrbitControls(camera, renderer.domElement);
    controls.enableDamping = true;
    controls.dampingFactor = 0.08;
    controls.touches = { ONE: THREE.TOUCH.ROTATE, TWO: THREE.TOUCH.DOLLY_PAN };
    controls.target.set(90, 90, 15);
    controls.maxDistance = 1600;
    controls.minDistance = 20;
    controls.update();
    controlsRef.current = controls;
    // Set before OrbitControls sees the press, which is why this listens on the way down.
    const onNavigationPress = (e: PointerEvent) => {
      if (e.target !== renderer.domElement) return;
      controls.mouseButtons = orbitMouseButtons(navigationRef.current, e);
      // At the wheel's speed, a drag across the whole view would hardly zoom.
      controls.zoomSpeed = controls.mouseButtons.LEFT === THREE.MOUSE.DOLLY ? 8 : 1;
    };
    controls.addEventListener("end", () => {
      controls.zoomSpeed = 1;
    });
    host.addEventListener("pointerdown", onNavigationPress, true);
    // A middle press would start the browser's own scrolling.
    const onMiddlePress = (e: MouseEvent) => {
      if (e.button === 1) e.preventDefault();
    };
    renderer.domElement.addEventListener("mousedown", onMiddlePress);

    const transform = new TransformControls(camera, renderer.domElement);
    transform.setSize(0.8);
    transform.addEventListener("dragging-changed", (ev) => {
      controls.enabled = !ev.value;
      if (!ev.value) {
        // Commit final transform to React store
        const attached = transform.object as THREE.Mesh | undefined;
        const oid = attached?.userData?.objectId as string | undefined;
        if (attached && oid) {
          const curWs = wsRef.current;
          const pos: [number, number, number] = [
            Number(attached.position.x.toFixed(2)),
            Number(attached.position.y.toFixed(2)),
            Number(Math.max(0, attached.position.z).toFixed(2)),
          ];
          const rot: [number, number, number] = [
            Number(THREE.MathUtils.radToDeg(attached.rotation.x).toFixed(1)),
            Number(THREE.MathUtils.radToDeg(attached.rotation.y).toFixed(1)),
            Number(THREE.MathUtils.radToDeg(attached.rotation.z).toFixed(1)),
          ];
          const scl: [number, number, number] = [
            Number(Math.max(0.05, attached.scale.x).toFixed(3)),
            Number(Math.max(0.05, attached.scale.y).toFixed(3)),
            Number(Math.max(0.05, attached.scale.z).toFixed(3)),
          ];
          curWs.updateObject(oid, { position: pos, rotation: rot, scale: scl });
        }
      }
    });
    scene.add(transform.getHelper());
    transformRef.current = transform;

    const bedGroup = new THREE.Group();
    const modelsGroup = new THREE.Group();
    const overlayGroup = new THREE.Group();
    const gcodeGroup = new THREE.Group();
    const gcodeExtrasGroup = new THREE.Group();
    scene.add(bedGroup, modelsGroup, overlayGroup, gcodeGroup, gcodeExtrasGroup);
    bedGroupRef.current = bedGroup;
    modelsGroupRef.current = modelsGroup;
    overlayGroupRef.current = overlayGroup;
    gcodeGroupRef.current = gcodeGroup;
    gcodeExtrasGroupRef.current = gcodeExtrasGroup;

    // Resize observer
    const ro = new ResizeObserver(() => {
      if (!host) return;
      const w = host.clientWidth;
      const h = Math.max(1, host.clientHeight);
      const curDpr = Math.min(window.devicePixelRatio || 1, 2);
      camera.aspect = w / h;
      camera.updateProjectionMatrix();
      renderer.setPixelRatio(curDpr);
      renderer.setSize(w, h);
      postPipeline.setSize(w * curDpr, h * curDpr);
    });
    ro.observe(host);

    // Raycasting for object click, lay-on-face, painting, measure, and context menu
    const raycaster = new THREE.Raycaster();
    const pointer = new THREE.Vector2();

    const getHit = (e: PointerEvent | MouseEvent) => {
      const rect = renderer.domElement.getBoundingClientRect();
      pointer.x = ((e.clientX - rect.left) / rect.width) * 2 - 1;
      pointer.y = -((e.clientY - rect.top) / rect.height) * 2 + 1;
      raycaster.setFromCamera(pointer, camera);
      const meshes = Array.from(objectMeshMapRef.current.values());
      return raycaster.intersectObjects(meshes, false);
    };

    const paintAtHit = (hit: THREE.Intersection) => {
      const curWs = wsRef.current;
      const oid = hit.object.userData?.objectId as string | undefined;
      if (!oid) return;
      const obj = curWs.activePlate.objects.find((o) => o.id === oid);
      if (!obj) return;

      const localPt = hit.object.worldToLocal(hit.point.clone());
      const radiusSq = curWs.paintBrushRadius * curWs.paintBrushRadius;
      const triCount = obj.geometry.triangleCount;
      const pos = obj.geometry.positions;

      const isSupport = curWs.tool === "paint_support";
      const isSeam = curWs.tool === "paint_seam";
      const isColor = curWs.tool === "paint_color";
      if (!isSupport && !isSeam && !isColor) return;

      const srcArr = isSupport ? obj.paintSupport : isSeam ? obj.paintSeam : obj.paintColor;
      const arr = srcArr ? new Uint8Array(srcArr) : new Uint8Array(triCount);
      const val = isColor
        ? curWs.paintFilamentIndex + 1
        : curWs.paintMode === "enforce"
        ? 1
        : curWs.paintMode === "block"
        ? 2
        : 0;

      let changed = false;
      for (let t = 0; t < triCount; t++) {
        const o = t * 9;
        const cx = (pos[o] + pos[o + 3] + pos[o + 6]) / 3;
        const cy = (pos[o + 1] + pos[o + 4] + pos[o + 7]) / 3;
        const cz = (pos[o + 2] + pos[o + 5] + pos[o + 8]) / 3;
        const dx = cx - localPt.x, dy = cy - localPt.y, dz = cz - localPt.z;
        if (dx * dx + dy * dy + dz * dz <= radiusSq) {
          if (arr[t] !== val) {
            arr[t] = val;
            changed = true;
          }
        }
      }
      if (!changed && hit.faceIndex != null && hit.faceIndex < triCount) {
        arr[hit.faceIndex] = val;
        changed = true;
      }
      if (changed) {
        if (isSupport) curWs.updateObject(obj.id, { paintSupport: arr }, false);
        else if (isSeam) curWs.updateObject(obj.id, { paintSeam: arr }, false);
        else curWs.updateObject(obj.id, { paintColor: arr }, false);
      }
    };

    let downXY = { x: 0, y: 0 };
    // Orca levels a 3D-mouse (free) view only when the regular mouse actually orbits or pans, not on a click.
    let freeReleasePending = false;
    const releaseFreeCamera = () => {
      freeReleasePending = false;
      if (!freeCameraRef.current) return;
      freeCameraRef.current = false;
      // Drop motion OrbitControls accumulated while it was paused so the view does not lurch.
      const internal = controls as unknown as { _sphericalDelta: THREE.Spherical; _panOffset: THREE.Vector3; _scale: number };
      internal._sphericalDelta.set(0, 0, 0);
      internal._panOffset.set(0, 0, 0);
      internal._scale = 1;
    };
    controls.addEventListener("start", () => {
      if (freeCameraRef.current) freeReleasePending = true;
    });
    let rightDownXY = { x: 0, y: 0 };
    let rightMaxMoved = 0;
    let rightPressActive = false;
    let ctrlLeftPressActive = false;
    let ctrlLeftMaxMoved = 0;
    let activeTouchPointers = new Set<number>();
    let hadMultiTouch = false;
    let lastMultiTouchAt = 0;
    let lastWheelAt = 0;
    let longPressTimer: number | null = null;
    let longPressTriggered = false;

    const clearLongPress = () => {
      if (longPressTimer !== null) {
        window.clearTimeout(longPressTimer);
        longPressTimer = null;
      }
    };

    const openContextMenuAt = (clientX: number, clientY: number, hitEvent: { clientX: number; clientY: number }) => {
      const curWs = wsRef.current;
      setSubmenu(null);
      if (curWs.tab === "prepare") {
        const hits = getHit(hitEvent as PointerEvent);
        if (hits.length > 0) {
          const oid = hits[0].object.userData?.objectId as string | undefined;
          if (oid) {
            curWs.setSelectedObjectId(oid);
            curWs.setSelectedSubPartId(null);
            setCtxMenu({ x: clientX, y: clientY, objectId: oid });
            return;
          }
        }
      }
      setCtxMenu({ x: clientX, y: clientY, objectId: null });
    };

    // Dragging a model across the plate with the plain left button, or a finger once it is selected.
    let modelDrag: {
      objectId: string;
      pointerId: number;
      plane: THREE.Plane;
      grabbed: THREE.Vector3;
      home: SceneObject["position"];
      bounds: BoundingBox;
      offset: [number, number];
      moving: boolean;
    } | null = null;

    const beginModelDrag = (e: PointerEvent) => {
      const curWs = wsRef.current;
      if (e.button !== 0 || e.shiftKey || e.ctrlKey || e.metaKey || transform.dragging) return;
      if (!["select", "move", "rotate", "scale"].includes(curWs.tool)) return;
      const hit = getHit(e)[0];
      const obj = curWs.activePlate.objects.find((o) => o.id === hit?.object.userData?.objectId);
      if (!hit || !obj || (e.pointerType === "touch" && obj.id !== curWs.selectedObjectId)) return;
      modelDrag = {
        objectId: obj.id,
        pointerId: e.pointerId,
        plane: new THREE.Plane(new THREE.Vector3(0, 0, 1), -hit.point.z),
        grabbed: hit.point.clone(),
        home: obj.position,
        bounds: getObjectWorldBounds(obj),
        offset: [0, 0],
        moving: false,
      };
      freeReleasePending = false;
      controls.enabled = false;
    };

    const showModelDrag = () => {
      if (!modelDrag) return;
      const { objectId, home, bounds, offset } = modelDrag;
      glidesRef.current.delete(objectId);
      objectMeshMapRef.current.get(objectId)?.position.set(home[0] + offset[0], home[1] + offset[1], home[2]);
      const [bw, bd, bh] = wsRef.current.buildVolume;
      for (const part of overlayGroup.children) {
        if (part.userData.objectId !== objectId) continue;
        const at = part.userData.home as THREE.Vector3;
        part.position.set(at.x + offset[0], at.y + offset[1], at.z);
        part.visible = true;
        if (part.userData.outline) {
          const outside = isOutsideVolume(bounds, bw, bd, bh, offset);
          ((part as THREE.LineSegments).material as THREE.LineBasicMaterial).color.set(outside ? OUTSIDE_COLOR : SELECTED_COLOR);
        }
      }
    };

    showModelDragRef.current = showModelDrag;

    const moveModelDrag = (e: PointerEvent) => {
      if (!modelDrag || e.pointerId !== modelDrag.pointerId) return;
      if (!modelDrag.moving) {
        if (Math.hypot(e.clientX - downXY.x, e.clientY - downXY.y) <= (e.pointerType === "touch" ? 8 : 4)) return;
        modelDrag.moving = true;
        clearLongPress();
        const curWs = wsRef.current;
        if (curWs.selectedObjectId !== modelDrag.objectId) {
          curWs.setSelectedObjectId(modelDrag.objectId);
          curWs.setSelectedSubPartId(null);
        }
      }
      const rect = renderer.domElement.getBoundingClientRect();
      pointer.set(((e.clientX - rect.left) / rect.width) * 2 - 1, -((e.clientY - rect.top) / rect.height) * 2 + 1);
      raycaster.setFromCamera(pointer, camera);
      const at = raycaster.ray.intersectPlane(modelDrag.plane, new THREE.Vector3());
      if (!at) return;
      // Near the horizon a small move covers a huge distance, so the model stays within half a plate of the edge.
      const [bw, bd] = wsRef.current.buildVolume;
      const { bounds, grabbed } = modelDrag;
      modelDrag.offset = [
        THREE.MathUtils.clamp(at.x - grabbed.x, -bw / 2 - bounds.center[0], bw * 1.5 - bounds.center[0]),
        THREE.MathUtils.clamp(at.y - grabbed.y, -bd / 2 - bounds.center[1], bd * 1.5 - bounds.center[1]),
      ];
      showModelDrag();
    };

    /** Lets go of the model and says whether it was moved. */
    const endModelDrag = (keep: boolean): boolean => {
      if (!modelDrag) return false;
      const { objectId, home, offset, moving } = modelDrag;
      if (!keep) {
        modelDrag.offset = [0, 0];
        showModelDrag();
      }
      modelDrag = null;
      controls.enabled = true;
      if (keep && moving) {
        wsRef.current.updateObject(objectId, {
          position: [Number((home[0] + offset[0]).toFixed(2)), Number((home[1] + offset[1]).toFixed(2)), home[2]],
        });
      }
      return moving;
    };

    // The cursor says a model can be dragged. Checked at most every 50 ms, since it tests every triangle under it.
    let hoverCheckedAt = 0;
    const onHover = (e: PointerEvent) => {
      if (e.pointerType === "touch") return;
      const style = renderer.domElement.style;
      if (modelDrag) {
        style.cursor = "grabbing";
        return;
      }
      if (e.buttons || performance.now() - hoverCheckedAt < 50) return;
      hoverCheckedAt = performance.now();
      const curWs = wsRef.current;
      const draggable = curWs.tab === "prepare" && ["select", "move", "rotate", "scale"].includes(curWs.tool) && getHit(e).length > 0;
      style.cursor = draggable ? "grab" : "";
    };
    renderer.domElement.addEventListener("pointermove", onHover);

    const onWheel = () => {
      if (freeReleasePending) releaseFreeCamera();
      lastWheelAt = Date.now();
      clearLongPress();
    };

    const onPointerDown = (e: PointerEvent) => {
      setCtxMenu(null);
      setSubmenu(null);
      clearLongPress();
      longPressTriggered = false;
      downXY = { x: e.clientX, y: e.clientY };

      if (e.pointerType === "touch") {
        activeTouchPointers.add(e.pointerId);
        if (activeTouchPointers.size > 1) {
          hadMultiTouch = true;
          lastMultiTouchAt = Date.now();
          clearLongPress();
          if (modelDrag) {
            endModelDrag(false);
            // OrbitControls missed the second finger, so the view waits for the next touch.
            controls.enabled = false;
          }
          return;
        }
        if (activeTouchPointers.size === 1) {
          hadMultiTouch = false;
          const cx = e.clientX;
          const cy = e.clientY;
          longPressTimer = window.setTimeout(() => {
            longPressTimer = null;
            if (activeTouchPointers.size !== 1 || hadMultiTouch || isPaintingRef.current || transform.dragging) return;
            longPressTriggered = true;
            endModelDrag(false);
            if (typeof navigator !== "undefined" && "vibrate" in navigator) {
              try {
                navigator.vibrate(14);
              } catch {
                // ignore
              }
            }
            openContextMenuAt(cx, cy, { clientX: cx, clientY: cy });
          }, 480);
        }
      }

      // Defer context menu until pointerup so macOS two-finger drag / right-drag panning never opens the menu on press
      if (e.button === 2) {
        rightPressActive = true;
        rightMaxMoved = 0;
        rightDownXY = { x: e.clientX, y: e.clientY };
        return;
      }
      if (e.button === 0 && e.ctrlKey && e.pointerType !== "touch") {
        ctrlLeftPressActive = true;
        ctrlLeftMaxMoved = 0;
        rightDownXY = { x: e.clientX, y: e.clientY };
        return;
      }
      const curWs = wsRef.current;
      if (curWs.tab !== "prepare") return;

      const isPaintTool =
        curWs.tool === "paint_support" || curWs.tool === "paint_seam" || curWs.tool === "paint_color";
      if (isPaintTool && e.button === 0 && !e.shiftKey) {
        const hits = getHit(e);
        if (hits.length > 0) {
          clearLongPress();
          isPaintingRef.current = true;
          controls.enabled = false;
          paintAtHit(hits[0]);
        }
      }
      beginModelDrag(e);
    };

    const onPointerMove = (e: PointerEvent) => {
      if (freeReleasePending && e.buttons && Math.hypot(e.clientX - downXY.x, e.clientY - downXY.y) > 4) releaseFreeCamera();
      if (rightPressActive) {
        const d = Math.hypot(e.clientX - rightDownXY.x, e.clientY - rightDownXY.y);
        if (d > rightMaxMoved) rightMaxMoved = d;
      }
      if (ctrlLeftPressActive) {
        const d = Math.hypot(e.clientX - rightDownXY.x, e.clientY - rightDownXY.y);
        if (d > ctrlLeftMaxMoved) ctrlLeftMaxMoved = d;
      }
      if (longPressTimer !== null && Math.hypot(e.clientX - downXY.x, e.clientY - downXY.y) > 8) {
        clearLongPress();
      }
      moveModelDrag(e);
      if (!isPaintingRef.current) return;
      const hits = getHit(e);
      if (hits.length > 0) paintAtHit(hits[0]);
    };

    const onPointerCancel = (e: PointerEvent) => {
      if (e.pointerType === "touch") {
        activeTouchPointers.delete(e.pointerId);
        if (activeTouchPointers.size === 0) {
          if (hadMultiTouch) controls.enabled = true;
          hadMultiTouch = false;
        }
      }
      if (modelDrag?.pointerId === e.pointerId) endModelDrag(false);
      rightPressActive = false;
      ctrlLeftPressActive = false;
      clearLongPress();
    };

    const onPointerUp = (e: PointerEvent) => {
      freeReleasePending = false;
      const wasMultiTouch = hadMultiTouch || activeTouchPointers.size > 1;
      if (e.pointerType === "touch") {
        activeTouchPointers.delete(e.pointerId);
        if (activeTouchPointers.size === 0) {
          if (hadMultiTouch) {
            lastMultiTouchAt = Date.now();
            controls.enabled = true;
          }
          hadMultiTouch = false;
        }
      }
      clearLongPress();
      if (modelDrag?.pointerId === e.pointerId && e.button === 0) {
        renderer.domElement.style.cursor = "grab";
        if (endModelDrag(true)) return;
      }

      // Open right-click menu only on a clean release without dragging (handles macOS & Windows/Linux identically)
      if (e.button === 2 && rightPressActive) {
        const d = Math.hypot(e.clientX - rightDownXY.x, e.clientY - rightDownXY.y);
        const moved = Math.max(rightMaxMoved, d);
        rightPressActive = false;
        if (moved <= 6 && !wasMultiTouch && Date.now() - lastMultiTouchAt > 350 && Date.now() - lastWheelAt > 250) {
          openContextMenuAt(e.clientX, e.clientY, e);
        }
        return;
      }
      if (e.button === 0 && ctrlLeftPressActive) {
        const d = Math.hypot(e.clientX - rightDownXY.x, e.clientY - rightDownXY.y);
        const moved = Math.max(ctrlLeftMaxMoved, d);
        ctrlLeftPressActive = false;
        if (moved <= 6 && !wasMultiTouch && Date.now() - lastWheelAt > 250) {
          openContextMenuAt(e.clientX, e.clientY, e);
        }
        return;
      }

      if (wasMultiTouch) return;
      if (longPressTriggered) {
        longPressTriggered = false;
        return;
      }
      if (isPaintingRef.current) {
        isPaintingRef.current = false;
        controls.enabled = true;
        return;
      }
      if (e.button !== 0 && e.pointerType !== "touch") return;
      const moved = Math.hypot(e.clientX - downXY.x, e.clientY - downXY.y);
      if (moved > 8) return;

      const curWs = wsRef.current;
      if (curWs.tab !== "prepare") return;
      if (transform.dragging) return;

      const hits = getHit(e);

      if (curWs.tool === "measure") {
        let pt: THREE.Vector3 | null = hits[0]?.point || null;
        if (!pt) {
          const plane = new THREE.Plane(new THREE.Vector3(0, 0, 1), 0);
          const targetPt = new THREE.Vector3();
          if (raycaster.ray.intersectPlane(plane, targetPt)) pt = targetPt;
        }
        if (pt) {
          const p: [number, number, number] = [Number(pt.x.toFixed(2)), Number(pt.y.toFixed(2)), Number(pt.z.toFixed(2))];
          curWs.setMeasurePoints((prev) => (prev.length >= 2 ? [p] : [...prev, p]));
        }
        return;
      }

      if (curWs.tool === "lay_on_face" && hits.length > 0 && hits[0].face) {
        const oid = hits[0].object.userData?.objectId as string | undefined;
        const obj = curWs.activePlate.objects.find((o) => o.id === oid);
        if (obj) {
          const normalMatrix = new THREE.Matrix3().getNormalMatrix(hits[0].object.matrixWorld);
          const worldNormal = hits[0].face.normal.clone().applyMatrix3(normalMatrix).normalize();
          const nextRot = computeLayOnFaceRotation(obj, worldNormal);
          const rotatedObj = { ...obj, rotation: nextRot };
          const groundedPos = groundObjectPosition(rotatedObj);
          curWs.updateObject(obj.id, { rotation: nextRot, position: groundedPos });
          curWs.setTool("select");
          curWs.notify("Aligned clicked face flat on build plate", "success");
        }
        return;
      }

      if (hits.length > 0) {
        const oid = hits[0].object.userData?.objectId as string | undefined;
        if (oid) {
          curWs.setSelectedObjectId(oid);
          curWs.setSelectedSubPartId(null);
        }
      } else {
        curWs.setSelectedObjectId(null);
        curWs.setSelectedSubPartId(null);
      }
    };

    const onContextMenu = (e: MouseEvent) => {
      e.preventDefault();
      // Always suppress native context menu; pointer right-clicks and macOS two-finger clicks open on clean pointerup
      // so two-finger / right-button camera drags never pop open the menu on press.
      if (
        rightPressActive ||
        ctrlLeftPressActive ||
        activeTouchPointers.size > 0 ||
        hadMultiTouch ||
        Date.now() - lastMultiTouchAt < 500 ||
        Date.now() - lastWheelAt < 350
      ) {
        return;
      }
      // Keyboard ContextMenu / Shift+F10 (no pointer button involved)
      if (e.button !== 2 && !e.ctrlKey) {
        openContextMenuAt(e.clientX, e.clientY, e);
      }
    };

    renderer.domElement.addEventListener("wheel", onWheel, { passive: true });
    renderer.domElement.addEventListener("pointerdown", onPointerDown);
    window.addEventListener("pointermove", onPointerMove);
    window.addEventListener("pointerup", onPointerUp);
    window.addEventListener("pointercancel", onPointerCancel);
    renderer.domElement.addEventListener("contextmenu", onContextMenu);

    // 3Dconnexion 3D mouse. The 3DxWare driver navigates when it runs (macOS / Windows); otherwise the device is
    // read directly (WebHID or Gamepad API) and moved with OrcaSlicer's own 3D mouse camera math.
    const spaceMouse = new SpaceMouseInput();
    spaceMouse.params = smParamsRef.current;
    smInputRef.current = spaceMouse;
    setDeviceStatus(spaceMouse.getStatus());
    const unsubSmStatus = spaceMouse.onStatusChange((st) => {
      setDeviceStatus(st);
      if (st.connected && st.deviceName && navlibRef.current?.state !== "connected") {
        wsRef.current.notify(`3D mouse connected: ${st.deviceName}`, "success");
      }
    });

    const savedViews: Array<{ position: THREE.Vector3; quaternion: THREE.Quaternion; target: THREE.Vector3 } | undefined> = [];
    const runSpaceMouseAction = (action: SpaceMouseAction, heldMs = 0) => {
      // With several slicers on a page, the 3D mouse drives only the one that has focus.
      if (!wsRef.current.hasFocus()) return;
      switch (action.type) {
        case "view":
          wsRef.current.requestCameraPreset(action.view);
          break;
        case "roll":
          // Turning the camera counterclockwise about its view axis turns the model clockwise on screen.
          camera.quaternion.multiply(new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 0, 1), THREE.MathUtils.degToRad(action.degrees)));
          camera.updateMatrixWorld();
          freeCameraRef.current = true;
          break;
        case "key":
          wsRef.current.runShortcut(action.key);
          break;
        case "menu":
          setRenderPopOpen(false);
          setSmPopoverOpen((v) => !v);
          break;
        case "toggle":
          setSmModes((m) => ({ ...m, [action.mode]: !m[action.mode] }));
          break;
        case "speed":
          setSmParams((p) => {
            const [, maxT] = SPACEMOUSE_PARAM_LIMITS.translationSpeed;
            const [, maxR] = SPACEMOUSE_PARAM_LIMITS.rotationSpeed;
            return {
              ...p,
              translationSpeed: Math.max(0.1, Math.min(maxT, p.translationSpeed * action.factor)),
              rotationSpeed: Math.max(0.1, Math.min(maxR, p.rotationSpeed * action.factor)),
            };
          });
          break;
        case "savedView": {
          // Like 3DxWare's View keys: hold to save the current view, press to return to it.
          const saved = savedViews[action.slot];
          if (heldMs >= 700 || !saved) {
            savedViews[action.slot] = { position: camera.position.clone(), quaternion: camera.quaternion.clone(), target: controls.target.clone() };
            wsRef.current.notify(`Saved view ${action.slot + 1}`, "info");
          } else {
            camera.position.copy(saved.position);
            camera.quaternion.copy(saved.quaternion);
            controls.target.copy(saved.target);
            camera.updateMatrixWorld();
            freeCameraRef.current = true;
          }
          break;
        }
      }
    };
    const unsubSmBtn = spaceMouse.onButton((ev) => {
      const action = actionForV3dk(ev.code);
      if (!action || navlibRef.current?.state === "connected") return;
      if (action.type === "savedView") {
        if (!ev.pressed) runSpaceMouseAction(action, ev.heldMs);
      } else if (ev.pressed) runSpaceMouseAction(action);
    });

    // Distance at which the bed and objects just fit the view (Orca's zoom-to-scene-box).
    const sceneBox = new THREE.Box3();
    const sceneSize = new THREE.Vector3();
    const sceneFitDistance = () => {
      const [bw, bd, bh] = wsRef.current.buildVolume;
      sceneBox.set(new THREE.Vector3(0, 0, 0), new THREE.Vector3(bw, bd, bh || 0));
      sceneBox.union(new THREE.Box3().setFromObject(modelsGroup));
      const radius = Math.max(10, sceneBox.getSize(sceneSize).length() / 2);
      const vFov = THREE.MathUtils.degToRad(camera.fov);
      const hFov = 2 * Math.atan(Math.tan(vFov / 2) * camera.aspect);
      return radius / Math.sin(Math.min(vFov, hFov) / 2);
    };
    const contentBounds = (): number[] => {
      const curWs = wsRef.current;
      if (curWs.tab === "preview" && curWs.parsedGcode) return [...curWs.parsedGcode.bounds.min, ...curWs.parsedGcode.bounds.max];
      const box = new THREE.Box3().setFromObject(modelsGroup);
      if (!box.isEmpty()) return [...box.min.toArray(), ...box.max.toArray()];
      const [bw, bd, bh] = curWs.buildVolume;
      return [0, 0, 0, bw, bd, bh || 0];
    };

    // The 3Dconnexion driver reads the scene and camera through this model and writes the camera back.
    const pointerNdc = new THREE.Vector2();
    const onCanvasPointerMove = (e: PointerEvent) => {
      const rect = renderer.domElement.getBoundingClientRect();
      pointerNdc.set(((e.clientX - rect.left) / rect.width) * 2 - 1, -((e.clientY - rect.top) / rect.height) * 2 + 1);
    };
    renderer.domElement.addEventListener("pointermove", onCanvasPointerMove);
    const hitRay = { origin: new THREE.Vector3(), direction: new THREE.Vector3(0, 0, -1), aperture: 1, selectionOnly: false };
    let pivot: THREE.Vector3 | null = null;
    let driverMoving = false;
    let lastFrameTime = 0;
    const _m = new THREE.Matrix4();
    const _s = new THREE.Vector3();
    const _fwd = new THREE.Vector3();
    const navlib = new NavlibClient(
      {
        read(property) {
          const curWs = wsRef.current;
          switch (property) {
            case "view.affine":
              camera.updateMatrixWorld();
              return camera.matrixWorld.toArray();
            case "view.perspective":
              return true;
            case "view.rotatable":
              return true;
            case "view.fov":
              return THREE.MathUtils.degToRad(camera.fov);
            case "view.frustum": {
              const top = camera.near * Math.tan(THREE.MathUtils.degToRad(camera.fov) / 2);
              const right = top * camera.aspect;
              return [-right, right, -top, top, camera.near, camera.far];
            }
            case "view.target":
              return controls.target.toArray();
            case "view.constructionPlane":
              return null;
            case "model.extents":
              return contentBounds();
            case "model.floorPlane":
              return [0, 0, 1, 0];
            case "model.unitsToMeters":
              return 0.001;
            case "pivot.position":
              return (pivot ?? controls.target).toArray();
            case "selection.empty":
              return !(curWs.tab === "prepare" && curWs.selectedObject);
            case "selection.extents": {
              if (!(curWs.tab === "prepare" && curWs.selectedObject)) return null;
              const wb = getObjectWorldBounds(curWs.selectedObject);
              return [0, 1, 2].map((i) => wb.center[i] - wb.size[i] / 2).concat([0, 1, 2].map((i) => wb.center[i] + wb.size[i] / 2));
            }
            case "hit.lookat": {
              const ray = new THREE.Raycaster(hitRay.origin, hitRay.direction.clone().normalize(), camera.near, camera.far);
              let meshes = Array.from(objectMeshMapRef.current.values()).filter((m) => m.visible);
              if (hitRay.selectionOnly && curWs.selectedObjectId) meshes = meshes.filter((m) => m.userData?.objectId === curWs.selectedObjectId);
              const hit = ray.intersectObjects(meshes, false)[0];
              return hit ? hit.point.toArray() : null;
            }
            case "pointer.position":
              return new THREE.Vector3(pointerNdc.x, pointerNdc.y, -1).unproject(camera).toArray();
            case "coordinateSystem":
              return NAVLIB_COORDINATE_SYSTEM;
            case "views.front":
              return NAVLIB_FRONT_VIEW;
            case "frame.timingSource":
              return 1;
            case "frame.time":
              return lastFrameTime;
          }
          return undefined;
        },
        write(property, value) {
          switch (property) {
            case "motion":
              driverMoving = Boolean(value);
              return true;
            case "view.affine": {
              const prevTarget = controls.target.clone();
              _m.fromArray(value as number[]);
              _m.decompose(camera.position, camera.quaternion, _s);
              camera.updateMatrixWorld();
              // Keep the orbit target on the new line of sight at its depth, so panning and zooming carry it along.
              _fwd.set(0, 0, -1).applyQuaternion(camera.quaternion);
              const depth = Math.max(controls.minDistance, prevTarget.sub(camera.position).dot(_fwd));
              controls.target.copy(camera.position).addScaledVector(_fwd, depth);
              freeCameraRef.current = true;
              return true;
            }
            case "view.target":
              controls.target.fromArray(value as number[]);
              return true;
            case "view.fov":
              camera.fov = THREE.MathUtils.radToDeg(value as number);
              camera.updateProjectionMatrix();
              return true;
            case "pivot.position":
              pivot = new THREE.Vector3().fromArray(value as number[]);
              return true;
            case "hit.lookfrom":
              hitRay.origin.fromArray(value as number[]);
              return true;
            case "hit.direction":
              hitRay.direction.fromArray(value as number[]);
              return true;
            case "hit.aperture":
              hitRay.aperture = value as number;
              return true;
            case "hit.selectionOnly":
              hitRay.selectionOnly = Boolean(value);
              return true;
            case "commands.activeCommand": {
              const cmd = DRIVER_COMMANDS.find((c) => c.id === value);
              if (cmd) wsRef.current.runShortcut(cmd.key, cmd);
              return true;
            }
            // The driver performs its own keys (views, Fit, menu); assigned Orca commands arrive as activeCommand.
            case "events.keyPress":
            case "transaction":
            case "view.extents":
            case "pivot.visible":
            case "events.keyRelease":
            case "settings.changed":
            case "selection.affine":
              return true;
          }
          return false;
        },
      },
      "Orca Cloud",
      DRIVER_COMMANDS
    );
    navlibRef.current = navlib;
    const unsubDriver = navlib.onStateChange((s) => {
      setDriverState(s);
      if (s === "connected") wsRef.current.notify("3D mouse connected through the 3Dconnexion driver", "success");
    });
    let lastDriverAttempt = 0;
    const tryDriver = async () => {
      if (navlib.state === "connected" || navlib.state === "connecting" || Date.now() - lastDriverAttempt < 5000) return;
      lastDriverAttempt = Date.now();
      if (await canConnectWithoutPrompt()) void navlib.connect(3000);
    };
    void tryDriver();
    const onWindowFocus = () => {
      if (navlib.state === "connected") navlib.setFocus(true);
      else void tryDriver();
    };
    const onWindowBlur = () => {
      if (navlib.state === "connected") navlib.setFocus(false);
    };
    window.addEventListener("focus", onWindowFocus);
    window.addEventListener("blur", onWindowBlur);

    const worldUpVec = new THREE.Vector3(0, 0, 1);
    const viewRotMat = new THREE.Matrix3();
    const worldUpEyeVec = new THREE.Vector3();

    let rafId = 0;
    let lastTime = performance.now();
    const animate = (now = performance.now()) => {
      rafId = requestAnimationFrame(animate);
      const dt = (now - lastTime) / 1000;
      lastTime = now;
      lastFrameTime = now;
      const smEvents = spaceMouse.drain(dt);
      if (navlib.state === "connected") {
        if (driverMoving) navlib.frame(now);
      } else if (smEvents.length > 0 && wsRef.current.hasFocus()) {
        const modes = smModesRef.current;
        let events = smEvents.filter((e) => !(e.kind === "rotation" ? modes.rotation : modes.panzoom));
        if (modes.dominant) events = dominantAxisOnly(events);
        if (
          applyOrcaMotion(events, camera, controls.target, smParamsRef.current, {
            fitDistance: sceneFitDistance(),
            minDistance: controls.minDistance,
            maxDistance: controls.maxDistance,
          })
        ) {
          freeCameraRef.current = true;
        }
      }
      for (const [objectId, glide] of glidesRef.current) {
        const mesh = objectMeshMapRef.current.get(objectId);
        const t = Math.min(1, (now - glide.start) / GLIDE_MS);
        const eased = 1 - (1 - t) ** 3;
        mesh?.position.lerpVectors(glide.fromPosition, glide.toPosition, eased);
        mesh?.quaternion.slerpQuaternions(glide.fromQuaternion, glide.toQuaternion, eased);
        if (t === 1) {
          glidesRef.current.delete(objectId);
          for (const part of overlayGroup.children) if (part.userData.objectId === objectId) part.visible = true;
        }
      }
      // OrbitControls re-levels the camera; skip it while the 3D mouse holds a free (possibly rolled) view.
      if (!freeCameraRef.current) controls.update();
      camera.updateMatrixWorld();
      viewRotMat.setFromMatrix4(camera.matrixWorldInverse);
      worldUpEyeVec.copy(worldUpVec).applyMatrix3(viewRotMat).normalize();
      const lm = renderCfgRef.current.lightingModel === "studio" ? 1 : 0;
      const syncOrcaUniforms = (n: THREE.Object3D) => {
        const m = (n as THREE.Mesh).material as THREE.ShaderMaterial | undefined;
        if (m && m.uniforms && m.uniforms.uWorldUpEye) {
          m.uniforms.uWorldUpEye.value.copy(worldUpEyeVec);
          m.uniforms.uLightingModel.value = lm;
        }
      };
      modelsGroup.traverse(syncOrcaUniforms);
      overlayGroup.traverse(syncOrcaUniforms);
      postPipeline.render(renderer, scene, camera, renderCfgRef.current.ssaoEnabled);
    };
    animate();

    return () => {
      cancelAnimationFrame(rafId);
      unsubSmStatus();
      unsubSmBtn();
      spaceMouse.dispose();
      smInputRef.current = null;
      unsubDriver();
      navlib.dispose();
      navlibRef.current = null;
      window.removeEventListener("focus", onWindowFocus);
      window.removeEventListener("blur", onWindowBlur);
      renderer.domElement.removeEventListener("pointermove", onCanvasPointerMove);
      renderer.domElement.removeEventListener("pointermove", onHover);
      postPipeline.dispose();
      postPipelineRef.current = null;
      ro.disconnect();
      if (vgRendererRef.current) {
        vgRendererRef.current.renderer.dispose();
        vgRendererRef.current = null;
      }
      host.removeEventListener("pointerdown", onNavigationPress, true);
      renderer.domElement.removeEventListener("mousedown", onMiddlePress);
      renderer.domElement.removeEventListener("wheel", onWheel);
      renderer.domElement.removeEventListener("pointerdown", onPointerDown);
      window.removeEventListener("pointermove", onPointerMove);
      window.removeEventListener("pointerup", onPointerUp);
      window.removeEventListener("pointercancel", onPointerCancel);
      clearLongPress();
      renderer.domElement.removeEventListener("contextmenu", onContextMenu);
      controls.dispose();
      transform.dispose();
      renderer.dispose();
      renderer.domElement.remove();
    };
  }, []);

  // The background follows the theme: redrawn when the `theme` prop changes.
  const themeKey = JSON.stringify(useOrcaSlicerProps().theme ?? null);
  useEffect(() => {
    const scene = sceneRef.current;
    const host = hostRef.current;
    if (!scene || !host) return;
    const backdrop = createStudioBackdropTexture(host);
    scene.background = backdrop;
    return () => backdrop.dispose();
  }, [themeKey]);

  // Defer official 3D hotend STL mesh until Preview tab is opened
  useEffect(() => {
    let cancelled = false;
    const url = ws.machineModel?.hotend_model_url;
    if (!url) {
      hotendGeomRef.current = null;
      return;
    }
    if (ws.tab !== "preview") return;
    loadPrinterAssetSTL(ws.api, url).then((geom) => {
      if (!cancelled) hotendGeomRef.current = geom;
    });
    return () => {
      cancelled = true;
    };
  }, [ws.api, ws.machineModel?.hotend_model_url, ws.tab]);

  // Rebuild Printer Build Plate (official STL bed model + official SVG silkscreen + exclusion area + volume cage)
  useEffect(() => {
    const group = bedGroupRef.current;
    if (!group) return;
    let cancelled = false;

    const clearBedGroup = () => {
      while (group.children.length) {
        const c = group.children.pop()!;
        c.traverse((n) => {
          const mesh = n as THREE.Mesh;
          if (mesh.geometry && !mesh.userData?.sharedAsset) mesh.geometry.dispose();
          const m = mesh.material;
          if (Array.isArray(m)) m.forEach((x) => {
            if ((x as THREE.MeshStandardMaterial).map) (x as THREE.MeshStandardMaterial).map!.dispose();
            x.dispose();
          });
          else if (m) {
            if ((m as THREE.MeshStandardMaterial).map) (m as THREE.MeshStandardMaterial).map!.dispose();
            m.dispose();
          }
        });
      }
    };

    const [bw, bd, bh] = ws.buildVolume;
    const bedModelUrl = ws.machineModel?.bed_model_url || null;
    const bedTextureUrl = ws.machineModel?.bed_texture_url || null;
    const excludeArea = ws.bedExcludeArea || [];

    const buildPlate = (bedStlGeom: THREE.BufferGeometry | null, logoImg: HTMLImageElement | null) => {
      if (cancelled) return;
      clearBedGroup();

      // Official 3D printer build plate STL (e.g. bbl-3dp-A1M.stl, bbl-3dp-X1.stl) shaded with OrcaSlicer hotbed.fs
      if (bedStlGeom) {
        const stlMat = createOrcaHotbedMaterial(ws.bedType.includes("Textured") ? "#52504c" : "#4f545e", 0.04, true);
        const stlMesh = new THREE.Mesh(bedStlGeom, stlMat);
        stlMesh.position.set(0, 0, -0.05);
        stlMesh.userData = { sharedAsset: true };
        group.add(stlMesh);

        const chassis = new THREE.Mesh(
          new THREE.BoxGeometry(bw + 2, bd + 2, 2.0),
          createOrcaHotbedMaterial("#2b2f38", 0.02, false)
        );
        chassis.position.set(bw / 2, bd / 2, -1.65);
        group.add(chassis);
      } else {
        const plateBase = new THREE.Mesh(
          new THREE.BoxGeometry(bw + 4, bd + 4, 2.2),
          createOrcaHotbedMaterial("#363a42", 0.03, false)
        );
        plateBase.position.set(bw / 2, bd / 2, -1.25);
        group.add(plateBase);
      }

      // Printable surface overlay (unlit OrcaSlicer printbed.fs radial gradient + grid + official SVG logo + exclusion zone)
      const tex = createBedTexture(bw, bd, ws.bedType, logoImg, excludeArea);
      const bedGeo = new THREE.PlaneGeometry(bw, bd);
      const bedMat = new THREE.MeshBasicMaterial({
        map: tex,
        polygonOffset: true,
        polygonOffsetFactor: 1,
        polygonOffsetUnits: 1,
      });
      const bedMesh = new THREE.Mesh(bedGeo, bedMat);
      bedMesh.position.set(bw / 2, bd / 2, -0.02);
      group.add(bedMesh);

      // Unified soft contact shadow receiver directly on the build plate (matches OrcaSlicer printbed_shadow.fs)
      if (renderCfg.shadowsEnabled) {
        const shadowGeo = new THREE.PlaneGeometry(bw, bd);
        const shadowMat = new THREE.ShadowMaterial({
          color: 0x000000,
          opacity: 0.3,
          transparent: true,
          depthWrite: false,
        });
        const shadowMesh = new THREE.Mesh(shadowGeo, shadowMat);
        shadowMesh.position.set(bw / 2, bd / 2, 0.01);
        shadowMesh.receiveShadow = true;
        group.add(shadowMesh);
      }

      // Re-center shadow frustum cleanly on the active build plate
      if (keyLightRef.current) {
        const kl = keyLightRef.current;
        const half = Math.max(bw, bd) * 0.78;
        kl.position.set(bw / 2 + half * 1.2, bd / 2 - half * 1.1, Math.max(360, bh * 1.8));
        kl.target.position.set(bw / 2, bd / 2, 0);
        kl.target.updateMatrixWorld();
        kl.shadow.camera.left = -half;
        kl.shadow.camera.right = half;
        kl.shadow.camera.top = half;
        kl.shadow.camera.bottom = -half;
        kl.shadow.camera.updateProjectionMatrix();
      }

      // Origin XYZ axes triad (24mm)
      const addAxis = (to: [number, number, number], hex: string) => {
        const g = new THREE.BufferGeometry().setFromPoints([
          new THREE.Vector3(0, 0, 0.2),
          new THREE.Vector3(to[0], to[1], to[2] + 0.2),
        ]);
        group.add(new THREE.Line(g, new THREE.LineBasicMaterial({ color: hex })));
      };
      addAxis([24, 0, 0], "#ef4444");
      addAxis([0, 24, 0], "#22c55e");
      addAxis([0, 0, 24], "#3b82f6");

      // Re-aim and scale camera distance cleanly when build volume changes
      if (controlsRef.current && cameraRef.current) {
        const cx = bw / 2;
        const cy = bd / 2;
        const dist = Math.max(bw, bd) * 1.48;
        controlsRef.current.target.set(cx, cy, Math.min(20, bh * 0.1));
        cameraRef.current.position.set(cx + dist * 0.72, cy - dist * 0.88, dist * 0.66);
        controlsRef.current.update();
      }
    };

    // Draw immediately with fallback, then upgrade seamlessly once STL/SVG resolve (usually <5ms cached)
    buildPlate(null, null);
    if (bedModelUrl || bedTextureUrl) {
      Promise.all([
        bedModelUrl ? loadPrinterAssetSTL(ws.api, bedModelUrl) : Promise.resolve(null),
        bedTextureUrl ? loadPrinterAssetSVG(ws.api, bedTextureUrl) : Promise.resolve(null),
      ]).then(([stlGeom, svgImg]) => {
        buildPlate(stlGeom, svgImg);
      });
    }

    return () => {
      cancelled = true;
    };
  }, [
    ws.api,
    ws.buildVolume,
    ws.bedType,
    ws.machineModel?.bed_model_url,
    ws.machineModel?.bed_texture_url,
    ws.bedExcludeArea,
    renderCfg.shadowsEnabled,
  ]);

  // Rebuild Prepare 3D Models + SubParts + TransformControls + Cut Plane + Measure Line
  useEffect(() => {
    const group = modelsGroupRef.current;
    const overlay = overlayGroupRef.current;
    const transform = transformRef.current;
    if (!group || !overlay || !transform) return;

    transform.detach();
    // Where each model is on screen now, which is where it glides from.
    const shown = new Map(
      [...objectMeshMapRef.current].map(([id, mesh]) => [id, { position: mesh.position.clone(), quaternion: mesh.quaternion.clone() }])
    );
    objectMeshMapRef.current.clear();
    glidesRef.current.clear();
    const reduceMotion = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;

    const clearGroup = (g: THREE.Group) => {
      while (g.children.length) {
        const c = g.children.pop()!;
        c.traverse((n) => {
          if ((n as THREE.Mesh).geometry) (n as THREE.Mesh).geometry.dispose();
          const m = (n as THREE.Mesh).material;
          if (Array.isArray(m)) m.forEach((x) => x.dispose());
          else if (m) m.dispose();
        });
      }
    };
    clearGroup(group);
    clearGroup(overlay);

    const showPrepareModels = ws.tab === "prepare" || (ws.tab === "preview" && ws.showGhost);
    if (!showPrepareModels) return;

    const filamentColors = ws.filaments.map((f) => f.color);
    const [bw, bd, bh] = ws.buildVolume;

    for (const obj of ws.activePlate.objects) {
      if (!obj.visible) continue;
      const baseHex = filamentColors[obj.filamentIndex] || "#22c55e";
      const geom = buildObjectBufferGeometry(obj, baseHex, filamentColors, ws.showOverhangs, ws.tool);
      const isSelected = ws.tab === "prepare" && obj.id === ws.selectedObjectId;
      const mat =
        ws.tab === "preview"
          ? createOrcaModelMaterial({
              lightingModel: renderCfg.lightingModel,
              buildVolume: ws.buildVolume,
              opacity: 0.18,
              overrideHex: "#94a3b8",
            })
          : createOrcaModelMaterial({
              lightingModel: renderCfg.lightingModel,
              buildVolume: ws.buildVolume,
              selected: isSelected,
              wireframe: ws.wireframe,
            });

      const mesh = new THREE.Mesh(geom, mat);
      if (ws.tab === "prepare") {
        mesh.castShadow = renderCfg.shadowsEnabled;
      }
      mesh.position.set(obj.position[0], obj.position[1], obj.position[2]);
      mesh.rotation.set(
        THREE.MathUtils.degToRad(obj.rotation[0]),
        THREE.MathUtils.degToRad(obj.rotation[1]),
        THREE.MathUtils.degToRad(obj.rotation[2]),
        "XYZ"
      );
      mesh.scale.set(obj.scale[0], obj.scale[1], obj.scale[2]);
      mesh.userData = { objectId: obj.id };
      group.add(mesh);
      objectMeshMapRef.current.set(obj.id, mesh);

      const from = shown.get(obj.id);
      const glides =
        ws.tab === "prepare" && !reduceMotion && from !== undefined &&
        (from.position.distanceTo(mesh.position) > 0.05 || from.quaternion.angleTo(mesh.quaternion) > 0.002);
      if (glides) {
        glidesRef.current.set(obj.id, {
          start: performance.now(),
          fromPosition: from.position,
          fromQuaternion: from.quaternion,
          toPosition: mesh.position.clone(),
          toQuaternion: mesh.quaternion.clone(),
        });
        mesh.position.copy(from.position);
        mesh.quaternion.copy(from.quaternion);
      }

      // Selection or out-of-bounds bounding box
      if (ws.tab === "prepare") {
        const wb = getObjectWorldBounds(obj);
        const oob = isOutsideVolume(wb, bw, bd, bh);
        if (isSelected || oob) {
          const box = new THREE.BoxGeometry(wb.size[0] + 0.6, wb.size[1] + 0.6, wb.size[2] + 0.6);
          const edges = new THREE.LineSegments(
            new THREE.EdgesGeometry(box),
            new THREE.LineBasicMaterial({ color: oob ? OUTSIDE_COLOR : SELECTED_COLOR })
          );
          box.dispose();
          edges.position.set(wb.center[0], wb.center[1], wb.center[2]);
          edges.userData = { objectId: obj.id, home: edges.position.clone(), outline: true };
          edges.visible = !glides;
          overlay.add(edges);
        }

        // Render subParts (modifiers / negative parts / support enforcers & blockers)
        const subColors: Record<SubPartType, string> = {
          modifier_part: "#f59e0b",
          negative_part: "#ef4444",
          support_enforcer: "#22c55e",
          support_blocker: "#f43f5e",
        };
        for (const sp of obj.subParts) {
          const spGeom = new THREE.BufferGeometry();
          spGeom.setAttribute("position", new THREE.BufferAttribute(sp.geometry.positions, 3));
          spGeom.setAttribute("normal", new THREE.BufferAttribute(sp.geometry.normals, 3));
          const spMat = createOrcaModelMaterial({
            lightingModel: renderCfg.lightingModel,
            buildVolume: ws.buildVolume,
            opacity: 0.38,
            overrideHex: subColors[sp.subtype],
          });
          const spMesh = new THREE.Mesh(spGeom, spMat);
          spMesh.position.set(
            obj.position[0] + sp.position[0],
            obj.position[1] + sp.position[1],
            obj.position[2] + sp.position[2]
          );
          spMesh.scale.set(sp.scale[0], sp.scale[1], sp.scale[2]);
          spMesh.userData = { objectId: obj.id, home: spMesh.position.clone() };
          spMesh.visible = !glides;
          overlay.add(spMesh);
        }
      }
    }

    showModelDragRef.current();

    // Attach TransformControls gizmo for move / rotate / scale
    if (ws.tab === "prepare" && ws.selectedObjectId && (ws.tool === "move" || ws.tool === "rotate" || ws.tool === "scale")) {
      const targetMesh = objectMeshMapRef.current.get(ws.selectedObjectId);
      if (targetMesh) {
        transform.setMode(ws.tool === "move" ? "translate" : ws.tool);
        transform.attach(targetMesh);
      }
    }

    // Cut Plane visual indicator
    if (ws.tab === "prepare" && ws.tool === "cut" && ws.selectedObject) {
      const wb = getObjectWorldBounds(ws.selectedObject);
      const pw = Math.max(wb.size[0] + 24, 40);
      const pd = Math.max(wb.size[1] + 24, 40);
      const cutMesh = new THREE.Mesh(
        new THREE.PlaneGeometry(pw, pd),
        new THREE.MeshBasicMaterial({
          color: hostRef.current ? themeColor(hostRef.current, "--accent", "#22c55e") : "#22c55e",
          transparent: true,
          opacity: 0.25,
          side: THREE.DoubleSide,
          depthWrite: false,
        })
      );
      cutMesh.position.set(wb.center[0], wb.center[1], ws.cutHeight);
      overlay.add(cutMesh);

      const border = new THREE.LineSegments(
        new THREE.EdgesGeometry(new THREE.PlaneGeometry(pw, pd)),
        new THREE.LineBasicMaterial({ color: hostRef.current ? themeColor(hostRef.current, "--accent-text", "#4ade80") : "#4ade80" })
      );
      border.position.set(wb.center[0], wb.center[1], ws.cutHeight);
      overlay.add(border);
    }

    // Measure 3D line + points
    if (ws.tab === "prepare" && ws.measurePoints.length > 0) {
      for (const pt of ws.measurePoints) {
        const dot = new THREE.Mesh(
          new THREE.SphereGeometry(1.1, 14, 14),
          new THREE.MeshBasicMaterial({ color: "#38bdf8" })
        );
        dot.position.set(pt[0], pt[1], pt[2]);
        overlay.add(dot);
      }
      if (ws.measurePoints.length === 2) {
        const [a, b] = ws.measurePoints;
        const lineGeo = new THREE.BufferGeometry().setFromPoints([
          new THREE.Vector3(a[0], a[1], a[2]),
          new THREE.Vector3(b[0], b[1], b[2]),
        ]);
        overlay.add(new THREE.Line(lineGeo, new THREE.LineBasicMaterial({ color: "#38bdf8" })));
      }
    }
  }, [
    ws.tab,
    ws.activePlate.objects,
    ws.selectedObjectId,
    ws.selectedObject,
    ws.filaments,
    ws.buildVolume,
    ws.tool,
    ws.showOverhangs,
    ws.wireframe,
    ws.cutHeight,
    ws.measurePoints,
    ws.showGhost,
    renderCfg.shadowsEnabled,
  ]);

  // Rebuild Preview G-code Toolpaths via direct WebGL2 port of OrcaSlicer's libvgcode volumetric renderer
  useEffect(() => {
    const group = gcodeGroupRef.current;
    const extras = gcodeExtrasGroupRef.current;
    if (!group || !extras) return;

    // Clear per-update overlays (seams, retractions, nozzle, section cut guide) without touching cached VGCodeRenderer
    while (extras.children.length) {
      const c = extras.children.pop()!;
      c.traverse((n) => {
        const mesh = n as THREE.Mesh;
        if (mesh.geometry && !mesh.userData?.sharedAsset) mesh.geometry.dispose();
        const m = mesh.material;
        if (Array.isArray(m)) m.forEach((x) => x.dispose());
        else if (m) m.dispose();
      });
    }

    if (ws.tab !== "preview" || !ws.parsedGcode) {
      group.visible = false;
      return;
    }

    const g = ws.parsedGcode;
    group.visible = true;

    // Create or reuse GPU VGCodeRenderer for this ParsedGcode (textures stay resident on GPU!)
    if (!vgRendererRef.current || vgRendererRef.current.gcode !== g) {
      if (vgRendererRef.current) {
        group.remove(vgRendererRef.current.renderer.group);
        vgRendererRef.current.renderer.dispose();
      }
      const vg = new VGCodeRenderer(g);
      vgRendererRef.current = { gcode: g, renderer: vg };
      group.add(vg.group);
    }

    const maxSeg = Math.min(g.segmentCount, Math.max(0, ws.moveIndex));
    vgRendererRef.current.renderer.update({
      layerBottom: ws.layerBottom,
      layerTop: ws.layerTop,
      moveIndex: maxSeg,
      hiddenFeatures: ws.hiddenFeatures as Set<GcodeFeatureType>,
      colorScheme: ws.colorScheme,
      filaments: ws.filaments,
      realisticGloss: ws.realisticGloss,
      dimLowerLayers: ws.dimLowerLayers,
      sectionCutEnabled: ws.sectionCutEnabled,
      sectionCutAxis: ws.sectionCutAxis,
      sectionCutPosition: ws.sectionCutPosition,
    });

    if (maxSeg === 0) return;

    const topZ = g.layers[ws.layerTop]?.z ?? Infinity;
    const botZ = g.layers[ws.layerBottom]?.z ?? 0;

    const passesSectionCut = (px: number, py: number, pz: number) => {
      if (!ws.sectionCutEnabled) return true;
      if (ws.sectionCutAxis === "x") return px <= ws.sectionCutPosition + 0.05;
      if (ws.sectionCutAxis === "y") return py >= ws.sectionCutPosition - 0.05;
      return pz <= ws.sectionCutPosition + 0.05;
    };

    // Z-Seam markers
    if (ws.showSeams && g.seams.length >= 3) {
      const pts: number[] = [];
      for (let i = 0; i < g.seams.length; i += 3) {
        const sx = g.seams[i], sy = g.seams[i + 1], sz = g.seams[i + 2];
        if (sz >= botZ - 0.05 && sz <= topZ + 0.05 && passesSectionCut(sx, sy, sz)) {
          pts.push(sx, sy, sz);
        }
      }
      if (pts.length) {
        const pg = new THREE.BufferGeometry();
        pg.setAttribute("position", new THREE.Float32BufferAttribute(pts, 3));
        extras.add(new THREE.Points(pg, new THREE.PointsMaterial({ color: "#ffffff", size: 2.2, sizeAttenuation: true })));
      }
    }

    // Retraction markers
    if (ws.showRetractions && g.retractions.length >= 3) {
      const pts: number[] = [];
      for (let i = 0; i < g.retractions.length; i += 3) {
        const rx = g.retractions[i], ry = g.retractions[i + 1], rz = g.retractions[i + 2];
        if (rz >= botZ - 0.05 && rz <= topZ + 0.05 && passesSectionCut(rx, ry, rz)) {
          pts.push(rx, ry, rz);
        }
      }
      if (pts.length) {
        const pg = new THREE.BufferGeometry();
        pg.setAttribute("position", new THREE.Float32BufferAttribute(pts, 3));
        extras.add(new THREE.Points(pg, new THREE.PointsMaterial({ color: "#38bdf8", size: 2.4, sizeAttenuation: true })));
      }
    }

    // Section Cut Plane visual guide
    if (ws.sectionCutEnabled) {
      const bMin = g.bounds.min;
      const bMax = g.bounds.max;
      const pad = 10;
      const sx = Math.max(20, bMax[0] - bMin[0] + pad * 2);
      const sy = Math.max(20, bMax[1] - bMin[1] + pad * 2);
      const sz = Math.max(12, bMax[2] - bMin[2] + pad);
      const cx = (bMin[0] + bMax[0]) * 0.5;
      const cy = (bMin[1] + bMax[1]) * 0.5;
      const cz = Math.max(sz * 0.5, (bMin[2] + bMax[2]) * 0.5);
      const planeW = ws.sectionCutAxis === "x" ? sy : sx;
      const planeH = ws.sectionCutAxis === "z" ? sy : sz;
      const planeGeom = new THREE.PlaneGeometry(planeW, planeH);
      const cutFrame = new THREE.LineSegments(
        new THREE.EdgesGeometry(planeGeom),
        new THREE.LineBasicMaterial({ color: "#38bdf8", transparent: true, opacity: 0.75 })
      );
      planeGeom.dispose();
      if (ws.sectionCutAxis === "x") {
        cutFrame.rotation.set(Math.PI / 2, Math.PI / 2, 0);
        cutFrame.position.set(ws.sectionCutPosition, cy, cz);
      } else if (ws.sectionCutAxis === "y") {
        cutFrame.rotation.set(Math.PI / 2, 0, 0);
        cutFrame.position.set(cx, ws.sectionCutPosition, cz);
      } else {
        cutFrame.position.set(cx, cy, ws.sectionCutPosition);
      }
      extras.add(cutFrame);
    }

    // Animated Extruder Nozzle Head (matches OrcaSlicer desktop: only visible while scrubbing the move slider or playing!)
    const activeLayerEndSeg = g.layers[ws.layerTop]?.endSegment ?? g.segmentCount;
    const isScrubbingMoves = ws.isPlaying || maxSeg < activeLayerEndSeg;
    if (ws.showNozzle && maxSeg > 0 && isScrubbingMoves) {
      const travelIdx = INDEX_TO_FEATURE.indexOf("Travel");
      const customIdx = INDEX_TO_FEATURE.indexOf("Custom");
      let nozzleSeg = maxSeg - 1;
      for (let i = maxSeg - 1; i >= 0; i--) {
        const l = g.layersArr[i];
        if (l < ws.layerBottom || l > ws.layerTop) continue;
        const fi = g.features[i];
        if (fi !== travelIdx && fi !== customIdx) {
          nozzleSeg = i;
          break;
        }
      }
      const last = nozzleSeg * 3;
      const nx = g.ends[last], ny = g.ends[last + 1], nz = g.ends[last + 2];
      const hotendGeom = hotendGeomRef.current;
      if (hotendGeom) {
        const nozzle = new THREE.Mesh(
          hotendGeom,
          createOrcaHotbedMaterial("#b8c2d0", 0.08, false)
        );
        // Official bbl-3dp-hotend.stl has nozzle tip at Z=+12 and heatsink at Z=0; flip so tip points down onto bead
        nozzle.rotation.set(Math.PI, 0, 0);
        nozzle.position.set(nx, ny, nz + 12.15);
        nozzle.userData = { sharedAsset: true };
        extras.add(nozzle);
      } else {
        const cone = new THREE.ConeGeometry(2.6, 8, 16);
        cone.rotateX(-Math.PI / 2);
        const nozzle = new THREE.Mesh(
          cone,
          createOrcaHotbedMaterial("#d97706", 0.14, false)
        );
        nozzle.position.set(nx, ny, nz + 4.1);
        extras.add(nozzle);
      }
    }
  }, [
    ws.tab,
    ws.parsedGcode,
    ws.layerTop,
    ws.layerBottom,
    ws.moveIndex,
    ws.isPlaying,
    ws.colorScheme,
    ws.hiddenFeatures,
    ws.filaments,
    ws.showSeams,
    ws.showRetractions,
    ws.showNozzle,
    ws.realisticGloss,
    ws.dimLowerLayers,
    ws.sectionCutEnabled,
    ws.sectionCutAxis,
    ws.sectionCutPosition,
  ]);

  // Camera presets (OrcaSlicer desktop 0=Iso, 1=Top, 2=Bottom, 3=Front, 4=Back, 5=Left, 6=Right, Shift+F=Fit)
  const setCameraPreset = useCallback((preset: CameraPresetId) => {
    const cam = cameraRef.current;
    const ctrl = controlsRef.current;
    const curWs = wsRef.current;
    if (!cam || !ctrl) return;
    freeCameraRef.current = false;
    if (preset === "fit" && curWs.tab === "preview" && curWs.parsedGcode) {
      const bMin = curWs.parsedGcode.bounds.min;
      const bMax = curWs.parsedGcode.bounds.max;
      const cx = (bMin[0] + bMax[0]) * 0.5;
      const cy = (bMin[1] + bMax[1]) * 0.5;
      const cz = (bMin[2] + bMax[2]) * 0.5;
      const span = Math.max(18, bMax[0] - bMin[0], bMax[1] - bMin[1], bMax[2] - bMin[2]);
      const dist = span * 1.95;
      ctrl.target.set(cx, cy, cz);
      cam.position.set(cx + dist * 0.62, cy - dist * 0.88, cz + dist * 0.62);
      ctrl.update();
      return;
    }
    if (preset === "fit" && curWs.tab === "prepare" && curWs.selectedObject) {
      const wb = getObjectWorldBounds(curWs.selectedObject);
      const span = Math.max(24, wb.size[0], wb.size[1], wb.size[2]);
      const dist = span * 2.2;
      ctrl.target.set(wb.center[0], wb.center[1], wb.center[2]);
      cam.position.set(wb.center[0] + dist * 0.68, wb.center[1] - dist * 0.85, wb.center[2] + dist * 0.62);
      ctrl.update();
      return;
    }
    const [bw, bd] = curWs.buildVolume;
    const cx = bw / 2, cy = bd / 2;
    const dist = Math.max(bw, bd) * 1.48;
    ctrl.target.set(cx, cy, 18);
    if (preset === "iso" || preset === "fit") cam.position.set(cx + dist * 0.72, cy - dist * 0.88, dist * 0.66);
    else if (preset === "top") cam.position.set(cx, cy - 0.5, dist * 1.35);
    else if (preset === "bottom") cam.position.set(cx, cy - 0.5, -dist * 1.25);
    else if (preset === "front") cam.position.set(cx, cy - dist * 1.2, 42);
    else if (preset === "back") cam.position.set(cx, cy + dist * 1.2, 42);
    else if (preset === "left") cam.position.set(cx - dist * 1.2, cy, 42);
    else if (preset === "right") cam.position.set(cx + dist * 1.2, cy, 42);
    ctrl.update();
  }, []);

  // Camera presets requested by this instance's hotkeys (0-6, Shift+F) and 3D mouse buttons
  useEffect(() => ws.onCameraPreset(setCameraPreset), [ws.onCameraPreset, setCameraPreset]);

  // Dismiss SpaceMouse and Viewport Shading popovers on outside click
  useEffect(() => {
    if (!smPopoverOpen && !renderPopOpen) return;
    const onDown = (e: PointerEvent) => {
      if (smPopoverOpen && smPopRef.current && !smPopRef.current.contains(e.target as Node)) {
        setSmPopoverOpen(false);
      }
      if (renderPopOpen && renderPopRef.current && !renderPopRef.current.contains(e.target as Node)) {
        setRenderPopOpen(false);
      }
    };
    window.addEventListener("pointerdown", onDown);
    return () => window.removeEventListener("pointerdown", onDown);
  }, [smPopoverOpen, renderPopOpen]);

  const updateRenderCfg = (patch: Partial<OrcaViewportRenderConfig>) => {
    setRenderCfg((prev) => {
      const next = { ...prev, ...patch };
      saveViewportRenderConfig(next);
      return next;
    });
  };

  // Orca keeps 3Dconnexion settings per device.
  const smDeviceKey = deviceStatus.deviceName ?? "default";
  const smLoadedKeyRef = useRef<string | null>(null);
  useEffect(() => {
    smLoadedKeyRef.current = smDeviceKey;
    setSmParams(loadSpaceMouseParams(smDeviceKey));
  }, [smDeviceKey]);
  useEffect(() => {
    if (smInputRef.current) smInputRef.current.params = smParams;
    if (smLoadedKeyRef.current === smDeviceKey) saveSpaceMouseParams(smDeviceKey, smParams);
  }, [smParams, smDeviceKey]);

  // Ctrl+M shows the 3Dconnexion settings, as in OrcaSlicer.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement | null;
      if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.tagName === "SELECT" || t.isContentEditable)) return;
      if (!wsRef.current.acceptsShortcut(e)) return;
      if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === "m") {
        e.preventDefault();
        setRenderPopOpen(false);
        setSmPopoverOpen((v) => !v);
      }
    };
    return wsRef.current.addKeyListener(onKey);
  }, []);

  const pairSpaceMouse = async () => {
    try {
      await smInputRef.current?.pair();
    } catch (err) {
      if (err instanceof DOMException && err.name === "NotFoundError") return; // chooser dismissed
      ws.notify(err instanceof Error ? err.message : "Could not open the 3D mouse", "error");
    }
  };

  const connectDriver = async () => {
    const ok = await navlibRef.current?.connect();
    if (!ok) ws.notify("The 3Dconnexion driver did not answer. Install or start 3DxWare 10, then try again.", "error");
  };

  const updateSmParams = (patch: Partial<SpaceMouseParams>) => setSmParams((prev) => ({ ...prev, ...patch }));

  // Dismiss context menu on outside click or Escape
  useEffect(() => {
    if (!ctxMenu) return;
    const onDown = (e: MouseEvent) => {
      if (ctxMenuRef.current && !ctxMenuRef.current.contains(e.target as Node)) {
        setCtxMenu(null);
        setSubmenu(null);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && wsRef.current.ownsEvent(e)) {
        setCtxMenu(null);
        setSubmenu(null);
      }
    };
    window.addEventListener("pointerdown", onDown);
    const removeKey = wsRef.current.addKeyListener(onKey);
    return () => {
      window.removeEventListener("pointerdown", onDown);
      removeKey();
    };
  }, [ctxMenu]);

  const closeCtx = () => {
    setCtxMenu(null);
    setSubmenu(null);
  };

  const openSubmenu = (id: string, el: HTMLElement) => {
    // Fixed popovers are positioned relative to the instance root.
    const root = ws.rootRect();
    const r = el.getBoundingClientRect();
    const rect = { left: r.left - root.left, right: r.right - root.left, top: r.top - root.top };
    const subW = 204;
    const openLeft = rect.right + subW + 8 > root.width;
    const left = openLeft ? Math.max(8, rect.left - subW - 4) : rect.right + 4;
    const top = Math.max(8, Math.min(root.height - 240, rect.top - 4));
    setSubmenu({ id, top, left });
  };

  const ctxObject = ctxMenu?.objectId
    ? ws.activePlate.objects.find((o) => o.id === ctxMenu.objectId) || null
    : null;
  const ctxRoot = ctxMenu ? ws.rootRect() : null;
  const ctxLeft = ctxMenu && ctxRoot ? Math.max(8, Math.min(ctxMenu.x - ctxRoot.left, ctxRoot.width - 238)) : 0;
  const ctxTop = ctxMenu && ctxRoot
    ? Math.max(8, Math.min(ctxMenu.y - ctxRoot.top, ctxRoot.height - (ctxObject ? 490 : 340)))
    : 0;
  const cfg = ws.config;

  return (
    <div
      className="viewport-canvas-host"
      ref={hostRef}
      onDragOver={(e) => {
        if (!cfg.import) return;
        e.preventDefault();
        setDragOver(true);
      }}
      onDragLeave={() => setDragOver(false)}
      onDrop={(e) => {
        if (!cfg.import) return;
        e.preventDefault();
        setDragOver(false);
        if (e.dataTransfer.files?.length) ws.importFiles(e.dataTransfer.files);
      }}
    >
      {dragOver && (
        <div
          style={{
            position: "absolute",
            inset: 12,
            border: "2px dashed var(--accent)",
            borderRadius: 12,
            background: "color-mix(in srgb, var(--accent) 8%, transparent)",
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            fontSize: 15,
            fontWeight: 600,
            color: "var(--accent-text)",
            pointerEvents: "none",
            zIndex: 50,
          }}
        >
          Drop STL, OBJ, or 3MF files onto the build plate
        </div>
      )}

      {/* Camera Presets HUD (raised above move scrubber in Preview mode) */}
      <div
        className="camera-hud"
        style={ws.tab === "preview" && ws.parsedGcode ? { bottom: 60 } : undefined}
        role="toolbar"
        aria-label="Camera views"
      >
        {(
          [
            ["iso", "Iso", "0"],
            ["top", "Top", "1"],
            ["front", "Front", "3"],
            ["right", "Right", "6"],
            ["fit", "Fit", "Shift+F"],
          ] as const
        ).map(([id, label, keyHint]) => (
          <button
            key={id}
            className="camera-btn"
            aria-label={`${label} view (${keyHint})`}
            onClick={() => setCameraPreset(id)}
          >
            {label}
          </button>
        ))}
        {ws.tab === "prepare" && (
          <button
            className={`camera-btn ${ws.wireframe ? "active" : ""}`}
            aria-label="Wire — toggle wireframe (W)"
            onClick={() => ws.setWireframe((v) => !v)}
          >
            Wire
          </button>
        )}
        <div ref={renderPopRef} style={{ position: "relative", display: "inline-flex" }}>
          <button
            className={`camera-btn ${renderPopOpen ? "active" : ""}`}
            aria-label="Viewport rendering — shader, SSAO, and shadows"
            title="Viewport rendering settings (Orca Studio / Classic, SSAO, Shadows)"
            onClick={() => {
              setRenderPopOpen((v) => !v);
              setSmPopoverOpen(false);
            }}
          >
            View
          </button>

          {renderPopOpen && (
            <div className="spacemouse-popover" role="dialog" aria-label="Viewport rendering settings">
              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                <strong style={{ fontSize: 12 }}>Viewport Shading</strong>
                <span className="mono" style={{ fontSize: 10.5, color: "var(--text-muted)" }}>
                  Orca 2.5
                </span>
              </div>
              <div className="segmented" role="group" aria-label="Lighting shader">
                <button
                  type="button"
                  className={`segmented-btn ${renderCfg.lightingModel === "studio" ? "active" : ""}`}
                  onClick={() => updateRenderCfg({ lightingModel: "studio" })}
                >
                  Studio
                </button>
                <button
                  type="button"
                  className={`segmented-btn ${renderCfg.lightingModel === "classic" ? "active" : ""}`}
                  onClick={() => updateRenderCfg({ lightingModel: "classic" })}
                >
                  Orca Classic
                </button>
              </div>
              <label style={{ display: "inline-flex", alignItems: "center", gap: 6, fontSize: 11.5, cursor: "pointer" }}>
                <input
                  type="checkbox"
                  checked={renderCfg.ssaoEnabled}
                  onChange={(e) => updateRenderCfg({ ssaoEnabled: e.target.checked })}
                />
                Ambient occlusion (SSAO)
              </label>
              <label style={{ display: "inline-flex", alignItems: "center", gap: 6, fontSize: 11.5, cursor: "pointer" }}>
                <input
                  type="checkbox"
                  checked={renderCfg.shadowsEnabled}
                  onChange={(e) => updateRenderCfg({ shadowsEnabled: e.target.checked })}
                />
                Plate contact shadows
              </label>
            </div>
          )}
        </div>
        <label className="camera-nav" title={`Mouse controls: ${navigation.hint}`}>
          <Mouse size={12} aria-hidden="true" />
          <select
            aria-label="Mouse controls"
            value={navigation.id}
            onChange={(e) => {
              const next = NAVIGATION_PRESETS.find((p) => p.id === e.target.value)!;
              setNavigation(next);
              saveNavigationPreset(next);
              ws.notify(`${next.label} controls: ${next.hint}`, "info");
              // Back to the view, so the letter shortcuts work again.
              e.target.blur();
            }}
          >
            {NAVIGATION_PRESETS.map((p) => (
              <option key={p.id} value={p.id}>
                {p.label}
              </option>
            ))}
          </select>
          <ChevronDown size={11} aria-hidden="true" />
        </label>
        <div ref={smPopRef} style={{ position: "relative", display: "inline-flex" }}>
          <button
            className={`camera-btn spacemouse-btn ${smStatus.connected ? "active" : ""}`}
            aria-label="3D mouse: 3Dconnexion settings (Ctrl+M)"
            title={smStatus.connected ? `${smStatus.deviceName} — 3Dconnexion settings (Ctrl+M)` : "3Dconnexion 3D mouse (Ctrl+M)"}
            onClick={() => {
              setRenderPopOpen(false);
              setSmPopoverOpen((v) => !v);
            }}
          >
            <span className={`sm-dot ${smStatus.connected ? "connected" : ""}`} aria-hidden="true" />
            3D
          </button>

          {smPopoverOpen && (
            <div className="spacemouse-popover sm-settings" role="dialog" aria-label="3Dconnexion settings">
              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                <strong style={{ fontSize: 12 }}>3Dconnexion</strong>
                <span className="mono" style={{ fontSize: 10.5, color: smStatus.connected ? "var(--accent-text)" : "var(--text-muted)" }}>
                  {smStatus.source === "driver" ? "Driver" : smStatus.source === "webhid" ? "WebHID" : smStatus.source === "gamepad" ? "Gamepad" : "Not connected"}
                </span>
              </div>
              {smStatus.deviceName && <div style={{ fontSize: 11, color: "var(--text-secondary)" }}>{smStatus.deviceName}</div>}

              {smStatus.source === "driver" ? (
                <div className="sm-note">
                  The 3Dconnexion driver moves the view with your 3DxWare speeds and buttons. Orca commands are listed in 3Dconnexion
                  Settings, where you can put them on any button.
                </div>
              ) : (
                <>
                  {!smStatus.connected && (
                    <div className="sm-note">Move the cap to connect. With 3DxWare installed, connect to the driver once and it reconnects by itself.</div>
                  )}
                  <div className="sm-group-label">Speed</div>
                  {(
                    [
                      ["translationSpeed", "Translate"],
                      ["rotationSpeed", "Rotation"],
                      ["zoomSpeed", "Zoom"],
                    ] as const
                  ).map(([key, label]) => (
                    <label key={key} className="sm-slider">
                      <span>{label}</span>
                      <input
                        type="range"
                        min={SPACEMOUSE_PARAM_LIMITS[key][0]}
                        max={SPACEMOUSE_PARAM_LIMITS[key][1]}
                        step={0.1}
                        value={smParams[key]}
                        onChange={(e) => updateSmParams({ [key]: Number(e.target.value) })}
                      />
                      <span className="mono">{smParams[key].toFixed(1)}</span>
                    </label>
                  ))}
                  <div className="sm-group-label">Deadzone</div>
                  {(
                    [
                      ["translationDeadzone", "Translation/Zoom"],
                      ["rotationDeadzone", "Rotation"],
                    ] as const
                  ).map(([key, label]) => (
                    <label key={key} className="sm-slider">
                      <span>{label}</span>
                      <input
                        type="range"
                        min={0}
                        max={SPACEMOUSE_PARAM_LIMITS[key][1]}
                        step={0.01}
                        value={smParams[key]}
                        onChange={(e) => updateSmParams({ [key]: Number(e.target.value) })}
                      />
                      <span className="mono">{smParams[key].toFixed(2)}</span>
                    </label>
                  ))}
                  <div className="sm-group-label">Options</div>
                  <div className="sm-options">
                    {(
                      [
                        ["swapYZ", "Swap Y/Z axes"],
                        ["invertX", "Invert X axis"],
                        ["invertY", "Invert Y axis"],
                        ["invertZ", "Invert Z axis"],
                        ["invertYaw", "Invert Yaw axis"],
                        ["invertPitch", "Invert Pitch axis"],
                        ["invertRoll", "Invert Roll axis"],
                      ] as const
                    ).map(([key, label]) => (
                      <label key={key}>
                        <input type="checkbox" checked={smParams[key]} onChange={(e) => updateSmParams({ [key]: e.target.checked })} />
                        {label}
                      </label>
                    ))}
                  </div>
                  {(smModes.rotation || smModes.panzoom || smModes.dominant) && (
                    <div className="sm-note">
                      {[smModes.rotation && "Rotation locked", smModes.panzoom && "Pan/zoom locked", smModes.dominant && "Dominant axis"]
                        .filter(Boolean)
                        .join(" · ")}
                    </div>
                  )}
                </>
              )}

              {smStatus.source !== "driver" && (
                <div style={{ display: "flex", gap: 6 }}>
                  <button className="btn btn-sm" style={{ flex: 1 }} onClick={connectDriver} disabled={driverState === "connecting"}>
                    {driverState === "connecting" ? "Connecting…" : "Use 3DxWare driver"}
                  </button>
                  {smStatus.webHidSupported &&
                    (smStatus.source === "webhid" ? (
                      <button className="btn btn-sm" style={{ flex: 1 }} onClick={() => void smInputRef.current?.unpair()}>
                        Forget device
                      </button>
                    ) : (
                      <button className="btn btn-sm" style={{ flex: 1 }} onClick={pairSpaceMouse}>
                        Pair over USB
                      </button>
                    ))}
                </div>
              )}
            </div>
          )}
        </div>
      </div>

      {/* Full OrcaSlicer Desktop Right-Click Context Menu (Object & Build Plate) */}
      {ctxMenu && (
        <div ref={ctxMenuRef} className="ctx-menu" role="menu" style={{ top: ctxTop, left: ctxLeft }}>
          {ctxObject ? (
            <>
              <div className="ctx-menu-header">
                <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                  {ctxObject.name}
                </span>
              </div>

              {cfg.tools.has("clone") && (
                <button className="menu-item" onMouseEnter={() => setSubmenu(null)} onClick={() => { ws.cloneSelected(1); closeCtx(); }}>
                  <span>Clone</span><span className="kbd">Ctrl+K</span>
                </button>
              )}
              {cfg.tools.has("clone") && (
                <button className="menu-item" onMouseEnter={() => setSubmenu(null)} onClick={() => { ws.cloneSelected(3); closeCtx(); }}>
                  <span>Clone ×4 Grid</span>
                </button>
              )}
              <button className="menu-item" onMouseEnter={() => setSubmenu(null)} onClick={() => { ws.centerSelected(); closeCtx(); }}>
                <span>Center on Bed</span>
              </button>
              <button className="menu-item" onMouseEnter={() => setSubmenu(null)} onClick={() => { ws.dropSelectedToBed(); closeCtx(); }}>
                <span>Drop to Bed (Z=0)</span>
              </button>
              {cfg.tools.has("lay_on_face") && (
                <button className="menu-item" onMouseEnter={() => setSubmenu(null)} onClick={() => { ws.setTool("lay_on_face"); closeCtx(); }}>
                  <span>Lay on Face</span><span className="kbd">F</span>
                </button>
              )}
              {cfg.tools.has("orient") && (
                <button className="menu-item" onMouseEnter={() => setSubmenu(null)} onClick={() => { ws.autoOrientSelectedNative(); closeCtx(); }}>
                  <span>Auto-Orient</span><span className="kbd">O</span>
                </button>
              )}

              <div className="menu-sep" />

              {cfg.tools.has("mirror") && (
                <button
                  className="menu-item"
                  onMouseEnter={(e) => openSubmenu("mirror", e.currentTarget)}
                  onClick={(e) => openSubmenu("mirror", e.currentTarget)}
                >
                  <span>Mirror</span><ChevronRight size={13} />
                </button>
              )}
              {(cfg.tools.has("split") || cfg.tools.has("cut")) && (
                <button
                  className="menu-item"
                  onMouseEnter={(e) => openSubmenu("split", e.currentTarget)}
                  onClick={(e) => openSubmenu("split", e.currentTarget)}
                >
                  <span>Split / Cut</span><ChevronRight size={13} />
                </button>
              )}
              <button
                className="menu-item"
                onMouseEnter={(e) => openSubmenu("modifier", e.currentTarget)}
                onClick={(e) => openSubmenu("modifier", e.currentTarget)}
              >
                <span>Add Modifier / Part</span><ChevronRight size={13} />
              </button>
              <button
                className="menu-item"
                onMouseEnter={(e) => openSubmenu("filament", e.currentTarget)}
                onClick={(e) => openSubmenu("filament", e.currentTarget)}
              >
                <span>Change Filament</span><ChevronRight size={13} />
              </button>

              <div className="menu-sep" />

              {cfg.tools.has("variable_layer") && (
                <button className="menu-item" onMouseEnter={() => setSubmenu(null)} onClick={() => { ws.setTool("variable_layer"); closeCtx(); }}>
                  <span>Variable Layer Height</span><span className="kbd">V</span>
                </button>
              )}
              {cfg.tools.has("repair") && (
                <button className="menu-item" onMouseEnter={() => setSubmenu(null)} onClick={() => { ws.repairSelectedNative(); closeCtx(); }}>
                  <span>Fix Model (Repair)</span>
                </button>
              )}
              {cfg.exports.stl && (
                <button className="menu-item" onMouseEnter={() => setSubmenu(null)} onClick={() => { ws.exportSelectedObjectSTL(); closeCtx(); }}>
                  <span>Export as STL…</span>
                </button>
              )}
              <button
                className="menu-item"
                onMouseEnter={() => setSubmenu(null)}
                onClick={() => {
                  ws.updateObject(ctxObject.id, { visible: !ctxObject.visible });
                  closeCtx();
                }}
              >
                <span>{ctxObject.visible ? "Hide Object" : "Show Object"}</span>
              </button>

              <div className="menu-sep" />

              <button className="menu-item danger" onMouseEnter={() => setSubmenu(null)} onClick={() => { ws.deleteSelected(); closeCtx(); }}>
                <span>Delete</span><span className="kbd">Del</span>
              </button>

              {/* Cascading Submenus */}
              {submenu?.id === "mirror" && (
                <div className="ctx-submenu-panel" style={{ top: submenu.top, left: submenu.left }}>
                  {(["x", "y", "z"] as const).map((ax) => (
                    <button key={ax} className="menu-item" onClick={() => { ws.mirrorSelected(ax); closeCtx(); }}>
                      <span>Along {ax.toUpperCase()} Axis</span>
                    </button>
                  ))}
                </div>
              )}

              {submenu?.id === "split" && (
                <div className="ctx-submenu-panel" style={{ top: submenu.top, left: submenu.left }}>
                  {cfg.tools.has("split") && (
                    <button className="menu-item" onClick={() => { ws.splitSelectedToObjects(); closeCtx(); }}>
                      <span>Split to Objects</span>
                    </button>
                  )}
                  {cfg.tools.has("cut") && (
                    <button className="menu-item" onClick={() => { ws.setTool("cut"); closeCtx(); }}>
                      <span>Cut at Plane</span><span className="kbd">C</span>
                    </button>
                  )}
                </div>
              )}

              {submenu?.id === "modifier" && (
                <div className="ctx-submenu-panel" style={{ top: submenu.top, left: submenu.left }}>
                  <button className="menu-item" onClick={() => { ws.addSubPartToSelected("modifier_part", "cube"); closeCtx(); }}>
                    <span>Modifier · Cube</span>
                  </button>
                  <button className="menu-item" onClick={() => { ws.addSubPartToSelected("modifier_part", "cylinder"); closeCtx(); }}>
                    <span>Modifier · Cylinder</span>
                  </button>
                  <div className="menu-sep" />
                  <button className="menu-item" onClick={() => { ws.addSubPartToSelected("negative_part", "cube"); closeCtx(); }}>
                    <span>Negative Part · Cube</span>
                  </button>
                  <button className="menu-item" onClick={() => { ws.addSubPartToSelected("negative_part", "cylinder"); closeCtx(); }}>
                    <span>Negative Part · Cylinder</span>
                  </button>
                  <div className="menu-sep" />
                  <button className="menu-item" onClick={() => { ws.addSubPartToSelected("support_enforcer", "cube"); closeCtx(); }}>
                    <span>Support Enforcer</span>
                  </button>
                  <button className="menu-item" onClick={() => { ws.addSubPartToSelected("support_blocker", "cube"); closeCtx(); }}>
                    <span>Support Blocker</span>
                  </button>
                  {cfg.tools.has("paint_support") && (
                    <button className="menu-item" onClick={() => { ws.setTool("paint_support"); closeCtx(); }}>
                      <span>Paint Supports</span><span className="kbd">L</span>
                    </button>
                  )}
                </div>
              )}

              {submenu?.id === "filament" && (
                <div className="ctx-submenu-panel" style={{ top: submenu.top, left: submenu.left }}>
                  {ws.filaments.map((slot, idx) => (
                    <button
                      key={slot.id}
                      className="menu-item"
                      onClick={() => {
                        ws.updateObject(ctxObject.id, { filamentIndex: idx });
                        closeCtx();
                      }}
                    >
                      <span style={{ display: "inline-flex", alignItems: "center", gap: 7, minWidth: 0 }}>
                        <span className="swatch-btn" style={{ width: 10, height: 10, background: slot.color, flexShrink: 0 }} />
                        <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                          #{idx + 1} {slot.profile.name}
                        </span>
                      </span>
                      {ctxObject.filamentIndex === idx && <span style={{ color: "var(--accent-text)" }}>✓</span>}
                    </button>
                  ))}
                  {ws.filaments.length < 8 && (
                    <>
                      <div className="menu-sep" />
                      <button className="menu-item" onClick={() => { ws.addFilamentSlot(); closeCtx(); }}>
                        <span>+ Add Filament Slot</span>
                      </button>
                    </>
                  )}
                </div>
              )}
            </>
          ) : (
            <>
              <div className="ctx-menu-header">
                <span>{ws.activePlate.name}</span>
                <span className="mono">{Math.round(ws.buildVolume[0])}×{Math.round(ws.buildVolume[1])}</span>
              </div>

              {ws.tab === "prepare" && (
                <>
                  {cfg.primitives && (
                    <button
                      className="menu-item"
                      onMouseEnter={(e) => openSubmenu("add_primitive", e.currentTarget)}
                      onClick={(e) => openSubmenu("add_primitive", e.currentTarget)}
                    >
                      <span>Add Primitive</span><ChevronRight size={13} />
                    </button>
                  )}
                  {cfg.import && (
                    <button className="menu-item" onMouseEnter={() => setSubmenu(null)} onClick={() => { closeCtx(); ws.openImportDialog(); }}>
                      <span>Import STL / OBJ / 3MF…</span><span className="kbd">Ctrl+I</span>
                    </button>
                  )}

                  <div className="menu-sep" />

                  {cfg.tools.has("arrange") && (
                    <button
                      className="menu-item"
                      disabled={ws.activePlate.objects.length === 0}
                      onMouseEnter={() => setSubmenu(null)}
                      onClick={() => { ws.arrangeActivePlate(); closeCtx(); }}
                    >
                      <span>Arrange All Objects</span><span className="kbd">A</span>
                    </button>
                  )}
                  {cfg.multiPlate && (
                    <button className="menu-item" onMouseEnter={() => setSubmenu(null)} onClick={() => { ws.addPlate(); closeCtx(); }}>
                      <span>Add New Plate</span>
                    </button>
                  )}
                  {cfg.multiPlate && (
                    <button className="menu-item" onMouseEnter={() => setSubmenu(null)} onClick={() => { ws.duplicateActivePlate(); closeCtx(); }}>
                      <span>Duplicate Plate</span>
                    </button>
                  )}

                  <div className="menu-sep" />
                </>
              )}

              <button
                className="menu-item"
                onMouseEnter={(e) => openSubmenu("camera", e.currentTarget)}
                onClick={(e) => openSubmenu("camera", e.currentTarget)}
              >
                <span>Camera View</span><ChevronRight size={13} />
              </button>
              {(cfg.tabs.includes("prepare") && cfg.tabs.includes("preview")) && (
                <button
                  className="menu-item"
                  onMouseEnter={() => setSubmenu(null)}
                  onClick={() => { ws.setTab(ws.tab === "preview" ? "prepare" : "preview"); closeCtx(); }}
                >
                  <span>Switch to {ws.tab === "preview" ? "Prepare" : "Preview"}</span><span className="kbd">Tab</span>
                </button>
              )}
              {ws.tab === "prepare" && (
                <button className="menu-item" onMouseEnter={() => setSubmenu(null)} onClick={() => { ws.setWireframe((v) => !v); closeCtx(); }}>
                  <span>{ws.wireframe ? "Solid Shading" : "Wireframe Shading"}</span><span className="kbd">W</span>
                </button>
              )}

              {ws.tab === "prepare" && ws.activePlate.objects.length > 0 && (
                <>
                  <div className="menu-sep" />
                  <button className="menu-item danger" onMouseEnter={() => setSubmenu(null)} onClick={() => { ws.deleteAllObjectsOnPlate(); closeCtx(); }}>
                    <span>Delete All on Plate</span><span className="kbd">Shift+Del</span>
                  </button>
                </>
              )}

              {submenu?.id === "add_primitive" && (
                <div className="ctx-submenu-panel" style={{ top: submenu.top, left: submenu.left }}>
                  {CTX_PRIMITIVES.map((p) => (
                    <button key={p.kind} className="menu-item" onClick={() => { ws.addPrimitive(p.kind); closeCtx(); }}>
                      <span>{p.label}</span>
                    </button>
                  ))}
                </div>
              )}

              {submenu?.id === "camera" && (
                <div className="ctx-submenu-panel" style={{ top: submenu.top, left: submenu.left }}>
                  {(
                    [
                      ["iso", "Isometric", "0"],
                      ["top", "Top", "1"],
                      ["bottom", "Bottom", "2"],
                      ["front", "Front", "3"],
                      ["back", "Back", "4"],
                      ["left", "Left", "5"],
                      ["right", "Right", "6"],
                      ["fit", "Fit View", "Shift+F"],
                    ] as const
                  ).map(([id, label, keyHint]) => (
                    <button key={id} className="menu-item" onClick={() => { setCameraPreset(id); closeCtx(); }}>
                      <span>{label}</span><span className="kbd">{keyHint}</span>
                    </button>
                  ))}
                </div>
              )}
            </>
          )}
        </div>
      )}
    </div>
  );
}
