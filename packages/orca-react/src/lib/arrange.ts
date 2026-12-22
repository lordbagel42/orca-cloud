import * as THREE from "three";
import type { SceneObject } from "../types";
import { getObjectMatrix, getObjectWorldBounds, transformPositions } from "./geometry";

export interface ArrangeResult {
  objects: SceneObject[];
  /** False when the plate was already arranged; `objects` is then the input. */
  changed: boolean;
  /** How many objects were turned to fit closer together. */
  turned: number;
  /** How many objects did not fit. They stand beside the plate. */
  unplaced: number;
}

interface Rect {
  x: number;
  y: number;
  w: number;
  d: number;
}

/** One way to stand an object on the bed: turned `angle` about Z, its footprint's center `cx, cy` from its origin. */
interface Stance {
  angle: number;
  w: number;
  d: number;
  cx: number;
  cy: number;
}

interface Item {
  obj: SceneObject;
  stances: Stance[];
}

interface Placement {
  item: Item;
  stance: Stance;
  rect: Rect;
}

interface Packing {
  placed: Placement[];
  unplaced: Item[];
  cost: number;
}

type Point = [number, number];

/** The convex outline of an object seen from above, around its own origin. */
function footprintHull(obj: SceneObject): Point[] {
  const pos = transformPositions(obj.geometry.positions, getObjectMatrix({ ...obj, position: [0, 0, 0] }));
  let minX = Infinity, maxX = -Infinity;
  for (let i = 0; i < pos.length; i += 3) {
    minX = Math.min(minX, pos[i]);
    maxX = Math.max(maxX, pos[i]);
  }
  // Only the lowest and highest point of each thin strip can matter, which keeps the sort small on a dense mesh.
  const strips = 1024;
  const low = new Array<Point | undefined>(strips + 1);
  const high = new Array<Point | undefined>(strips + 1);
  const perMm = strips / Math.max(1e-6, maxX - minX);
  for (let i = 0; i < pos.length; i += 3) {
    const x = pos[i], y = pos[i + 1];
    // The far edge has a strip of its own, so the width stays exact.
    const s = x === maxX ? strips : Math.min(strips - 1, Math.floor((x - minX) * perMm));
    if (!low[s] || y < low[s]![1]) low[s] = [x, y];
    if (!high[s] || y > high[s]![1]) high[s] = [x, y];
  }
  const points = [...low, ...high].filter((p): p is Point => Boolean(p)).sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const half = (pts: Point[]) => {
    const out: Point[] = [];
    for (const p of pts) {
      while (out.length > 1) {
        const [a, b] = [out[out.length - 2], out[out.length - 1]];
        if ((b[0] - a[0]) * (p[1] - a[1]) - (b[1] - a[1]) * (p[0] - a[0]) > 0) break;
        out.pop();
      }
      out.push(p);
    }
    return out.slice(0, -1);
  };
  return [...half(points), ...half([...points].reverse())];
}

function stanceAt(hull: Point[], angle: number): Stance {
  const c = Math.cos(angle), s = Math.sin(angle);
  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
  for (const [x, y] of hull) {
    const rx = c * x - s * y, ry = s * x + c * y;
    minX = Math.min(minX, rx);
    maxX = Math.max(maxX, rx);
    minY = Math.min(minY, ry);
    maxY = Math.max(maxY, ry);
  }
  return { angle, w: maxX - minX, d: maxY - minY, cx: (minX + maxX) / 2, cy: (minY + maxY) / 2 };
}

/** The object as it stands, or squared up when that takes less room, and each of those turned a quarter. */
function stancesOf(obj: SceneObject): Stance[] {
  const hull = footprintHull(obj);
  const asIs = stanceAt(hull, 0);
  // Parts attached to an object do not turn with it.
  if (obj.subParts.length > 0) return [asIs];
  let best = asIs;
  for (let i = 0; i < hull.length; i++) {
    const [a, b] = [hull[i], hull[(i + 1) % hull.length]];
    // The smallest box around a convex outline lies along one of its edges.
    const quarter = Math.PI / 2;
    const edge = -Math.atan2(b[1] - a[1], b[0] - a[0]);
    const squared = stanceAt(hull, edge - quarter * Math.round(edge / quarter));
    if (squared.w * squared.d < best.w * best.d) best = squared;
  }
  if (asIs.w * asIs.d <= best.w * best.d * 1.01) best = asIs;
  return Math.abs(best.w - best.d) < 0.5 ? [best] : [best, stanceAt(hull, best.angle + (best.angle > 0 ? -1 : 1) * (Math.PI / 2))];
}

