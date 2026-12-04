"""Review page for the assessment test set: confirm or correct each label.

    python review_assessment_golden.py        # then open http://127.0.0.1:8765

Serves tests/fixtures/assessment_golden.json on localhost only. Saving writes
the reviewed `label` back into that file; `prelabel` is left as it was, so a
reviewed set can be compared with its machine pre-labels later.
"""
from __future__ import annotations

import argparse
import json
import os
import tempfile
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

GOLDEN = Path(__file__).parent / "tests/fixtures/assessment_golden.json"
PAGE = Path(__file__).parent / "review_assessment_golden.html"
KINDS = ("activity", "deadline", "service_schedule", "announcement", "application", "uncertain")
_lock = threading.Lock()


def _valid(label: dict) -> dict:
    if label.get("kind") not in KINDS:
        raise ValueError(f"kind must be one of {KINDS}")
    for item in label.get("listings") or []:
        if not isinstance(item.get("start"), str) or len(item["start"]) not in (10, 16):
            raise ValueError("each listing needs start as YYYY-MM-DD or YYYY-MM-DD HH:MM")
    return {"kind": label["kind"], "also_ok": [k for k in label.get("also_ok") or [] if k in KINDS],
            "listings": label.get("listings") or [], "schedule": label.get("schedule"),
            "flags": label.get("flags") or [], "confidence": label.get("confidence") or "high",
            "notes": label.get("notes") or "", "reviewed_by": "human"}


class Handler(BaseHTTPRequestHandler):
    def _send(self, status: int, body: bytes, kind: str) -> None:
        self.send_response(status)
        self.send_header("Content-Type", kind)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        if self.path == "/":
            self._send(200, PAGE.read_bytes(), "text/html; charset=utf-8")
        elif self.path == "/api/items":
            self._send(200, GOLDEN.read_bytes(), "application/json")
        else:
            self._send(404, b"not found", "text/plain")

    def do_POST(self):
        if self.path != "/api/label":
            return self._send(404, b"not found", "text/plain")
        try:
            body = json.loads(self.rfile.read(int(self.headers.get("Content-Length", 0))))
            label = None if body.get("clear") else _valid(body["label"])
            with _lock:
                data = json.loads(GOLDEN.read_text())
                item = next(item for item in data["items"] if item["source_key"] == body["source_key"])
                item["label"] = label
                # Write a sibling temp file, then rename: a crash never leaves half a file.
                fd, tmp = tempfile.mkstemp(dir=GOLDEN.parent, suffix=".tmp")
                with os.fdopen(fd, "w") as handle:
                    handle.write(json.dumps(data, indent=1, ensure_ascii=False) + "\n")
                os.replace(tmp, GOLDEN)
        except (ValueError, KeyError, StopIteration) as exc:
            return self._send(400, json.dumps({"error": str(exc)}).encode(), "application/json")
        self._send(200, json.dumps({"ok": True, "label": label}).encode(), "application/json")

    def log_message(self, *args):
        pass


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--port", type=int, default=8765)
    args = parser.parse_args()
    server = ThreadingHTTPServer(("127.0.0.1", args.port), Handler)
    print(f"Reviewing {GOLDEN.name} at http://127.0.0.1:{args.port}")
    server.serve_forever()


if __name__ == "__main__":
    main()
