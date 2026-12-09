"""Fingerprint stored flyers, so the duplicate scorer can see two listings
showing the same image.

A difference hash (dHash): the flyer shrunk to 9x8 grey pixels, one bit per
pair of neighbours, brighter or not. Re-encoding, resizing and small crops
move a few bits; a different design moves about half of the 64. Two listings
of one occasion often show different slides, so a match is rare evidence,
but on the labelled pairs it never joined two different occasions.

Each flyer is hashed once: the hash is stored by its event-flyers path,
which names one immutable file.
"""
from __future__ import annotations

import io
import logging
import urllib.request

from PIL import Image

log = logging.getLogger("pipeline.flyer_hash")
# Bits two hashes may differ by and still be one flyer. Labelled duplicates
# sharing a flyer differ by at most 16; different occasions by at least 17.
MATCH_BITS = 12
# Flyers downloaded per run at most, to bound storage egress after a backlog.
MAX_DOWNLOADS = 150


def dhash(data: bytes) -> str:
    image = Image.open(io.BytesIO(data)).convert("L").resize((9, 8), Image.LANCZOS)
    pixels = image.load()
    bits = 0
    for y in range(8):
        for x in range(8):
            bits = bits << 1 | (pixels[x, y] > pixels[x + 1, y])
    return f"{bits:016x}"


def distance(left: str, right: str) -> int:
    return bin(int(left, 16) ^ int(right, 16)).count("1")


def same_flyer(left: str | None, right: str | None) -> bool:
    return bool(left and right) and distance(left, right) <= MATCH_BITS


def _download(url: str) -> bytes:
    with urllib.request.urlopen(url, timeout=30) as response:  # noqa: S310 - our own storage URL.
        return response.read()


def flyer_hashes(rows: list[dict], *, download=_download) -> dict[str, str]:
    """The hash of each stored flyer these rows show: image_url -> hash.

    Reads the stored hashes, hashes the flyers not seen before and stores
    those. A flyer that cannot be read is left out; the scorer then has no
    flyer evidence for it. Never raises: a missing hash only costs evidence.
    """
    from assessed_events import _flyer_path
    from db import client
    paths = {}
    for row in rows:
        url = row.get("image_url")
        if (path := _flyer_path(url)) and not row.get("image_is_video"):
            paths[path] = url
    if not paths:
        return {}
    try:
        known = {}
        names = sorted(paths)
        for i in range(0, len(names), 200):
            for found in (client().table("event_flyer_hashes").select("path,dhash")
                          .in_("path", names[i:i + 200]).execute().data or []):
                known[found["path"]] = found["dhash"]
        fresh = []
        for path in sorted(set(paths) - set(known))[:MAX_DOWNLOADS]:
            try:
                known[path] = dhash(download(paths[path]))
            except Exception as exc:  # noqa: BLE001 - one unreadable flyer must not stop the rest.
                log.warning("Flyer %s could not be hashed: %s", path, exc)
                continue
            fresh.append({"path": path, "dhash": known[path]})
        if fresh:
            client().table("event_flyer_hashes").upsert(fresh, on_conflict="path").execute()
        log.info("Flyer hashes: %d known, %d new, %d without", len(known) - len(fresh), len(fresh),
                 len(paths) - len(known))
    except Exception:  # noqa: BLE001 - flyer evidence is optional.
        log.exception("Flyer hashes unavailable this run; scoring without them")
        return {}
    return {paths[path]: value for path, value in known.items()}
