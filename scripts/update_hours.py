#!/usr/bin/env python3
"""Legge i siti dei rifugi e ricava le date di apertura stagionale.

Pipeline, per ogni rifugio in data/rifugi.json:
  1. scarica le pagine (rispettando robots.txt, con pause tra le richieste);
  2. estrae il testo e tiene solo le righe che parlano di aperture/date;
  3. se il testo non è cambiato dall'ultimo giro, tiene il risultato precedente;
  4. legge le date con regole fisse e le valida in modo rigido; riconosce anche
     le frasi come "attualmente chiuso" e i periodi di chiusura;
  5. scrive data/aperture.json.

Per i rifugi SAT usa prima il servizio ufficiale della SAT con lo stato di
apertura di ogni rifugio (lo stesso testo dell'elenco "Rifugi e aperture").
Dalle pagine si tolgono i feed dei social (Instagram, Facebook), che nei siti
SAT mostrano i post di tutti i rifugi insieme.

Il testo delle pagine è considerato non affidabile: se ne estraggono solo
date, che vengono validate; il resto viene scartato.

Solo libreria standard: nessuna dipendenza da installare.
"""
from __future__ import annotations

import datetime as dt
import hashlib
import html.parser
import json
import re
import sys
import threading
from concurrent.futures import ThreadPoolExecutor
import time
import urllib.error
import urllib.parse
import urllib.request
import urllib.robotparser
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
HUTS_FILE = ROOT / "data" / "rifugi.json"
OUT_FILE = ROOT / "data" / "aperture.json"
CACHE_FILE = ROOT / "data" / "cache" / "pagine.json"

USER_AGENT = "OpenHutRadarBot/1.0 (+https://open-hut-radar.github.io)"
REQUEST_PAUSE_S = 2.0   # pausa minima tra due richieste allo stesso sito
WORKERS = 8             # siti diversi letti in parallelo
MAX_PAGE_BYTES = 2_000_000
MAX_TEXT = 12_000
MAX_SEASON_DAYS = 250
# Se in un giro cambiano più di questa quota di rifugi già noti, non pubblica.
ANOMALY_SHARE = 0.3
ANOMALY_MIN = 5

TODAY = dt.date.today()

