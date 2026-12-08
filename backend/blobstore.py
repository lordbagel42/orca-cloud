"""Minimal stdlib client for a private Vercel Blob store (the REST API behind @vercel/blob)."""

from __future__ import annotations

import base64
import hashlib
import hmac
import http.client
import json
import os
import shutil
import time
import uuid
from pathlib import Path
from urllib.error import HTTPError
from urllib.parse import quote, urlencode
from urllib.request import Request, urlopen

API = "https://vercel.com/api/blob"
TOKEN = os.environ.get("BLOB_READ_WRITE_TOKEN", "").strip()
STORE = TOKEN.split("_")[3] if TOKEN.count("_") >= 3 else ""
ENABLED = bool(TOKEN and STORE)
TIMEOUT = 30
# Everything a Blob call can raise for network, HTTP, or protocol failures.
ERRORS = (OSError, http.client.HTTPException)


def _retrying(attempt_fn, body=None):
    for attempt in range(3):
        if hasattr(body, "seek"):
            body.seek(0)
        try:
            return attempt_fn()
        except ERRORS as exc:
            if attempt == 2 or (isinstance(exc, HTTPError) and exc.code < 500 and exc.code != 429):
                raise
            time.sleep(0.5 * 2**attempt)


def _api(method: str, query_or_path: str, body=None, headers: dict | None = None) -> dict:
    def attempt():
        request = Request(
            API + query_or_path,
            data=body,
            method=method,
            headers={"authorization": f"Bearer {TOKEN}", "x-api-version": "13", **(headers or {})},
        )
        with urlopen(request, timeout=TIMEOUT) as response:
            return json.loads(response.read() or b"{}")

    return _retrying(attempt, body)


def client_upload(pathname: str, max_bytes: int, valid_until: float) -> dict:
    """A URL and headers that let any client, browsers included, PUT one file to pathname.

    The token is the SDK's client token: an HMAC of its payload keyed with the read-write
    token. The Blob API verifies it against compact JSON, so the payload must use no spaces.
    It rejects other pathnames, bodies over max_bytes, overwrites, and use after valid_until.
    """
    payload = json.dumps(
        {
            "pathname": pathname,
            "maximumSizeInBytes": max_bytes,
            "validUntil": int(valid_until * 1000),
            "addRandomSuffix": False,
            "allowOverwrite": False,
        },
        separators=(",", ":"),
    )
    payload = base64.b64encode(payload.encode()).decode()
    signature = hmac.new(TOKEN.encode(), payload.encode(), hashlib.sha256).hexdigest()
    token = f"vercel_blob_client_{STORE}_" + base64.b64encode(f"{signature}.{payload}".encode()).decode()
    return {
        "upload_url": API + "/?" + urlencode({"pathname": pathname}),
        "method": "PUT",
        "headers": {"authorization": f"Bearer {token}", "x-api-version": "13", "x-vercel-blob-access": "private"},
    }


def _url(pathname: str) -> str:
    return f"https://{STORE}.private.blob.vercel-storage.com/{quote(pathname)}"


def put(pathname: str, data, content_type: str = "application/octet-stream", length: int | None = None):
    """Upload bytes or a binary file object, replacing any blob at pathname."""
    headers = {
        "x-vercel-blob-access": "private",
        "x-add-random-suffix": "0",
        "x-allow-overwrite": "1",
        "x-content-type": content_type,
    }
    if length is not None:
        headers["content-length"] = str(length)
    _api("PUT", "/?" + urlencode({"pathname": pathname}), body=data, headers=headers)


def put_file(pathname: str, path: Path, content_type: str = "application/octet-stream"):
    with path.open("rb") as stream:
        put(pathname, stream, content_type, length=path.stat().st_size)


def open_blob(pathname: str):
    """Return an open uncached response for pathname, or None when it does not exist."""
    def attempt():
        request = Request(_url(pathname) + "?cache=0", headers={"authorization": f"Bearer {TOKEN}"})
        try:
            return urlopen(request, timeout=TIMEOUT)
        except HTTPError as exc:
            if exc.code == 404:
                return None
            raise

    return _retrying(attempt)


def get(pathname: str) -> bytes | None:
    def attempt():
        response = open_blob(pathname)
        if response is None:
            return None
        with response:
            return response.read()

    return _retrying(attempt)


def download(pathname: str, target: Path) -> bool:
    response = open_blob(pathname)
    if response is None:
        return False
    tmp = target.with_name(f".{target.name}.{uuid.uuid4().hex}.part")
    try:
        with response, tmp.open("wb") as out:
            shutil.copyfileobj(response, out)
        tmp.replace(target)
    finally:
        tmp.unlink(missing_ok=True)
    return True


def list_blobs(prefix: str) -> list[dict]:
    blobs: list[dict] = []
    cursor = None
    while True:
        params = {"prefix": prefix, "limit": "1000"}
        if cursor:
            params["cursor"] = cursor
        page = _api("GET", "?" + urlencode(params))
        blobs.extend(page.get("blobs", []))
        cursor = page.get("cursor")
        if not page.get("hasMore") or not cursor:
            return blobs


def delete(pathnames: list[str]):
    for start in range(0, len(pathnames), 1000):
        urls = [_url(p) for p in pathnames[start:start + 1000]]
        _api("POST", "/delete", body=json.dumps({"urls": urls}).encode(), headers={"content-type": "application/json"})
