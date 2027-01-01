#!/usr/bin/env python3
"""Abbina i rifugi del libro CAI (data/libro-cai.txt) ai rifugi di OpenStreetMap.

Per ogni nome del libro cerca, nella stessa regione, il rifugio OSM con il nome
più simile (tollera iniziali puntate, nomi di persona omessi, "Rifugio",
"Capanna", "CAI", accenti, nomi tedeschi con -hütte). Poi:

- gli abbinamenti sicuri entrano in data/rifugi.json con "manuale": true e il
  numero di pagina del libro, anche senza sito (così in mappa contano come CAI);
- tutti gli esiti, compresi i dubbi e i non trovati, vanno in
  data/libro-cai.json, da controllare a mano.

Nel file del libro una riga può forzare l'abbinamento o il sito:
    96 Torino | node/123456 | https://www.rifugiotorino.com

Uso: python3 scripts/import_libro.py
"""
from __future__ import annotations

import json
import re
import sys
import time
import unicodedata
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from seed_from_osm import overpass, safe_url  # noqa: E402

ROOT = Path(__file__).resolve().parent.parent
BOOK_FILE = ROOT / "data" / "libro-cai.txt"
HUTS_FILE = ROOT / "data" / "rifugi.json"
REPORT_FILE = ROOT / "data" / "libro-cai.json"

REGIONS = {
    "Valle d'Aosta": "IT-23", "Piemonte": "IT-21", "Liguria": "IT-42", "Trentino-Alto Adige": "IT-32",
    "Veneto": "IT-34", "Friuli-Venezia Giulia": "IT-36", "Lombardia": "IT-25", "Emilia-Romagna": "IT-45",
    "Toscana": "IT-52", "Umbria": "IT-55", "Marche": "IT-57", "Lazio": "IT-62", "Abruzzo": "IT-65",
    "Molise": "IT-67", "Campania": "IT-72", "Puglia": "IT-75", "Basilicata": "IT-77", "Calabria": "IT-78",
    "Sicilia": "IT-82", "Sardegna": "IT-88",
}
OSM_RE = re.compile(r"^(node|way|relation)/\d+$")
NAME_KEYS = ("name", "official_name", "name:it", "name:de", "alt_name", "old_name", "short_name", "loc_name")
STOP = {
    "rifugio", "rif", "refuge", "refugio", "capanna", "cap", "casa", "baita", "hutte", "haus", "schutzhutte",
    "bivacco", "cai", "sez", "sezione", "sat", "al", "alla", "alle", "all", "ai", "agli", "di", "del", "della",
    "dei", "delle", "d", "da", "de", "e", "ed", "in", "a", "la", "lo", "il", "l", "gli", "le", "i", "zum", "zur", "der", "die",
}
# parole troppo comuni per bastare da sole (luoghi generici e nomi di battesimo frequenti);
# in più, conta come comune ogni parola che compare in molti nomi di rifugi OSM
COMMON = {
    "citta", "monte", "val", "valle", "alpe", "lago", "laghi", "pian", "piano", "passo", "colle", "col", "cima",
    "fratelli", "san", "santa", "casera", "alpina", "alpini", "alpino", "nuovo", "vecchio", "alto", "bassa",
    "giuseppe", "giovanni", "antonio", "luigi", "carlo", "mario", "francesco", "alberto", "cesare", "guido",
    "paolo", "pietro", "bruno", "franco", "enrico", "giorgio", "maria", "angelo", "vittorio", "alfredo",
}
COMMON_MIN_HUTS = 8
SURE_COVERAGE, SURE_PRECISION, SURE_MARGIN = 0.99, 0.5, 0.15


def tokens(text: str) -> list[str]:
    t = unicodedata.normalize("NFKD", text.lower().replace("ß", "ss"))
    t = "".join(c for c in t if not unicodedata.combining(c))
    out = []
    for w in re.split(r"[^a-z0-9]+", t):
        if len(w) > 7 and w.endswith("hutte"):
            w = w[:-5]
        if w and w not in STOP:
            out.append(w)
    return out


