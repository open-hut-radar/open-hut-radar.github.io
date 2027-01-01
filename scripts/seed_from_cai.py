#!/usr/bin/env python3
"""Scarica le strutture CAI dal portale ufficiale "Unico Rifugi CAI" (https://rifugi.cai.it, API pubblica).

Scrive data/cai-portale.json con SOLO i dati pubblici della struttura (nome, posizione, tipo, stato,
sito, telefono del rifugio, posti, alcuni servizi). I dati personali presenti nelle schede
(nomi, cellulari, email, codici fiscali, contratti dei gestori) non vengono mai salvati.

Poi aggiorna data/rifugi.json: i rifugi custoditi e in attività con un sito entrano come voci
"fonte": "cai"; le voci arrivate da OSM o dal libro che stanno a meno di 300 m da una
struttura del portale vengono tolte (è lo stesso rifugio, il portale vince).

Per non pesare sul portale: una richiesta alla volta con pausa, e le schede si riscaricano
solo se il portale dice che sono cambiate.

Uso: python3 scripts/seed_from_cai.py
"""
from __future__ import annotations

import json
import math
import re
import sys
import time
import urllib.request
from datetime import datetime, timezone
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from seed_from_osm import safe_url  # noqa: E402

ROOT = Path(__file__).resolve().parent.parent
OUT_FILE = ROOT / "data" / "cai-portale.json"
HUTS_FILE = ROOT / "data" / "rifugi.json"
API = "https://rifugi.cai.it/api/v1/shelters"
USER_AGENT = "OpenHutRadarBot/1.0 (+https://open-hut-radar.github.io)"
PAUSE_S = 1.0
PAGE_SIZE = 200  # massimo accettato dal portale
SAME_HUT_M = 300
MIN_KEEP = 0.6  # se il portale restituisce meno del 60% delle strutture note, non si pubblica nulla

ID_RE = re.compile(r"^\d{3,12}$")
SMALL_WORDS = {"di", "del", "della", "dei", "delle", "al", "alla", "ai", "agli", "all", "e", "ed", "in", "a", "da", "la", "le", "il", "lo"}


def get_json(url: str) -> dict:
    last = None
    for attempt in range(4):
        if attempt:
            time.sleep(20 * attempt)
        try:
            req = urllib.request.Request(url, headers={"User-Agent": USER_AGENT, "Accept": "application/json"})
            with urllib.request.urlopen(req, timeout=60) as r:
                return json.load(r)
        except Exception as err:  # noqa: BLE001
            last = err
    raise RuntimeError(f"{url}: {last}")


def text(v, limit: int = 160) -> str | None:
    if not isinstance(v, str):
        return None
    v = re.sub(r"\s+", " ", v).strip()
    return v[:limit] or None


def integer(v) -> int | None:
    try:
        n = int(float(str(v).replace(",", ".")))
    except (TypeError, ValueError):
        return None
    return n if 0 <= n <= 9000 else None


def flag(v) -> bool | None:
    return {"1": True, "0": False}.get(str(v)) if v is not None else None


def pretty(name: str) -> str:
    """"TAZZETTI ERNESTO" -> "Tazzetti Ernesto", "CITTA' DI CARPI" -> "Città di Carpi"."""
    name = re.sub(r"\s*/\s*", " - ", name.strip())
    if name != name.upper():
        return name
    words = []
    for i, w in enumerate(name.lower().split()):
        w = re.sub(r"([aeiou])'$", lambda m: {"a": "à", "e": "è", "i": "ì", "o": "ò", "u": "ù"}[m[1]], w)
        words.append(w if (i and w in SMALL_WORDS) else "-".join(p[:1].upper() + p[1:] for p in w.split("-")))
    return " ".join(words)


def phone(v) -> str | None:
    v = text(v, 40)
    return v if v and re.fullmatch(r"[+\d][\d .()/-]{5,}", v) else None


def record(summary: dict, detail: dict) -> dict | None:
    """Solo campi pubblici della struttura, validati."""
    f = {x.get("name"): x.get("value") for x in detail.get("fields") or [] if isinstance(x, dict)}
    geo = (detail.get("geo") or summary.get("geo") or {}).get("coordinates") or []
    try:
        lon, lat = float(geo[0]), float(geo[1])
    except (IndexError, TypeError, ValueError):
        return None
    if not (35 <= lat <= 48 and 5 <= lon <= 19):
        return None
    title = text(summary.get("title")) or ""
    alias = text(f.get("alias"))
    return {
        "id": "cai-" + str(summary["id_cai"]),
        "nome": alias or pretty(title),
        "nome_portale": pretty(title),
        "lat": round(lat, 5), "lon": round(lon, 5),
        "quota": integer(f.get("altitude_geo") or summary.get("altitude_geo")),
        "tipo": text(f.get("type"), 40),
        "stato": text(f.get("status"), 40),
        "regione": text(f.get("region_geo"), 40),
        "valle": text(f.get("valley_geo"), 60),
        "comune": text(f.get("municipality_geo"), 60),
        "localita": text(f.get("locality_geo"), 80),
        "sezione": text(f.get("branch"), 80),
        "sito": safe_url(text(f.get("webAddress_contact"), 300)),
        "telefono": phone(f.get("fixedPhone_contact")),
        "posti": integer(f.get("posti_letto_service")),
        "posti_invernali": integer(f.get("posti_letto_invernali_service")),
        "animali": flag(f.get("ammissibilita_animali_domestici_service")),
        "pos": flag(f.get("pagamento_pos_service")),
        "aggiornato": text(summary.get("updated_at"), 40),
    }


