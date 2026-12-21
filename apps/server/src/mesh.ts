// STL parsing, validation and transforms, and 3MF assembly from staged meshes.

import { readFileSync, writeFileSync } from "node:fs";
import {
  PyFloat,
  ValueError,
  floatRepr,
  formatFixed,
  isDict,
  lstrip,
  pyFloat,
  pyInt,
  pyIter,
  pyRound,
  pyStr,
  split,
  splitlines,
  strip,
  truthy,
  unpack3,
} from "./py.ts";
import { BadZipFile, readZip, writeZip } from "./zip.ts";

type Json = any; // eslint-disable-line @typescript-eslint/no-explicit-any
type Tri = [number, number, number, number, number, number, number, number, number];
type Matrix = [number, number, number, number, number, number, number, number, number, number, number, number];

/** 3x4 affine matrix matching Three.js Euler('XYZ') + Scale + Position. */
export function eulerXyzScaleMatrix(pos: Json, rotDeg: Json, scale: Json): Matrix {
  const radians = (a: Json) => pyFloat(a) * (Math.PI / 180.0);
  const [rx, ry, rz] = unpack3(pyIter(rotDeg).map(radians));
  const cx = Math.cos(rx as number);
  const sx = Math.sin(rx as number);
  const cy = Math.cos(ry as number);
  const sy = Math.sin(ry as number);
  const cz = Math.cos(rz as number);
  const sz = Math.sin(rz as number);
  const [scx, scy, scz] = unpack3(pyIter(scale).map(pyFloat)) as [number, number, number];
  const [tx, ty, tz] = unpack3(pyIter(pos).map(pyFloat)) as [number, number, number];

  // R = Rx * Ry * Rz (Three.js makeRotationFromEuler order 'XYZ')
  const r00 = cy * cz;
  const r01 = -cy * sz;
  const r02 = sy;
  const r10 = cx * sz + sx * sy * cz;
  const r11 = cx * cz - sx * sy * sz;
  const r12 = -sx * cy;
  const r20 = sx * sz - cx * sy * cz;
  const r21 = sx * cz + cx * sy * sz;
  const r22 = cx * cy;

  return [
    r00 * scx, r01 * scy, r02 * scz, tx,
    r10 * scx, r11 * scy, r12 * scz, ty,
    r20 * scx, r21 * scy, r22 * scz, tz,
  ];
}

function binaryCount(blob: Uint8Array): number | null {
  if (blob.length < 84) return null;
  const count = new DataView(blob.buffer, blob.byteOffset, blob.byteLength).getUint32(80, true);
  return count > 0 && blob.length === 84 + 50 * count ? count : null;
}

export function readStlTriangles(path: string): Tri[] {
  const blob = new Uint8Array(readFileSync(path));
  const count = binaryCount(blob);
  if (count !== null) {
    const view = new DataView(blob.buffer, blob.byteOffset, blob.byteLength);
    const tris: Tri[] = [];
    let offset = 84;
    for (let t = 0; t < count; t++) {
      const v = (i: number) => view.getFloat32(offset + 12 + 4 * i, true);
      tris.push([v(0), v(1), v(2), v(3), v(4), v(5), v(6), v(7), v(8)]);
      offset += 50;
    }
    return tris;
  }
  // ASCII STL fallback
  const tris: Tri[] = [];
  let verts: number[][] = [];
  const text = new TextDecoder("utf-8", { ignoreBOM: true }).decode(blob).replaceAll("\ufffd", "");
  for (const line of splitlines(text)) {
    const parts = split(strip(line));
    if (parts.length >= 4 && parts[0].toLowerCase() === "vertex") {
      verts.push([pyFloat(parts[1]), pyFloat(parts[2]), pyFloat(parts[3])]);
      if (verts.length === 3) {
        tris.push([...verts[0], ...verts[1], ...verts[2]] as Tri);
        verts = [];
      }
    }
  }
  return tris;
}

function specOr(spec: Json, key: string, fallback: number[]): Json {
  const value = isDict(spec) && Object.hasOwn(spec, key) ? spec[key] : null;
  return truthy(value) ? value : fallback;
}