const EPS = 0.05;

function near(a: Rect, b: Rect, gap: number): boolean {
  return a.x < b.x + b.w + gap - EPS && b.x < a.x + a.w + gap - EPS && a.y < b.y + b.d + gap - EPS && b.y < a.y + a.d + gap - EPS;
}

function around(rects: Rect[]): Rect {
  const x = Math.min(...rects.map((r) => r.x));
  const y = Math.min(...rects.map((r) => r.y));
  return { x, y, w: Math.max(...rects.map((r) => r.x + r.w)) - x, d: Math.max(...rects.map((r) => r.y + r.d)) - y };
}

/** How much of the bed a group takes: its longer side first, then its area. */
function costOf({ w, d }: Rect, bedW: number, bedD: number): number {
  return Math.max(w / bedW, d / bedD) * 1000 + (w * d) / (bedW * bedD);
}

/** Adds each item where it grows the group least, against a side of one that is already down. */
function pack(items: Item[], bedW: number, bedD: number, gap: number): Packing {
  const placed: Placement[] = [];
  const unplaced: Item[] = [];
  let group: Rect | null = null;
  for (const item of items) {
    let best: { stance: Stance; rect: Rect; group: Rect; cost: number } | null = null;
    for (const stance of item.stances) {
      const { w, d } = stance;
      const spots: Point[] = group ? [] : [[0, 0]];
      for (const { rect: r } of placed) {
        const right = r.x + r.w + gap, left = r.x - gap - w, above = r.y + r.d + gap, below = r.y - gap - d;
        for (const y of [r.y, r.y + r.d - d, r.y + (r.d - d) / 2]) spots.push([right, y], [left, y]);
        for (const x of [r.x, r.x + r.w - w, r.x + (r.w - w) / 2]) spots.push([x, above], [x, below]);
      }
      for (const [x, y] of spots) {
        const rect = { x, y, w, d };
        const grown: Rect = group ? around([group, rect]) : rect;
        if (grown.w > bedW + EPS || grown.d > bedD + EPS) continue;
        const cost = costOf(grown, bedW, bedD);
        if (best && cost >= best.cost - 1e-6) continue;
        if (placed.some((p) => near(p.rect, rect, gap))) continue;
        best = { stance, rect, group: grown, cost };
      }
    }
    if (best) {
      placed.push({ item, stance: best.stance, rect: best.rect });
      group = best.group;
    } else {
      unplaced.push(item);
    }
  }
  return { placed, unplaced, cost: group ? costOf(group, bedW, bedD) : 0 };
}

/** The shift that puts the group in the middle of the bed, or as close to it as the area to keep clear allows. */
function centering(rects: Rect[], bedW: number, bedD: number, blocked: Rect | null): Point {
  const group = around(rects);
  const middle: Point = [bedW / 2 - group.x - group.w / 2, bedD / 2 - group.y - group.d / 2];
  const clear = ([dx, dy]: Point) => !blocked || !rects.some((r) => near({ ...r, x: r.x + dx, y: r.y + dy }, blocked, 0));
  if (clear(middle)) return middle;
  const slackX = (bedW - group.w) / 2, slackY = (bedD - group.d) / 2;
  let best: { shift: Point; far: number } | null = null;
  const steps = 32;
  for (let i = -steps; i <= steps; i++) {
    for (let j = -steps; j <= steps; j++) {
      const dx = (slackX * i) / steps, dy = (slackY * j) / steps;
      const far = Math.hypot(dx, dy);
      if (best && far >= best.far) continue;
      const shift: Point = [middle[0] + dx, middle[1] + dy];
      if (clear(shift)) best = { shift, far };
    }
  }
  return best?.shift ?? middle;
}

function turnAboutZ(rotation: SceneObject["rotation"], angle: number): SceneObject["rotation"] {
  const rad = THREE.MathUtils.degToRad, deg = THREE.MathUtils.radToDeg;
  const q = new THREE.Quaternion().setFromEuler(new THREE.Euler(rad(rotation[0]), rad(rotation[1]), rad(rotation[2]), "XYZ"));
  q.premultiply(new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 0, 1), angle));
  const e = new THREE.Euler().setFromQuaternion(q, "XYZ");
  return [Number(deg(e.x).toFixed(3)), Number(deg(e.y).toFixed(3)), Number(deg(e.z).toFixed(3))];
}