def read_book() -> list[dict]:
    rows, region = [], None
    for n, line in enumerate(BOOK_FILE.read_text("utf-8").splitlines(), 1):
        line = line.strip()
        if line.startswith("##"):
            region = line.lstrip("#").strip()
            if region not in REGIONS:
                raise SystemExit(f"riga {n}: regione sconosciuta {region!r}")
            continue
        if not line or line.startswith("#"):
            continue
        parts = [p.strip() for p in line.split("|")]
        m = re.match(r"^(\d+)\s+(.+)$", parts[0])
        if not m or region is None:
            raise SystemExit(f"riga {n} non valida: {line!r}")
        row = {"pagina": int(m[1]), "regione": region, "nome": m[2]}
        for extra in parts[1:]:
            if OSM_RE.match(extra):
                row["osm_forzato"] = extra
            elif safe_url(extra) and extra.lower().startswith(("http://", "https://")):
                row["sito_forzato"] = safe_url(extra)
            else:
                raise SystemExit(f"riga {n}: aggiunta non valida {extra!r} (usa node/123 oppure https://...)")
        rows.append(row)
    return rows


def fetch_region(code: str) -> list[dict]:
    q = (f'[out:json][timeout:180];area["ISO3166-2"="{code}"]->.r;'
         '(nwr(area.r)["tourism"~"^(alpine_hut|wilderness_hut)$"];'
         # rifugi segnati su OSM in altro modo (albergo, ristorante, edificio) ma chiamati "Rifugio ..."
         'nwr(area.r)["name"~"^(rifugio|capanna|rif\\.)",i]["tourism"];'
         'nwr(area.r)["name"~"^(rifugio|capanna|rif\\.)",i]["amenity"];'
         'nwr(area.r)["name"~"^(rifugio|capanna|rif\\.)",i]["building"];);out center tags;')
    huts = []
    for el in overpass(q).get("elements", []):
        tags = el.get("tags", {})
        lat = el.get("lat", (el.get("center") or {}).get("lat"))
        lon = el.get("lon", (el.get("center") or {}).get("lon"))
        variants = []
        for k in NAME_KEYS:
            for v in (tags.get(k) or "").split(";"):
                if tokens(v):
                    variants.append(tokens(v))
        if not variants or lat is None:
            continue
        kind = {"alpine_hut": "rifugio", "wilderness_hut": "bivacco"}.get(tags.get("tourism"), "altro")
        huts.append({"osm": f"{el['type']}/{el['id']}", "tags": tags, "variants": variants,
                     "lat": round(lat, 5), "lon": round(lon, 5), "kind": kind, "bivacco": kind == "bivacco"})
    RAW.update((h["osm"], h) for h in huts)  # anche i doppioni, per gli abbinamenti forzati
    return dedupe(huts)


RAW: dict[str, dict] = {}


def dedupe(huts: list[dict]) -> list[dict]:
    """Lo stesso rifugio è spesso su OSM più volte (edificio, ristorante, punto): tiene un solo elemento
    per nome entro ~1 km, preferendo quello segnato come rifugio, poi quello con sito, poi l'area (way)."""
    rank = lambda h: ({"rifugio": 0, "bivacco": 1}.get(h["kind"], 2),
                      0 if (h["tags"].get("website") or h["tags"].get("contact:website")) else 1,
                      0 if h["osm"].startswith("way/") else 1)
    kept: list[dict] = []
    for h in sorted(huts, key=rank):
        key = tuple(sorted(h["variants"][0]))
        if any(tuple(sorted(k["variants"][0])) == key and abs(k["lat"] - h["lat"]) < 0.01 and abs(k["lon"] - h["lon"]) < 0.014
               for k in kept):
            continue
        kept.append(h)
    return kept


def same(book_tok: str, cand_tok: str) -> bool:
    return book_tok == cand_tok or (len(cand_tok) == 1 and book_tok.startswith(cand_tok))


# separano il nome del rifugio da altri nomi o dal luogo: "Garibaldi al Gran Sasso", "Treviso in Val Canali"
PART_SEP = re.compile(r"\s+-\s+|\s+(?:al|alla|alle|ai|agli|in)\s+|\s+all['’]", re.I)


