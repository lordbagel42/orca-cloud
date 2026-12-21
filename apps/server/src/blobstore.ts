// Private Vercel Blob store through the official @vercel/blob SDK (was backend/blobstore.py).

import { del, get, list, put as sdkPut } from "@vercel/blob";
import { generateClientTokenFromReadWriteToken } from "@vercel/blob/client";
import { renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { randomUUID } from "node:crypto";

export const API = "https://vercel.com/api/blob";
const TOKEN = (process.env.BLOB_READ_WRITE_TOKEN ?? "").trim();
const parts = TOKEN.split("_");
const STORE = parts.length >= 4 ? parts[3] : "";
export const ENABLED = Boolean(TOKEN && STORE);

// blobstore.py made three attempts per API call; the SDK's default is eleven.
process.env.VERCEL_BLOB_RETRIES ??= "2";

/** Any failure talking to the Blob store; the HTTP layer answers 503 for these. */
export class BlobStoreError extends Error {}

async function wrap<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (exc) {
    if (exc instanceof BlobStoreError) throw exc;
    throw new BlobStoreError(exc instanceof Error ? exc.message : String(exc));
  }
}

/** Retry like blobstore.py: three attempts, backing off 0.5 s then 1 s, not for 4xx other than 429. */
async function retrying<T>(fn: () => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await fn();
    } catch (exc) {
      const status = /Failed to fetch blob: (\d{3})/.exec(exc instanceof Error ? exc.message : "");
      const code = status ? Number(status[1]) : null;
      if (attempt === 2 || (code !== null && code < 500 && code !== 429)) throw exc;
      await Bun.sleep(500 * 2 ** attempt);
    }
  }
}

/**
 * A URL and headers that let any client, browsers included, PUT one file to pathname.
 * The token rejects other pathnames, bodies over maxBytes, overwrites, and use after validUntil.
 */
export async function clientUpload(pathname: string, maxBytes: number, validUntil: number) {
  const token = await wrap(() =>
    generateClientTokenFromReadWriteToken({
      pathname,
      maximumSizeInBytes: maxBytes,
      validUntil: Math.trunc(validUntil * 1000),
      addRandomSuffix: false,
      allowOverwrite: false,
      token: TOKEN,
    }),
  );
  return {
    upload_url: `${API}/?${new URLSearchParams({ pathname })}`,
    method: "PUT",
    headers: { authorization: `Bearer ${token}`, "x-api-version": "13", "x-vercel-blob-access": "private" },
  };
}

function url(pathname: string): string {
  // urllib.parse.quote(pathname): everything but letters, digits, "_.-~" and "/" is escaped.
  const quoted = encodeURIComponent(pathname)
    .replaceAll("%2F", "/")
    .replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  return `https://${STORE}.private.blob.vercel-storage.com/${quoted}`;
}

/** Upload bytes, replacing any blob at pathname. */
export async function put(pathname: string, data: string | Blob, contentType = "application/octet-stream") {
  await wrap(() =>
    sdkPut(pathname, data, {
      access: "private",
      addRandomSuffix: false,
      allowOverwrite: true,
      contentType,
      token: TOKEN,
    }),
  );
}

export async function putFile(pathname: string, path: string, contentType = "application/octet-stream") {
  await put(pathname, Bun.file(path), contentType);
}

export interface OpenBlob {
  stream: ReadableStream<Uint8Array>;
  length: number;
  contentType: string;
}

/** An uncached read of pathname, or null when it does not exist. */
export async function openBlob(pathname: string): Promise<OpenBlob | null> {
  return wrap(() =>
    retrying(async () => {
      const result = await get(pathname, { access: "private", useCache: false, token: TOKEN });
      if (!result || result.statusCode !== 200) return null;
      return {
        stream: result.stream,
        length: Number(result.headers.get("content-length") ?? 0),
        contentType: result.headers.get("content-type") ?? "",
      };
    }),
  );
}

export async function getBytes(pathname: string): Promise<Uint8Array | null> {
  return wrap(() =>
    retrying(async () => {
      const blob = await openBlob(pathname);
      if (!blob) return null;
      return new Uint8Array(await new Response(blob.stream).arrayBuffer());
    }),
  );
}

export async function download(pathname: string, target: string): Promise<boolean> {
  const blob = await openBlob(pathname);
  if (!blob) return false;
  const tmp = join(dirname(target), `.${basename(target)}.${randomUUID().replaceAll("-", "")}.part`);
  try {
    const bytes = await wrap(() => new Response(blob.stream).arrayBuffer());
    writeFileSync(tmp, new Uint8Array(bytes));
    renameSync(tmp, target);
  } finally {
    rmSync(tmp, { force: true });
  }
  return true;
}

export interface ListedBlob {
  pathname: string;
  uploadedAt: Date;
}

export async function listBlobs(prefix: string): Promise<ListedBlob[]> {
  return wrap(async () => {
    const blobs: ListedBlob[] = [];
    let cursor: string | undefined;
    for (;;) {
      const page = await list({ prefix, limit: 1000, cursor, token: TOKEN });
      blobs.push(...page.blobs.map((b) => ({ pathname: b.pathname, uploadedAt: b.uploadedAt })));
      cursor = page.cursor;
      if (!page.hasMore || !cursor) return blobs;
    }
  });
}

export async function deleteBlobs(pathnames: string[]) {
  for (let start = 0; start < pathnames.length; start += 1000) {
    const urls = pathnames.slice(start, start + 1000).map(url);
    await wrap(() => del(urls, { token: TOKEN }));
  }
}