export function writeTransformedStl(meshPath: string, objSpec: Json, outPath: string) {
  const tris = readStlTriangles(meshPath);
  const m = eulerXyzScaleMatrix(
    specOr(objSpec, "position", [0, 0, 0]),
    specOr(objSpec, "rotation", [0, 0, 0]),
    specOr(objSpec, "scale", [1, 1, 1]),
  );
  const [m00, m01, m02, tx, m10, m11, m12, ty, m20, m21, m22, tz] = m;

  const out = new Uint8Array(84 + tris.length * 50);
  out.set(new TextEncoder().encode("OrcaCloud staged STL"), 0);
  const view = new DataView(out.buffer);
  view.setUint32(80, tris.length, true);
  let off = 84;
  for (const [x1, y1, z1, x2, y2, z2, x3, y3, z3] of tris) {
    const ax = m00 * x1 + m01 * y1 + m02 * z1 + tx;
    const ay = m10 * x1 + m11 * y1 + m12 * z1 + ty;
    const az = m20 * x1 + m21 * y1 + m22 * z1 + tz;
    const bx = m00 * x2 + m01 * y2 + m02 * z2 + tx;
    const by = m10 * x2 + m11 * y2 + m12 * z2 + ty;
    const bz = m20 * x2 + m21 * y2 + m22 * z2 + tz;
    const cx = m00 * x3 + m01 * y3 + m02 * z3 + tx;
    const cy = m10 * x3 + m11 * y3 + m12 * z3 + ty;
    const cz = m20 * x3 + m21 * y3 + m22 * z3 + tz;
    const ux = bx - ax;
    const uy = by - ay;
    const uz = bz - az;
    const vx = cx - ax;
    const vy = cy - ay;
    const vz = cz - az;
    const nx = uy * vz - uz * vy;
    const ny = uz * vx - ux * vz;
    const nz = ux * vy - uy * vx;
    const len = Math.sqrt(nx * nx + ny * ny + nz * nz);
    const nl = len === 0 ? 1.0 : len;
    const values = [nx / nl, ny / nl, nz / nl, ax, ay, az, bx, by, bz, cx, cy, cz];
    values.forEach((value, i) => view.setFloat32(off + 4 * i, packFloat32(value), true));
    view.setUint16(off + 48, 0, true);
    off += 50;
  }
  writeFileSync(outPath, out);
}

/** struct.pack("<f") refuses finite values beyond float32 range. */
function packFloat32(value: number): number {
  if (Number.isFinite(value) && !Number.isFinite(Math.fround(value))) {
    throw new OverflowErrorLike("float too large to pack with f format");
  }
  return value;
}

class OverflowErrorLike extends Error {}