def score(book_name: str, hut: dict) -> tuple[float, float, float, bool]:
    """(punteggio, copertura del nome del libro, precisione sul nome OSM, solo_nomi_principali)
    sulla variante migliore. solo_nomi_principali: il nome OSM usa solo parole del libro
    e quelle rare sono tutte "principali" (l'ultima di ogni parte: cognomi, nome del luogo)."""
    parts = [tokens(p) for p in PART_SEP.split(book_name)]
    parts = [p for p in parts if p] or [tokens(book_name)]
    whole = [t for p in parts for t in p]
    mains = {p[-1] for p in parts}
    best = (0.0, 0.0, 0.0, False)
    for cand in hut["variants"]:
        # serve almeno una parola vera in comune (non basta un'iniziale puntata)
        exact = [c for c in cand if len(c) >= 3 and c in whole and c not in COMMON]
        if not exact:
            continue
        for group in parts + ([whole] if len(parts) > 1 else []):
            hit = sum(1 for b in group if any(same(b, c) for c in cand))
            used = sum(1 for c in cand if any(same(b, c) for b in whole))
            cov, prec = hit / len(group), used / len(cand)
            if not any(c in group for c in exact) or (cov < 0.99 and prec < 0.5):
                continue
            s = cov + prec + 0.1 * len(group) / len(whole) - {"rifugio": 0, "bivacco": 0.2}.get(hut.get("kind"), 0.3)
            main_only = prec >= 0.99 and all(c in mains for c in exact)
            best = max(best, (s, cov, prec, main_only))
    return best


def choose(row: dict, region_huts: list[dict], all_huts: dict[str, dict]) -> dict:
    if "osm_forzato" in row:
        hut = all_huts.get(row["osm_forzato"]) or RAW.get(row["osm_forzato"])
        return {"esito": "forzato" if hut else "forzato_non_trovato", "hut": hut}
    ranked = sorted(((score(row["nome"], h), h) for h in region_huts), key=lambda x: x[0][0], reverse=True)
    ranked = [r for r in ranked if r[0][0] > 0]
    fuori = False
    if not ranked:  # al confine: cerca in tutta Italia, ma solo nomi completi
        ranked = sorted(((score(row["nome"], h), h) for h in all_huts.values()), key=lambda x: x[0][0], reverse=True)
        ranked = [r for r in ranked if r[0][1] >= SURE_COVERAGE and r[0][2] >= SURE_PRECISION]
        fuori = True
    if not ranked:
        rare = {t for t in tokens(row["nome"]) if len(t) >= 4 and t not in COMMON}
        similar = [f'{h["tags"].get("name", "")} ({h["osm"]})' for h in region_huts if rare & {t for v in h["variants"] for t in v}]
        return {"esito": "non_trovato", "hut": None, "simili": similar[:3]}
    (s, cov, prec, main_only), hut = ranked[0]
    margin = s - ranked[1][0][0] if len(ranked) > 1 else 1.0
    sure = margin >= SURE_MARGIN and ((cov >= SURE_COVERAGE and prec >= SURE_PRECISION) or main_only)
    alt = [h["tags"].get("name") for _, h in ranked[1:3]]
    return {"esito": "sicuro" if sure else "da_verificare", "hut": hut, "fuori_regione": fuori, "punti": s,
            "alternative": [a for a in alt if a]}