MONTHS = {
    # italiano
    "gennaio": 1, "febbraio": 2, "marzo": 3, "aprile": 4, "maggio": 5, "giugno": 6,
    "luglio": 7, "agosto": 8, "settembre": 9, "ottobre": 10, "novembre": 11, "dicembre": 12,
    "gen": 1, "feb": 2, "mar": 3, "apr": 4, "mag": 5, "giu": 6, "lug": 7, "ago": 8,
    "set": 9, "sett": 9, "ott": 10, "nov": 11, "dic": 12,
    # tedesco
    "januar": 1, "jänner": 1, "februar": 2, "märz": 3, "april": 4, "mai": 5, "juni": 6,
    "juli": 7, "august": 8, "september": 9, "oktober": 10, "dezember": 12,
    # inglese / francese (le voci già presenti sopra valgono anche qui)
    "january": 1, "february": 2, "march": 3, "may": 5, "june": 6, "july": 7,
    "october": 10, "november": 11, "december": 12,
    "juin": 6, "juillet": 7, "août": 8, "septembre": 9, "octobre": 10,
}
KEYWORDS = re.compile(
    r"apert|chius|stagion|apre |aprirà|season|open|closed|geöffnet|geschlossen|öffnungs|saison|ouvert|ferm",
    re.I,
)
MONTH_RE = "|".join(sorted((re.escape(m) for m in MONTHS), key=len, reverse=True))
# "dal 20 giugno al 20 settembre 2027", "20 giugno - 20 settembre", "vom 20. Juni bis 20. September"
RANGE_WORDS = re.compile(
    r"(?:dal|da|vom|from|du)?\s*\b(\d{1,2})\.?\s*(" + MONTH_RE + r")\b\.?\s*(\d{4})?\s*"
    r"(?:al|a|fino al|bis|to|until|till|au|-|–|—)\s*(\d{1,2})\.?\s*(" + MONTH_RE + r")\b\.?\s*(\d{4})?",
    re.I,
)
# "20/06 - 20/09/2027", "20.06. – 20.09.", "dal 26/12 al 06/01/27"
RANGE_NUM = re.compile(
    r"(?<![\d/.])(\d{1,2})[./](\d{1,2})\.?(?:[./](\d{4}|\d{2}))?\s*(?:-|–|—|al|bis|to|au)\s*"
    r"(\d{1,2})[./](\d{1,2})\.?(?:[./](\d{4}|\d{2}))?(?![\d/])"
)
# una data subito preceduta da queste parole indica una chiusura, non un'apertura
CLOSED_BEFORE = re.compile(r"(chius[oa]|closed|geschlossen|fermé|ferm[eé]e?)\W+(?:\w+\W+){0,2}$", re.I)
# stato dichiarato senza date: "Attualmente chiuso", "chiuso per ristrutturazione", "derzeit geschlossen"
CLOSED_NOW = re.compile(
    r"\b(?:attualmente|al momento|momentaneamente|temporaneamente|ora|oggi)\s+(?:il rifugio\s+)?(?:è\s+|e'\s+|risulta\s+)?chius[oa]\b"
    r"|\bchius[oa]\s+per\s+(?:la\s+)?(?:fine\s+stagione|stagione\s+invernale|l'inverno|inverno|ristrutturazione|prossima\s+ristrutturazione|lavori)"
    r"|\b(?:derzeit|momentan|zurzeit)\s+geschlossen\b|\bcurrently\s+closed\b|\bclosed\s+for\s+the\s+season\b",
    re.I,
)
OPEN_NOW = re.compile(
    r"\b(?:attualmente|al momento|ora|oggi)\s+(?:il rifugio\s+)?(?:è\s+)?apert[oa]\b|\bderzeit\s+geöffnet\b|\bcurrently\s+open\b",
    re.I,
)
REOPEN = re.compile(r"\b(?:riapertura|riaprirà|riapre|verrà riaperto|apertura)\b[^.\n]{0,60}", re.I)
# elementi delle pagine da non leggere: feed dei social, banner dei cookie, menu
NOISE_ATTR = re.compile(r"\bsbi|sb_instagram|instagram|facebook|\bcff|twitter|\bsocial|\bfeed\b|cookie|newsletter", re.I)
VOID_TAGS = {"area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "param", "source", "track", "wbr"}

SAT_LIST_URL = "https://www.sat.tn.it/elenco-rifugi-e-aperture/"
SAT_STATUS_URL = "https://piattaforma.sat.tn.it/ws/website/getrifugioapertura.ashx?id={}"

# ---------- utilità ----------

def load_json(path: Path, default):
    try:
        return json.loads(path.read_text("utf-8"))
    except FileNotFoundError:
        return default


def save_json(path: Path, data) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(data, ensure_ascii=False, indent=2, sort_keys=True) + "\n", "utf-8")


def clean_text(s: str, limit: int) -> str:
    s = re.sub(r"[<>\x00-\x08\x0b-\x1f\x7f]", "", s)
    return re.sub(r"\s+", " ", s).strip()[:limit]


def log(msg: str) -> None:
    print(msg, flush=True)


# ---------- download ----------

class TextExtractor(html.parser.HTMLParser):
    SKIP = {"script", "style", "noscript", "svg", "template", "iframe"}
    BLOCK = {"p", "div", "li", "br", "tr", "h1", "h2", "h3", "h4", "h5", "h6", "section", "article", "td", "dt", "dd"}

    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.parts: list[str] = []
        self.skip_depth = 0
        self.noise: list | None = None  # [tag, profondità] dell'elemento da saltare (feed social, menu)

    def handle_starttag(self, tag, attrs):
        if self.noise:
            if tag == self.noise[0] and tag not in VOID_TAGS:
                self.noise[1] += 1
            return
        if tag in self.SKIP:
            self.skip_depth += 1
            return
        a = dict(attrs)
        if tag not in VOID_TAGS and (tag == "nav" or NOISE_ATTR.search((a.get("class") or "") + " " + (a.get("id") or ""))):
            self.noise = [tag, 1]
            return
        if tag in self.BLOCK:
            self.parts.append("\n")

    def handle_endtag(self, tag):
        if self.noise:
            if tag == self.noise[0]:
                self.noise[1] -= 1
                if not self.noise[1]:
                    self.noise = None
            return
        if tag in self.SKIP and self.skip_depth:
            self.skip_depth -= 1
        elif tag in self.BLOCK:
            self.parts.append("\n")

    def handle_data(self, data):
        if not self.skip_depth and not self.noise:
            self.parts.append(data)

    def text(self) -> str:
        lines = (re.sub(r"[ \t\r\f\v]+", " ", l).strip() for l in "".join(self.parts).split("\n"))
        return "\n".join(l for l in lines if l)