/**
 * Lays objects out on the bed as one compact group in its middle, `gap` mm apart, turning them about Z where that
 * takes less room. Boxes, not outlines, are kept apart.
 */
export function arrangeObjectsOnBed(
  objects: SceneObject[],
  buildVolume: [number, number, number],
  { gap = 6, excludeArea = [] }: { gap?: number; excludeArea?: [number, number][] } = {}
): ArrangeResult {
  const [bedW, bedD] = buildVolume;
  const same: ArrangeResult = { objects, changed: false, turned: 0, unplaced: 0 };
  if (objects.length === 0) return same;

  const corners = excludeArea.length > 2 ? around(excludeArea.map(([x, y]) => ({ x, y, w: 0, d: 0 }))) : null;
  const blocked = corners && corners.w > 0 && corners.d > 0 ? corners : null;

  const items: Item[] = objects.map((obj) => ({ obj, stances: stancesOf(obj) }));
  const area = ({ stances: [s] }: Item) => s.w * s.d;
  const long = ({ stances: [s] }: Item) => Math.max(s.w, s.d);
  const short = ({ stances: [s] }: Item) => Math.min(s.w, s.d);
  // No one order packs every mix of shapes best, so the best of three is kept.
  const best = [area, long, short]
    .map((size) => pack([...items].sort((a, b) => size(b) - size(a)), bedW, bedD, gap))
    .reduce((a, b) => (b.unplaced.length - a.unplaced.length || b.cost - a.cost) < 0 ? b : a);

  // Leave a plate alone that is already laid out at least as well.
  const now = objects.map((obj) => getObjectWorldBounds(obj));
  const nowRects = now.map((b) => ({ x: b.min[0], y: b.min[1], w: b.size[0], d: b.size[1] }));
  const nowGroup = around(nowRects);
  const [offX, offY] = centering(nowRects, bedW, bedD, blocked);
  if (
    now.every((b) => Math.abs(b.min[2]) < 0.05) &&
    nowGroup.w <= bedW && nowGroup.d <= bedD &&
    Math.hypot(offX, offY) < 0.5 &&
    !nowRects.some((r, i) => (blocked && near(r, blocked, 0)) || nowRects.some((o, j) => j > i && near(r, o, gap))) &&
    costOf(nowGroup, bedW, bedD) <= best.cost + 1
  ) {
    return same;
  }

  const spots = new Map<string, { stance: Stance; x: number; y: number }>();
  let unplaced = best.unplaced.length;
  if (best.placed.length > 0) {
    const [dx, dy] = centering(best.placed.map((p) => p.rect), bedW, bedD, blocked);
    for (const { item, stance, rect } of best.placed) {
      const at = { ...rect, x: rect.x + dx, y: rect.y + dy };
      if (blocked && near(at, blocked, 0)) unplaced++;
      spots.set(item.obj.id, { stance, x: at.x + at.w / 2, y: at.y + at.d / 2 });
    }
  }
  let besideY = 0;
  for (const { obj, stances: [stance] } of best.unplaced) {
    if (spots.size === 0) {
      spots.set(obj.id, { stance, x: bedW / 2, y: bedD / 2 });
      continue;
    }
    spots.set(obj.id, { stance, x: bedW + 2 * gap + stance.w / 2, y: besideY + stance.d / 2 });
    besideY += stance.d + gap;
  }

  let turned = 0;
  const arranged = objects.map((obj, i) => {
    const { stance, x, y } = spots.get(obj.id)!;
    const turns = Math.abs(stance.angle) > 0.001;
    if (turns) turned++;
    const position: SceneObject["position"] = [
      Number((x - stance.cx).toFixed(2)),
      Number((y - stance.cy).toFixed(2)),
      Number((obj.position[2] - now[i].min[2]).toFixed(3)),
    ];
    return { ...obj, position, rotation: turns ? turnAboutZ(obj.rotation, stance.angle) : obj.rotation };
  });
  return { objects: arranged, changed: true, turned, unplaced };
}