def distance_m(a: dict, b: dict) -> float:
    dlat = math.radians(b["lat"] - a["lat"])
    dlon = math.radians(b["lon"] - a["lon"]) * math.cos(math.radians(a["lat"]))
    return 6371000 * math.hypot(dlat, dlon)


def merge_into_huts(portal: list[dict]) -> tuple[int, int]:
    huts = json.loads(HUTS_FILE.read_text("utf-8")) if HUTS_FILE.exists() else []
    old = {h["id"]: h for h in huts if h.get("fonte") == "cai"}
    others = [h for h in huts if h.get("fonte") != "cai"]
    kept = []
    for h in others:  # lo stesso rifugio arrivato da OSM o dal libro: vale la scheda del portale
        if h.get("lat") is not None and any(distance_m(h, p) < SAME_HUT_M for p in portal):
            continue
        kept.append(h)
    removed = len(others) - len(kept)
    added = []
    for p in portal:
        if p["tipo"] != "Rifugio custodito" or p["stato"] != "In attività" or not p["sito"]:
            continue
        h = {"id": p["id"], "osm": p["id"].replace("-", "/"), "nome": p["nome"], "url": p["sito"],
             "gestore": p["sezione"] or "", "lat": p["lat"], "lon": p["lon"], "fonte": "cai"}
        if p["id"] in old and old[p["id"]].get("pagine"):  # pagine aggiunte a mano restano
            h["pagine"] = old[p["id"]]["pagine"]
        added.append(h)
    huts = sorted(kept + added, key=lambda h: h.get("nome", "").lower())
    HUTS_FILE.write_text(json.dumps(huts, ensure_ascii=False, indent=2) + "\n", "utf-8")
    return len(added), removed


def main() -> None:
    prev = json.loads(OUT_FILE.read_text("utf-8")) if OUT_FILE.exists() else {"rifugi": []}
    prev_by_id = {r["id"]: r for r in prev.get("rifugi", [])}

    summaries, page = [], 1
    while True:
        d = get_json(f"{API}?per_page={PAGE_SIZE}&page={page}")
        summaries += [s for s in d.get("data") or [] if isinstance(s, dict) and ID_RE.match(str(s.get("id_cai", "")))]
        if not d.get("next_page_url") or page >= 50:
            break
        page += 1
        time.sleep(PAUSE_S)
    if prev_by_id and len(summaries) < MIN_KEEP * len(prev_by_id):
        raise SystemExit(f"ANOMALIA: il portale ha restituito {len(summaries)} strutture contro {len(prev_by_id)} note. Non pubblico.")

    out, fetched, failed = [], 0, 0
    for s in summaries:
        sid = "cai-" + str(s["id_cai"])
        if str(s.get("published")).lower() not in ("true", "1") or s.get("deleted_at"):
            continue
        old = prev_by_id.get(sid)
        if old and old.get("aggiornato") == text(s.get("updated_at"), 40):
            out.append(old)
            continue
        time.sleep(PAUSE_S)
        try:
            rec = record(s, get_json(f"{API}/{s['id_cai']}"))
            fetched += 1
        except Exception as err:  # noqa: BLE001
            print(f"[{sid}] scheda non scaricata: {err}")
            failed += 1
            if old:
                out.append(old)
            continue
        if rec:
            out.append(rec)
    out = [r for r in out if r.get("stato") != "Alienato"]
    out.sort(key=lambda r: r["nome"].lower())
    OUT_FILE.write_text(json.dumps({
        "generato": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "fonte": "Club Alpino Italiano, portale Unico Rifugi CAI (https://rifugi.cai.it)",
        "rifugi": out,
    }, ensure_ascii=False, indent=1) + "\n", "utf-8")
    added, removed = merge_into_huts(out)
    types: dict[str, int] = {}
    for r in out:
        types[r.get("tipo") or "?"] = types.get(r.get("tipo") or "?", 0) + 1
    print(f"Portale CAI: {len(out)} strutture ({', '.join(f'{k} {v}' for k, v in sorted(types.items()))}); "
          f"schede scaricate {fetched}, non riuscite {failed}. "
          f"In elenco siti: {added} rifugi custoditi dal portale, tolti {removed} doppioni OSM/libro.")


if __name__ == "__main__":
    main()