_robots: dict[str, urllib.robotparser.RobotFileParser | None] = {}


def allowed_by_robots(url: str) -> bool:
    p = urllib.parse.urlsplit(url)
    base = f"{p.scheme}://{p.netloc}"
    if base not in _robots:
        wait_for_host(base)
        rp = urllib.robotparser.RobotFileParser()
        try:
            req = urllib.request.Request(base + "/robots.txt", headers={"User-Agent": USER_AGENT})
            with urllib.request.urlopen(req, timeout=15) as r:
                rp.parse(r.read(200_000).decode("utf-8", "replace").splitlines())
            _robots[base] = rp
        except Exception:
            _robots[base] = None  # robots.txt assente o irraggiungibile: consentito
    rp = _robots[base]
    return True if rp is None else rp.can_fetch(USER_AGENT, url)


_host_lock = threading.Lock()
_host_next: dict[str, float] = {}


def wait_for_host(url: str) -> None:
    """Rispetta la pausa tra richieste allo stesso sito, anche con più thread."""
    host = urllib.parse.urlsplit(url).netloc.lower()
    with _host_lock:
        now = time.monotonic()
        slot = max(now, _host_next.get(host, 0.0))
        _host_next[host] = slot + REQUEST_PAUSE_S
    time.sleep(max(0.0, slot - now))


def html_to_text(page: str) -> str:
    parser = TextExtractor()
    parser.feed(page)
    parser.close()
    return parser.text()


def fetch_html(url: str) -> str:
    wait_for_host(url)
    p = urllib.parse.urlsplit(url)
    if p.scheme not in ("http", "https") or not p.netloc:
        raise ValueError("URL non valido")
    req = urllib.request.Request(url, headers={"User-Agent": USER_AGENT, "Accept-Language": "it,de;q=0.8,en;q=0.6"})
    with urllib.request.urlopen(req, timeout=30) as r:
        ctype = r.headers.get("Content-Type", "")
        if "html" not in ctype and "text" not in ctype:
            raise ValueError(f"contenuto non testuale ({ctype})")
        raw = r.read(MAX_PAGE_BYTES + 1)[:MAX_PAGE_BYTES]
        charset = r.headers.get_content_charset() or "utf-8"
    return raw.decode(charset, "replace")


def fetch_text(url: str) -> str:
    return html_to_text(fetch_html(url))


# ---------- servizio ufficiale SAT ----------

_sat_ids: dict[str, str] | None = None
_sat_lock = threading.Lock()


def sat_slug(url: str) -> str:
    p = urllib.parse.urlsplit(url)
    return p.path.strip("/").lower() if p.netloc.lower().endswith("sat.tn.it") else ""


def sat_ids() -> dict[str, str]:
    """pagina del rifugio sul sito SAT -> id nel servizio delle aperture, dall'elenco "Rifugi e aperture"."""
    global _sat_ids
    with _sat_lock:
        if _sat_ids is None:
            _sat_ids = {}
            try:
                page = fetch_html(SAT_LIST_URL)
                # ogni voce dell'elenco: link alla pagina del rifugio, poi il riquadro con l'id dell'apertura
                for m in re.finditer(r'href="(https://www\.sat\.tn\.it/[^"#?]+)"|getrifugioapertura\.ashx\?id=(\d+)', page):
                    if m.group(1):
                        last = sat_slug(m.group(1))
                    elif last:
                        _sat_ids.setdefault(last, m.group(2))
                        last = ""
            except Exception as err:  # noqa: BLE001
                log(f"elenco aperture SAT non letto: {err}")
        return _sat_ids


