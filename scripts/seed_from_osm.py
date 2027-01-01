#!/usr/bin/env python3
"""Aggiorna data/rifugi.json con i rifugi CAI di OpenStreetMap che hanno un sito web.

Un rifugio è "CAI" se in OSM il gestore (operator) o il proprietario (owner)
contiene CAI, Club Alpino Italiano o SAT (Società degli Alpinisti Tridentini,
sezione trentina del CAI).

Uso: python3 scripts/seed_from_osm.py ZONA [ZONA ...]
ZONA è un riquadro "sud,ovest,nord,est" oppure il codice di un paese (IT, CH, AT, FR, SI, DE).
Esempi: python3 scripts/seed_from_osm.py IT
        python3 scripts/seed_from_osm.py "46.2,11.0,46.9,12.6"   (Dolomiti)

Le voci già presenti restano come sono (puoi correggerle a mano: nome, url,
pagine aggiuntive). Le voci arrivate da OSM che non risultano più CAI nelle zone
scaricate vengono tolte; quelle con "manuale": true restano sempre.
"""
from __future__ import annotations

import json
import re
import sys
import time
import urllib.parse
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
HUTS_FILE = ROOT / "data" / "rifugi.json"
ENDPOINTS = [
    "https://overpass-api.de/api/interpreter",
    "https://overpass.kumi.systems/api/interpreter",
    "https://overpass.private.coffee/api/interpreter",
]
USER_AGENT = "OpenHutRadarBot/1.0 (+https://open-hut-radar.github.io)"
COUNTRY_RE = re.compile(r"^[A-Z]{2}$")
BBOX_RE = re.compile(r"^-?\d+(\.\d+)?,-?\d+(\.\d+)?,-?\d+(\.\d+)?,-?\d+(\.\d+)?$")
# Espressione regolare di Overpass (ERE, senza \\b): CAI o SAT come parola, o i nomi estesi.
CAI_RE = "(^|[^a-z])(cai|sat)([^a-z]|$)|club alpino italiano|alpinisti tridentini"
MAX_BBOX_DEG2 = 4.0  # evita richieste enormi a Overpass


def overpass(query: str) -> dict:
    last = None
    for attempt in range(5):  # rete o server sovraccarichi: riprova con pause crescenti (fino a ~10 minuti)
        if attempt:
            time.sleep(60 * attempt)
        for url in ENDPOINTS:
            try:
                body = urllib.parse.urlencode({"data": query}).encode()
                req = urllib.request.Request(url, data=body, headers={"User-Agent": USER_AGENT})
                with urllib.request.urlopen(req, timeout=360) as r:
                    return json.load(r)
            except Exception as err:  # noqa: BLE001
                last = err
    raise SystemExit(f"Overpass non raggiungibile: {last}")


PORTAL_FILE = ROOT / "data" / "cai-portale.json"
SAME_HUT_M = 300


def portal_points() -> list[tuple[float, float]]:
    """Posizioni delle strutture del portale CAI: un rifugio vicino a una di queste è già coperto dal portale."""
    if not PORTAL_FILE.exists():
        return []
    return [(r["lat"], r["lon"]) for r in json.loads(PORTAL_FILE.read_text("utf-8")).get("rifugi", [])
            if isinstance(r.get("lat"), (int, float)) and isinstance(r.get("lon"), (int, float))]


def near_portal(lat, lon, points: list[tuple[float, float]]) -> bool:
    if lat is None or lon is None:
        return False
    import math
    k = math.cos(math.radians(lat))
    return any(6371000 * math.hypot(math.radians(plat - lat), math.radians(plon - lon) * k) < SAME_HUT_M
               for plat, plon in points)


def safe_url(u: str | None) -> str | None:
    if not u:
        return None
    u = u.split(";")[0].strip()
    if not re.match(r"^https?://", u, re.I):
        u = "https://" + u
    p = urllib.parse.urlsplit(u)
    return u if p.scheme in ("http", "https") and p.netloc else None


def main(bboxes: list[str]) -> None:  # bboxes: riquadri o codici di paese
    huts = json.loads(HUTS_FILE.read_text("utf-8")) if HUTS_FILE.exists() else []
    portal = portal_points()
    seen: set[str] = set()
    boxes: list[tuple[float, float, float, float]] = []
    whole_country = False
    added = 0
    for zone in bboxes:
        zone = zone.replace(" ", "").upper()
        if COUNTRY_RE.match(zone):
            head = f'[out:json][timeout:300];area["ISO3166-1"="{zone}"]["admin_level"="2"]->.z;'
            where = "(area.z)"
            whole_country = True
        elif BBOX_RE.match(zone):
            s, w, n, e = map(float, zone.split(","))
            if not (s < n and w < e) or (n - s) * (e - w) > MAX_BBOX_DEG2:
                raise SystemExit(f"riquadro non valido o troppo grande: {zone} (per un paese intero usa il codice, es. IT)")
            head, where = "[out:json][timeout:90];", f"({zone})"
            boxes.append((s, w, n, e))
        else:
            raise SystemExit(f"zona non valida: {zone!r} (formato: sud,ovest,nord,est oppure IT)")
        q = head + "("
        for key in ("operator", "owner"):
            q += f'nwr["tourism"="alpine_hut"]["{key}"~"{CAI_RE}",i]{where};'
        q += ");out center tags;"
        by_osm = {h.get("osm"): h for h in huts if h.get("osm")}
        for el in overpass(q).get("elements", []):
            osm = f"{el['type']}/{el['id']}"
            tags = el.get("tags", {})
            url = safe_url(tags.get("website") or tags.get("contact:website"))
            if not url:
                continue
            seen.add(osm)
            lat = el.get("lat", (el.get("center") or {}).get("lat"))
            lon = el.get("lon", (el.get("center") or {}).get("lon"))
            if osm not in by_osm and near_portal(lat, lon, portal):
                continue  # già nel portale CAI
            if osm in by_osm:
                if lat is not None:
                    by_osm[osm].update(lat=round(lat, 5), lon=round(lon, 5))
                if not by_osm[osm].get("url"):  # es. rifugio del libro che ora ha un sito su OSM
                    by_osm[osm]["url"] = url
                continue
            huts.append({
                "id": osm.replace("/", "-"),
                "osm": osm,
                "nome": tags.get("name", "Rifugio senza nome"),
                "url": url,
                "gestore": tags.get("operator") or tags.get("owner") or "",
                **({"lat": round(lat, 5), "lon": round(lon, 5)} if lat is not None else {}),
            })
            by_osm[osm] = huts[-1]
            added += 1
    before = len(huts)
    def covered(h: dict) -> bool:
        """True se il rifugio sta in una delle zone appena scaricate."""
        if whole_country:
            return True
        lat, lon = h.get("lat"), h.get("lon")
        return lat is not None and any(s <= lat <= n and w <= lon <= e for s, w, n, e in boxes)

    huts = [h for h in huts if h.get("manuale") or h.get("fonte") == "cai" or not h.get("osm") or h["osm"] in seen or not covered(h)]
    removed = before - len(huts)
    huts.sort(key=lambda h: h.get("nome", "").lower())
    HUTS_FILE.parent.mkdir(parents=True, exist_ok=True)
    HUTS_FILE.write_text(json.dumps(huts, ensure_ascii=False, indent=2) + "\n", "utf-8")
    print(f"Aggiunti {added} rifugi CAI, tolti {removed} non CAI o senza sito; totale {len(huts)}.")


if __name__ == "__main__":
    if len(sys.argv) < 2:
        raise SystemExit(__doc__)
    main(sys.argv[1:])
