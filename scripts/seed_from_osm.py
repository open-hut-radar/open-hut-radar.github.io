#!/usr/bin/env python3
"""Aggiunge a data/rifugi.json i rifugi di OpenStreetMap che hanno un sito web.

Uso: python3 scripts/seed_from_osm.py "sud,ovest,nord,est" [altro bbox ...]
Esempio (Dolomiti): python3 scripts/seed_from_osm.py "46.2,11.0,46.9,12.6"

Le voci già presenti non vengono toccate (puoi correggerle a mano: nome, url,
pagine aggiuntive). Si aggiungono solo rifugi nuovi.
"""
from __future__ import annotations

import json
import re
import sys
import urllib.parse
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
HUTS_FILE = ROOT / "data" / "rifugi.json"
ENDPOINTS = [
    "https://overpass-api.de/api/interpreter",
    "https://overpass.kumi.systems/api/interpreter",
]
USER_AGENT = "OpenHutRadarBot/1.0 (+https://open-hut-radar.github.io)"
BBOX_RE = re.compile(r"^-?\d+(\.\d+)?,-?\d+(\.\d+)?,-?\d+(\.\d+)?,-?\d+(\.\d+)?$")
MAX_BBOX_DEG2 = 4.0  # evita richieste enormi a Overpass


def overpass(query: str) -> dict:
    last = None
    for url in ENDPOINTS:
        try:
            body = urllib.parse.urlencode({"data": query}).encode()
            req = urllib.request.Request(url, data=body, headers={"User-Agent": USER_AGENT})
            with urllib.request.urlopen(req, timeout=120) as r:
                return json.load(r)
        except Exception as err:  # noqa: BLE001
            last = err
    raise SystemExit(f"Overpass non raggiungibile: {last}")


def safe_url(u: str | None) -> str | None:
    if not u:
        return None
    u = u.split(";")[0].strip()
    if not re.match(r"^https?://", u, re.I):
        u = "https://" + u
    p = urllib.parse.urlsplit(u)
    return u if p.scheme in ("http", "https") and p.netloc else None


def main(bboxes: list[str]) -> None:
    huts = json.loads(HUTS_FILE.read_text("utf-8")) if HUTS_FILE.exists() else []
    known = {h.get("osm") for h in huts} | {h.get("id") for h in huts}
    added = 0
    for bbox in bboxes:
        bbox = bbox.replace(" ", "")
        if not BBOX_RE.match(bbox):
            raise SystemExit(f"bbox non valido: {bbox!r} (formato: sud,ovest,nord,est)")
        s, w, n, e = map(float, bbox.split(","))
        if not (s < n and w < e) or (n - s) * (e - w) > MAX_BBOX_DEG2:
            raise SystemExit(f"bbox non valido o troppo grande: {bbox}")
        q = (
            "[out:json][timeout:90];"
            f'nwr["tourism"="alpine_hut"]["website"]({bbox});out center tags;'
            f'nwr["tourism"="alpine_hut"]["contact:website"]({bbox});out center tags;'
        )
        for el in overpass(q).get("elements", []):
            osm = f"{el['type']}/{el['id']}"
            if osm in known:
                continue
            tags = el.get("tags", {})
            url = safe_url(tags.get("website") or tags.get("contact:website"))
            if not url:
                continue
            huts.append({
                "id": osm.replace("/", "-"),
                "osm": osm,
                "nome": tags.get("name", "Rifugio senza nome"),
                "url": url,
            })
            known.add(osm)
            added += 1
    huts.sort(key=lambda h: h.get("nome", "").lower())
    HUTS_FILE.parent.mkdir(parents=True, exist_ok=True)
    HUTS_FILE.write_text(json.dumps(huts, ensure_ascii=False, indent=2) + "\n", "utf-8")
    print(f"Aggiunti {added} rifugi; totale {len(huts)}.")


if __name__ == "__main__":
    if len(sys.argv) < 2:
        raise SystemExit(__doc__)
    main(sys.argv[1:])