def sat_status(url: str) -> str | None:
    sid = sat_ids().get(sat_slug(url)) if sat_slug(url) else None
    if not sid or not re.fullmatch(r"\d{1,4}", sid):
        return None
    try:
        return html_to_text(fetch_html(SAT_STATUS_URL.format(sid))).strip()[:1000] or None
    except Exception as err:  # noqa: BLE001
        log(f"stato SAT {sid} non letto: {err}")
        return None


def relevant_text(full: str) -> str:
    """Tiene solo le righe che parlano di aperture o contengono mesi, con una riga di contesto."""
    lines = full.split("\n")
    month_word = re.compile(r"\b(" + MONTH_RE + r")\b", re.I)
    keep = set()
    for i, line in enumerate(lines):
        if KEYWORDS.search(line) or month_word.search(line) or RANGE_NUM.search(line):
            keep.update({i - 1, i, i + 1})
    out = "\n".join(lines[i] for i in sorted(keep) if 0 <= i < len(lines))
    return out[:MAX_TEXT]


# ---------- date ----------

def make_date(day: int, month: int, year: int | None, ref_year: int) -> dt.date | None:
    try:
        return dt.date(year or ref_year, month, day)
    except ValueError:
        return None


def build_period(d1, m1, y1, d2, m2, y2) -> dict | None:
    explicit = int(y1 or y2) if (y1 or y2) else None
    # Con l'anno scritto si usa quello. Senza anno si sceglie la prima stagione
    # (iniziata l'anno scorso, quest'anno o il prossimo) che non è ancora finita.
    for ref in ([explicit] if explicit else [TODAY.year - 1, TODAY.year, TODAY.year + 1]):
        a = make_date(int(d1), m1, int(y1) if y1 else None, ref)
        if not a:
            return None
        c = make_date(int(d2), m2, int(y2) if y2 else None, ref)
        if not c:
            return None
        if c < a and not y2:  # stagione a cavallo d'anno (es. dicembre-aprile)
            c = make_date(int(d2), m2, a.year + 1, ref)
            if not c:
                return None
        elif c < a and y2 and not y1:  # "dal 26/12 al 06/01/27": l'anno scritto vale per la fine
            a = make_date(int(d1), m1, c.year - 1, ref)
            if not a:
                return None
        if explicit or c >= TODAY:
            return {"apertura": a.isoformat(), "chiusura": c.isoformat()}
    return None


def year4(y: str | None) -> str | None:
    return None if not y else y if len(y) == 4 else str(2000 + int(y))


def find_ranges(text: str) -> tuple[dict[tuple, str], dict[tuple, str]]:
    """Intervalli di date nel testo: (aperture, chiusure), ognuno {(inizio, fine): frase}."""
    found: dict[tuple, str] = {}
    closed: dict[tuple, str] = {}
    hits = []
    for m in RANGE_WORDS.finditer(text):
        d1, mo1, y1, d2, mo2, y2 = m.groups()
        hits.append((m, build_period(d1, MONTHS[mo1.lower()], y1, d2, MONTHS[mo2.lower()], y2)))
    for m in RANGE_NUM.finditer(text):
        d1, m1, y1, d2, m2, y2 = m.groups()
        if not (1 <= int(m1) <= 12 and 1 <= int(m2) <= 12):
            continue
        hits.append((m, build_period(d1, int(m1), year4(y1), d2, int(m2), year4(y2))))
    for m, p in hits:
        if not p:
            continue
        target = closed if CLOSED_BEFORE.search(text[max(0, m.start() - 40):m.start()]) else found
        target.setdefault((p["apertura"], p["chiusura"]), m.group(0).strip())
    return found, closed


def declared_state(text: str) -> tuple[str, str] | None:
    """Stato scritto a parole, senza date: ("chiuso" | "aperto", frase)."""
    m = CLOSED_NOW.search(text)
    if m:
        line = next((l for l in text.split("\n") if m.group(0) in l), m.group(0))
        r = REOPEN.search(line[line.find(m.group(0)):])
        return "chiuso", clean_text(m.group(0) + (". " + r.group(0).strip() if r else ""), 160)
    m = OPEN_NOW.search(text)
    if m:
        return "aperto", clean_text(m.group(0), 160)
    return None


