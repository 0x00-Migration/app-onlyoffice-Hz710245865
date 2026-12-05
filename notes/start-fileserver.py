#!/usr/bin/env python3
# LEGACY / debug only. Download and save callbacks are handled in-process
# by the app (unix socket callback.sock, or 127.0.0.1:18081 only as fallback).
# Do not start this for normal local runs; see notes/RUN.md.

"""Callback/file adapter for official DocService (loopback only).

The real save copies output.docx from the local cache into ds-data/docs/.
This process only exists because DocService cannot reach the app unix socket.
"""
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
import json
import re
import shutil

ROOT = Path("/workspace/onlyoffice-dopame-migration")
DOCS = ROOT / "ds-data" / "docs"
CACHE = ROOT / "ds-data" / "cache" / "files"
KEYS = DOCS / "keys.json"
LOG = ROOT / "ds-logs" / "fileserver.out"
SAVE_LOG = DOCS / "saves.log"

MIME = {
    ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    ".pdf": "application/pdf",
}


def log(line: str) -> None:
    LOG.parent.mkdir(parents=True, exist_ok=True)
    with LOG.open("a") as f:
        f.write(line + "\n")
    SAVE_LOG.parent.mkdir(parents=True, exist_ok=True)
    with SAVE_LOG.open("a") as f:
        f.write(line + "\n")


def key_to_file(key: str) -> str | None:
    if not KEYS.is_file():
        return None
    try:
        data = json.loads(KEYS.read_text())
    except Exception:
        return None
    if key in data:
        return data[key]
    stripped = re.sub(r"_\d+$", "", key)
    return data.get(stripped)


def cache_path_from_url(url: str) -> Path | None:
    path = url
    try:
        from urllib.parse import urlparse, unquote
        path = unquote(urlparse(url).path)
    except Exception:
        pass
    marker = "/cache/files/"
    idx = path.find(marker)
    if idx < 0:
        return None
    rel = path[idx + len(marker):]
    parts = [p for p in rel.split("/") if p]
    if len(parts) >= 2 and parts[-1] == parts[-2]:
        rel = "/".join(parts[:-1])
    full = (CACHE / rel).resolve()
    if not str(full).startswith(str(CACHE.resolve())):
        return None
    return full


def find_latest_output(key: str) -> Path | None:
    data = CACHE / "data"
    if not data.is_dir():
        return None
    dirs = sorted(p for p in data.iterdir() if p.name == key or p.name.startswith(key + "_"))
    wanted = ("output.docx", "output.xlsx", "output.pptx", "output.pdf")
    for d in reversed(dirs):
        for name in wanted:
            p = d / name
            if p.is_file():
                return p
    return None


def ingest(key: str, src: Path) -> Path | None:
    name = key_to_file(key)
    if not name:
        log("skip unknown key=%s path=%s" % (key, src))
        return None
    dest = DOCS / name
    DOCS.mkdir(parents=True, exist_ok=True)
    shutil.copyfile(src, dest)
    log("saved %s from %s key=%s bytes=%s" % (name, src, key, dest.stat().st_size))
    return dest


class Handler(BaseHTTPRequestHandler):
    def log_message(self, fmt, *args):
        log("%s - %s" % (self.log_date_time_string(), fmt % args))

    def do_GET(self):
        path = self.path.split("?", 1)[0]
        if path in ("/health", "/"):
            self._send(200, b"ok", "text/plain")
            return
        if path.startswith("/files/") or path.startswith("/doc-store/"):
            name = Path(path).name
            file_path = DOCS / name
            if not file_path.is_file():
                self._send(404, b"not found", "text/plain")
                return
            self._send(200, file_path.read_bytes(), MIME.get(file_path.suffix, "application/octet-stream"))
            return
        self._send(404, b"not found", "text/plain")

    def do_POST(self):
        path = self.path.split("?", 1)[0]
        length = int(self.headers.get("Content-Length") or 0)
        raw = self.rfile.read(length) if length else b""
        if path.startswith("/callback"):
            try:
                body = json.loads(raw.decode() or "null")
            except Exception:
                body = None
            log("callback %s" % (raw[:2000].decode("utf-8", "replace")))
            if isinstance(body, dict) and body.get("status") in (2, 6) and body.get("key"):
                src = cache_path_from_url(body.get("url") or "") if body.get("url") else None
                if src is None or not src.is_file():
                    src = find_latest_output(body["key"])
                if src and src.is_file():
                    ingest(body["key"], src)
            self._send(200, json.dumps({"error": 0}).encode(), "application/json")
            return
        self._send(404, b"not found", "text/plain")

    def _send(self, status, data, ctype):
        self.send_response(status)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-cache")
        self.end_headers()
        self.wfile.write(data)


if __name__ == "__main__":
    httpd = ThreadingHTTPServer(("127.0.0.1", 18081), Handler)
    print("fileserver listening on 127.0.0.1:18081", flush=True)
    httpd.serve_forever()