def main() -> None:
    book = read_book()
    by_region: dict[str, list[dict]] = {}
    for region in dict.fromkeys(r["regione"] for r in book):
        by_region[region] = fetch_region(REGIONS[region])
        print(f"{region}: {len(by_region[region])} rifugi e bivacchi su OSM")
        time.sleep(2)
    all_huts = {h["osm"]: h for hs in by_region.values() for h in hs}
    freq: dict[str, int] = {}
    for h in all_huts.values():
        for t in {t for v in h["variants"] for t in v}:
            freq[t] = freq.get(t, 0) + 1
    COMMON.update(t for t, n in freq.items() if n >= COMMON_MIN_HUTS)

    results = [dict(row, **choose(row, by_region[row["regione"]], all_huts)) for row in book]
    # lo stesso rifugio OSM non può valere per due voci del libro: i doppioni vanno verificati
    owners: dict[str, list[dict]] = {}
    for r in results:
        if r["hut"]:
            owners.setdefault(r["hut"]["osm"], []).append(r)
    for rs in owners.values():
        if len(rs) > 1:
            rs.sort(key=lambda r: r.get("punti", 9), reverse=True)
            top, rest = rs[0], rs[1:]
            clear = top["esito"] in ("sicuro", "forzato") and all(
                r["esito"] != "forzato" and r.get("punti", 9) <= top.get("punti", 9) - SURE_MARGIN for r in rest)
            for r in rs if not clear else rest:
                if r["esito"] == "sicuro":
                    r["esito"] = "da_verificare"

    huts = json.loads(HUTS_FILE.read_text("utf-8")) if HUTS_FILE.exists() else []
    by_osm = {h.get("osm"): h for h in huts if h.get("osm")}
    # ricomincia da capo la parte del libro: togli voci e segni di giri precedenti
    huts = [h for h in huts if h.get("fonte") != "libro"]
    for h in huts:
        if h.pop("libro", None) is not None:
            h.pop("manuale", None)
    by_osm = {h.get("osm"): h for h in huts if h.get("osm")}

    report, added = [], 0
    for r in results:
        hut = r["hut"]
        tags = hut["tags"] if hut else {}
        site = r.get("sito_forzato") or safe_url(tags.get("website") or tags.get("contact:website"))
        entry = {"pagina": r["pagina"], "regione": r["regione"], "nome": r["nome"], "esito": r["esito"]}
        if hut:
            entry.update(osm=hut["osm"], osm_nome=tags.get("name", ""), gestore=tags.get("operator") or tags.get("owner") or "",
                         sito=site, lat=hut["lat"], lon=hut["lon"])
            if r.get("fuori_regione"):
                entry["fuori_regione"] = True
            if r.get("alternative") and r["esito"] == "da_verificare":
                entry["alternative"] = r["alternative"]
        if r.get("simili"):
            entry["simili"] = r["simili"]
        report.append(entry)
        if not hut or r["esito"] not in ("sicuro", "forzato"):
            continue
        h = by_osm.get(hut["osm"])
        if h is None:
            h = {"id": hut["osm"].replace("/", "-"), "osm": hut["osm"], "nome": tags.get("name") or r["nome"],
                 "url": site, "gestore": entry["gestore"], "lat": hut["lat"], "lon": hut["lon"], "fonte": "libro"}
            huts.append(h)
            by_osm[hut["osm"]] = h
            added += 1
        elif r.get("sito_forzato") or not h.get("url"):
            h["url"] = site
        h["manuale"] = True
        h["libro"] = r["pagina"]

    huts.sort(key=lambda h: h.get("nome", "").lower())
    HUTS_FILE.write_text(json.dumps(huts, ensure_ascii=False, indent=2) + "\n", "utf-8")
    REPORT_FILE.write_text(json.dumps({"rifugi": report}, ensure_ascii=False, indent=2) + "\n", "utf-8")

    count = lambda e: sum(1 for x in report if x["esito"] == e)
    with_site = sum(1 for x in report if x["esito"] in ("sicuro", "forzato") and x.get("sito"))
    print(f"Libro: {len(report)} rifugi. Sicuri {count('sicuro') + count('forzato')} (con sito {with_site}), "
          f"da verificare {count('da_verificare')}, non trovati {count('non_trovato') + count('forzato_non_trovato')}. "
          f"Nuovi in elenco: {added}.")
    for x in report:
        if x["esito"] not in ("sicuro", "forzato"):
            print(f"  {x['esito']}: p.{x['pagina']} {x['nome']} ({x['regione']})"
                  + (f" -> {x['osm_nome']} {x['osm']}" if x.get("osm") else "")
                  + (f" (simili su OSM: {'; '.join(x['simili'])})" if x.get("simili") else ""))


if __name__ == "__main__":
    main()