def rule_based(text: str) -> tuple[list[dict], str] | None:
    """Restituisce (periodi, frase) se le regole trovano date non ambigue, altrimenti None."""
    found, _ = find_ranges(text)
    periods = [{"apertura": a, "chiusura": c} for a, c in sorted(found)]
    # Accetta solo casi semplici: uno o due periodi che non si sovrappongono (estate/inverno).
    if not periods or len(periods) > 2:
        return None
    if len(periods) == 2 and periods[0]["chiusura"] >= periods[1]["apertura"]:
        return None
    try:
        periods = validate_periods(periods)
    except ValueError:
        return None
    return periods, clean_text(" / ".join(found[k] for k in sorted(found)), 300)


def validate_periods(periods: list[dict]) -> list[dict]:
    out = []
    for p in periods[:3]:
        a = dt.date.fromisoformat(p["apertura"])
        c = dt.date.fromisoformat(p["chiusura"])
        if c < a:
            raise ValueError("chiusura prima dell'apertura")
        if (c - a).days > MAX_SEASON_DAYS:
            raise ValueError("stagione troppo lunga")
        if not (TODAY.year - 1 <= a.year <= TODAY.year + 1) or c.year > TODAY.year + 2:
            raise ValueError("anno non plausibile")
        if c < TODAY - dt.timedelta(days=400):
            raise ValueError("periodo troppo vecchio")
        out.append({"apertura": a.isoformat(), "chiusura": c.isoformat()})
    return out


# ---------- main ----------

def hut_urls(hut: dict) -> list[str]:
    return [u for u in ([hut.get("url")] + list(hut.get("pagine") or [])) if u][:3]


def read_official(text: str, source: str) -> dict | None:
    """Legge un testo ufficiale di stato (servizio SAT): date, chiusure e stato dichiarato."""
    found, closed = find_ranges(text)
    entry: dict = {"metodo": source, "prova": clean_text(text, 300)}
    periods = [{"apertura": a, "chiusura": c} for a, c in sorted(found)]
    try:
        periods = validate_periods(periods) if 0 < len(periods) <= 3 else []
    except ValueError:
        periods = []
    chiusure = []
    for a, c in sorted(closed):
        try:
            chiusure += validate_periods([{"apertura": a, "chiusura": c}])
        except ValueError:
            pass
    state = declared_state(text)
    if not periods and not chiusure and not state:
        return None
    entry.update(stato="ok", periodi=periods)
    if chiusure:
        entry["chiusure"] = chiusure
    if state:
        entry["adesso"] = state[0]
    return entry


def download(hut: dict) -> tuple[list[str], bool]:
    """Scarica le pagine di un rifugio. Restituisce (testi, bloccato_da_robots).
    Se c'è un testo ufficiale di stato (SAT), è il primo e inizia con "UFFICIALE-SAT:"."""
    hid = str(hut.get("id") or "")
    texts, blocked = [], False
    official = sat_status(hut_urls(hut)[0]) if hut_urls(hut) else None
    if official:
        texts.append("UFFICIALE-SAT:" + official)
    for url in hut_urls(hut):
        try:
            if not allowed_by_robots(url):
                blocked = True
                continue
            texts.append(fetch_text(url))
        except Exception as err:  # noqa: BLE001 - un sito rotto non deve fermare gli altri
            log(f"[{hid}] download fallito {url}: {err}")
    return texts, blocked