export function xmlEsc(val: string): string {
  return val
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

/** Assemble a native OrcaSlicer .3mf directly from server-staged STL files. */
export function assemble3mfFromStagedMeshes(
  objectsSpec: Json[],
  meshesDir: string,
  restrictedKeys: Set<string>,
  outPath: string,
) {
  const objXmlParts: string[] = [];
  const buildItems: string[] = [];
  const cfgObjects: string[] = [];

  objectsSpec.forEach((spec, i) => {
    const idx = i + 1;
    const meshId = spec.mesh_id;
    const tris = readStlTriangles(`${meshesDir}/${meshId}.stl`);
    const [m00, m01, m02, tx, m10, m11, m12, ty, m20, m21, m22, tz] = eulerXyzScaleMatrix(
      specOr(spec, "position", [0, 0, 0]),
      specOr(spec, "rotation", [0, 0, 0]),
      specOr(spec, "scale", [1, 1, 1]),
    );

    const vertMap = new Map<string, number>();
    const vertsOut: string[] = [];
    const trisOut: string[] = [];
    const addV = (x: number, y: number, z: number): number => {
      const ax = pyRound(m00 * x + m01 * y + m02 * z + tx, 4);
      const ay = pyRound(m10 * x + m11 * y + m12 * z + ty, 4);
      const az = pyRound(m20 * x + m21 * y + m22 * z + tz, 4);
      // Python tuples of floats compare 0.0 == -0.0; String() maps both to "0".
      const key = `${ax},${ay},${az}`;
      let vid = vertMap.get(key);
      if (vid === undefined || Number.isNaN(ax) || Number.isNaN(ay) || Number.isNaN(az)) {
        vid = vertsOut.length;
        vertMap.set(key, vid);
        vertsOut.push(`<vertex x="${floatRepr(ax)}" y="${floatRepr(ay)}" z="${floatRepr(az)}"/>`);
      }
      return vid;
    };
    for (const [x1, y1, z1, x2, y2, z2, x3, y3, z3] of tris) {
      const v1 = addV(x1, y1, z1);
      const v2 = addV(x2, y2, z2);
      const v3 = addV(x3, y3, z3);
      trisOut.push(`<triangle v1="${v1}" v2="${v2}" v3="${v3}"/>`);
    }

    const rawName = Object.hasOwn(spec, "name") ? spec.name : null;
    const name = xmlEsc(pyStr(truthy(rawName) ? rawName : `object_${idx}`));
    objXmlParts.push(
      `<object id="${idx}" name="${name}" type="model"><mesh>` +
        `<vertices>${vertsOut.join("")}</vertices>` +
        `<triangles>${trisOut.join("")}</triangles>` +
        `</mesh></object>`,
    );
    buildItems.push(`<item objectid="${idx}" printable="1"/>`);

    const rawIndex = Object.hasOwn(spec, "filament_index") ? spec.filament_index : null;
    const extruder = BigInt(pyInt(truthy(rawIndex) ? rawIndex : 0)) + 1n;
    const metaLines = [`<metadata key="name" value="${name}"/>`, `<metadata key="extruder" value="${extruder}"/>`];
    const rawOverrides = Object.hasOwn(spec, "overrides") ? spec.overrides : null;
    const overrides = truthy(rawOverrides) ? rawOverrides : {};
    if (isDict(overrides)) {
      for (const [ok, ov] of Object.entries(overrides)) {
        if (restrictedKeys.has(ok)) continue;
        const ovStr = Array.isArray(ov) && ov.length ? ov[0] : typeof ov === "string" ? ov : null;
        if (ovStr !== null && ovStr !== undefined) {
          if (typeof ovStr !== "string") throw new Error(`'${typeof ovStr}' object has no attribute 'replace'`);
          metaLines.push(`<metadata key="${xmlEsc(ok)}" value="${xmlEsc(ovStr)}"/>`);
        }
      }
    }
    cfgObjects.push(`<object id="${idx}">${metaLines.join("")}</object>`);
  });

  const contentTypes =
    '<?xml version="1.0" encoding="UTF-8"?>' +
    '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
    '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
    '<Default Extension="model" ContentType="application/vnd.ms-package.3dmanufacturing-3dmodel+xml"/>' +
    '<Default Extension="config" ContentType="text/xml"/>' +
    "</Types>";
  const rels =
    '<?xml version="1.0" encoding="UTF-8"?>' +
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    '<Relationship Target="/3D/3dmodel.model" Id="rel-1" Type="http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel"/>' +
    "</Relationships>";
  const modelXml =
    '<?xml version="1.0" encoding="UTF-8"?>' +
    '<model unit="millimeter" xml:lang="en-US" xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02">' +
    `<resources>${objXmlParts.join("")}</resources>` +
    `<build>${buildItems.join("")}</build>` +
    "</model>";
  const settingsXml = '<?xml version="1.0" encoding="UTF-8"?>' + `<config>${cfgObjects.join("")}</config>`;

  const enc = new TextEncoder();
  writeFileSync(
    outPath,
    writeZip([
      { name: "[Content_Types].xml", data: enc.encode(contentTypes) },
      { name: "_rels/.rels", data: enc.encode(rels) },
      { name: "3D/3dmodel.model", data: enc.encode(modelXml) },
      { name: "Metadata/model_settings.config", data: enc.encode(settingsXml) },
    ]),
  );
}

/** Validate binary or ASCII STL coordinates and bounds before native slicing. */
export function validateStl(path: string, buildVolume: Json[], preserveXy = false): PyFloat[] {
  const blob = new Uint8Array(readFileSync(path));
  const points: number[] = [];
  const count = binaryCount(blob);

  if (count !== null) {
    const view = new DataView(blob.buffer, blob.byteOffset, blob.byteLength);
    for (let offset = 84; offset < blob.length; offset += 50) {
      for (let i = 3; i < 12; i++) points.push(view.getFloat32(offset + 4 * i, true));
    }
  } else {
    if (blob.some((b) => b > 0x7f)) throw new ValueError("Upload must be a binary or ASCII STL");
    let text = "";
    for (let i = 0; i < blob.length; i += 8192) text += String.fromCharCode(...blob.subarray(i, i + 8192));
    if (!lstrip(text).startsWith("solid") || !text.includes("endsolid")) {
      throw new ValueError("Upload must be a binary or ASCII STL");
    }
    for (const line of splitlines(text)) {
      const fields = split(line);
      if (fields.length && fields[0] === "vertex") {
        if (fields.length !== 4) throw new ValueError("Malformed STL vertex");
        for (const value of fields.slice(1)) points.push(pyFloat(value));
      }
    }
    if (points.length < 9 || points.length % 9) throw new ValueError("STL must contain complete triangles");
  }

  if (!points.every((value) => Number.isFinite(value) && Math.abs(value) <= 10000)) {
    throw new ValueError("STL coordinates must be finite and within 10000 mm of origin");
  }

  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  let minZ = Infinity;
  let maxZ = -Infinity;
  for (let i = 0; i + 2 < points.length; i += 3) {
    const x = points[i];
    const y = points[i + 1];
    const z = points[i + 2];
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
    if (z < minZ) minZ = z;
    if (z > maxZ) maxZ = z;
  }
  const dimensions = [maxX - minX, maxY - minY, maxZ - minZ];

  const [maxXVol, maxYVol, maxZVol] = buildVolume.map((v) => pyFloat(v));
  if (dimensions.some((size) => size <= 0)) throw new ValueError("Model must have positive dimensions along all axes");
  if (dimensions[0] > maxXVol + 0.5 || dimensions[1] > maxYVol + 0.5 || dimensions[2] > maxZVol + 0.5) {
    throw new ValueError(
      `Model (${formatFixed(dimensions[0], 1)}x${formatFixed(dimensions[1], 1)}x${formatFixed(dimensions[2], 1)} mm) ` +
        `exceeds build volume (${formatFixed(maxXVol, 0)}x${formatFixed(maxYVol, 0)}x${formatFixed(maxZVol, 0)} mm)`,
    );
  }
  if (preserveXy) {
    const margin = 1.0;
    if (minX < -margin || maxX > maxXVol + margin || minY < -margin || maxY > maxYVol + margin) {
      throw new ValueError(
        `Positioned model XY [${formatFixed(minX, 1)}..${formatFixed(maxX, 1)}, ${formatFixed(minY, 1)}..${formatFixed(maxY, 1)}] mm ` +
          `lies outside printable bed [0..${formatFixed(maxXVol, 0)}, 0..${formatFixed(maxYVol, 0)}] mm`,
      );
    }
  }
  return dimensions.map((size) => new PyFloat(pyRound(size, 4)));
}

/** Validate that an uploaded 3MF is a well-formed zip archive with 3D model XML. */
export function validate3mf(path: string): null {
  let entries;
  try {
    ({ entries } = readZip(new Uint8Array(readFileSync(path))));
  } catch (exc) {
    if (exc instanceof BadZipFile) throw new ValueError("Upload is not a valid 3MF zip archive");
    throw exc;
  }
  if (entries.length > 512) throw new ValueError("3MF archive contains too many entries");
  const totalUncompressed = entries.reduce((n, e) => n + e.fileSize, 0);
  if (totalUncompressed > 256 * 1024 * 1024) throw new ValueError("3MF uncompressed size exceeds 256 MiB safety limit");
  if (!entries.some((e) => e.name.toLowerCase().endsWith(".model"))) {
    throw new ValueError("3MF archive contains no .model geometry");
  }
  return null;
}