def main() -> int:
    huts = load_json(HUTS_FILE, [])
    previous = load_json(OUT_FILE, {}).get("rifugi", {})
    cache = load_json(CACHE_FILE, {})

    results: dict[str, dict] = {}
    now = dt.datetime.now(dt.timezone.utc).replace(microsecond=0).isoformat()

    huts = [h for h in huts if str(h.get("id") or "").strip() and hut_urls(h)]
    log(f"Leggo {len(huts)} rifugi con {WORKERS} download in parallelo…")
    with ThreadPoolExecutor(max_workers=WORKERS) as pool:
        downloads = list(pool.map(download, huts))

    for hut, (texts, blocked) in zip(huts, downloads):
        hid = str(hut["id"]).strip()
        urls = hut_urls(hut)
        old = previous.get(hid)
        base = {"nome": clean_text(str(hut.get("nome", "")), 120), "url": urls[0], "osm": hut.get("osm")}

        official = texts[0][len("UFFICIALE-SAT:"):] if texts and texts[0].startswith("UFFICIALE-SAT:") else None
        if official:
            texts = texts[1:]
            entry = read_official(official, "sat")
            if entry:
                entry = {**base, **entry, "letto_il": now, "ultimo_controllo": now, "ultimo_controllo_esito": "letta",
                         "fonte_date": "servizio aperture SAT"}
                results[hid] = entry
                log(f"[{hid}] {entry['stato']} sat {entry.get('adesso', '')} {entry['periodi']}")
                continue

        full = "\n".join(texts)
        if not full:
            if old:
                results[hid] = {**old, **base, "ultimo_controllo": now, "ultimo_controllo_esito": "robots" if blocked else "errore"}
            else:
                results[hid] = {**base, "stato": "robots" if blocked else "errore", "periodi": [], "letto_il": now}
            continue

        text = relevant_text(full)
        digest = hashlib.sha256(text.encode("utf-8")).hexdigest()

        # 3. pagina invariata: tieni il risultato precedente
        if old and cache.get(hid) == digest and old.get("stato") in ("ok", "non_trovato", "da_leggere"):
            results[hid] = {**old, **base, "ultimo_controllo": now, "ultimo_controllo_esito": "invariata"}
            continue

        entry = {**base, "letto_il": now, "ultimo_controllo": now, "ultimo_controllo_esito": "letta"}
        # 4. regole
        rb = rule_based(text)
        state = declared_state(text)
        if rb:
            periods, prova = rb
            entry.update(stato="ok", metodo="regole", periodi=periods, prova=prova)
            _, closed = find_ranges(text)
            if closed:
                entry["chiusure"] = [{"apertura": a, "chiusura": c} for a, c in sorted(closed)]
            if state:
                entry["adesso"] = state[0]
        elif state:
            entry.update(stato="ok", metodo="regole", periodi=[], adesso=state[0], prova=state[1])
        elif not text.strip():
            entry.update(stato="non_trovato", metodo="regole", periodi=[])
        else:
            # ci sono righe su aperture/date, ma le regole non le capiscono con certezza
            entry.update(stato="da_leggere", metodo="regole", periodi=[])

        if entry["stato"] in ("ok", "non_trovato", "da_leggere"):
            cache[hid] = digest
        elif old and old.get("stato") == "ok":
            # niente di nuovo di affidabile: meglio il dato vecchio che nessun dato
            entry = {**old, **base, "ultimo_controllo": now, "ultimo_controllo_esito": entry["stato"]}
        results[hid] = entry
        log(f"[{hid}] {entry.get('stato')} {entry.get('metodo', '')} {entry.get('periodi')}")

    # 6. controllo anomalie
    # (un rifugio che passa a una fonte migliore, es. il servizio SAT, non conta come anomalia)
    known = [h for h, v in previous.items() if v.get("stato") == "ok"]
    changed = [h for h in known if h in results and results[h].get("periodi") != previous[h].get("periodi")
               and results[h].get("metodo") == previous[h].get("metodo")]
    if len(changed) >= ANOMALY_MIN and len(changed) > ANOMALY_SHARE * len(known):
        log(f"ANOMALIA: cambiati {len(changed)} rifugi su {len(known)} già noti. Non pubblico nulla.")
        log("Rifugi cambiati: " + ", ".join(changed[:30]))
        return 2

    save_json(OUT_FILE, {"generato": now, "rifugi": results})
    save_json(CACHE_FILE, cache)
    ok = sum(1 for v in results.values() if v.get("stato") == "ok")
    todo = sorted(h for h, v in results.items() if v.get("stato") == "da_leggere")
    log(f"Fatto: {ok}/{len(results)} rifugi con date.")
    if todo:
        log("Da controllare a mano (date presenti ma non lette): " + ", ".join(todo[:50]))
    return 0


if __name__ == "__main__":
    sys.exit(main())
