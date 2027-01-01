# Open Hut Radar

Trova i rifugi di montagna aperti **adesso** o **nel giorno della tua gita**.

👉 https://open-hut-radar.github.io

## Come funziona

- Sposta la mappa su una zona (o cerca un luogo, o usa "Vicino a me") e premi **Cerca rifugi in quest'area**.
- Il sito chiede a [OpenStreetMap](https://www.openstreetmap.org) (tramite l'API Overpass) i rifugi
  (`tourism=alpine_hut`) e i bivacchi (`tourism=wilderness_hut`) dell'area visibile.
- Gli orari nel tag `opening_hours` vengono interpretati con la libreria
  [opening_hours.js](https://github.com/opening-hours/opening_hours.js), festività incluse:
  - 🟢 **Aperto** nel momento scelto, con l'orario di chiusura;
  - ⚪ **Chiuso**, con la data della prossima apertura;
  - 🟠 **Orari non noti**: il rifugio non ha orari su OSM, oppure sono scritti in modo ambiguo.
- Con il campo **Quando** scegli un'altra data e ora. L'indirizzo della pagina contiene posizione e data,
  quindi puoi condividerlo.

Gli orari su OpenStreetMap possono essere incompleti o vecchi: **chiama sempre il rifugio prima di partire**.
Se trovi un orario sbagliato, correggilo su OSM con il link "Modifica su OSM": il sito migliora per tutti.

## Date lette dai siti dei rifugi

Molti rifugi non hanno orari su OpenStreetMap ma li scrivono sul proprio sito. Una GitHub Action
(`.github/workflows/aggiorna-aperture.yml`) ogni lunedì:

1. legge i siti elencati in `data/rifugi.json` (rispettando `robots.txt`, con pause tra le richieste);
2. prova a ricavare le date con regole fisse ("dal 20 giugno al 20 settembre", "15.06. - 30.09.");
3. solo se le regole non bastano e la pagina è cambiata, chiede a **Claude Code** di leggerle;
4. controlla i risultati e aggiorna `data/aperture.json`, che il sito mostra con la fonte e la data di lettura.

### Attivazione (una volta sola)

1. Sul tuo computer, con Claude Code installato: `claude setup-token`. Usa il tuo abbonamento Claude
   (Pro o superiore), non l'API a pagamento. Copia il token che stampa.
2. Nel repository: **Settings → Secrets and variables → Actions → New repository secret**,
   nome `CLAUDE_CODE_OAUTH_TOKEN`, valore il token.
3. Riempi l'elenco dei rifugi: **Actions → "Aggiungi rifugi da OpenStreetMap" → Run workflow**,
   indicando la zona (`sud,ovest,nord,est`). Puoi anche modificare `data/rifugi.json` a mano
   (per un rifugio puoi aggiungere `"pagine": ["https://.../orari"]` se le date sono in un'altra pagina).
4. Per un primo giro senza aspettare lunedì: **Actions → "Aggiorna aperture…" → Run workflow**.

Senza il segreto l'Action funziona lo stesso, ma usa solo le regole.
Facoltativo, in **Settings → Secrets and variables → Actions → Variables**: `MAX_LLM_CALLS` (limite di
pagine lette da Claude per giro, predefinito 40) e `CLAUDE_MODEL` (per esempio `haiku` per consumare
meno quota dell'abbonamento).

### Sicurezza

Il testo delle pagine web è trattato come ostile (possibili istruzioni nascoste, "prompt injection"):

- Claude gira **senza strumenti** (`--tools ""`), senza server MCP, in una cartella vuota, e può solo
  rispondere in un formato JSON fisso.
- Lo script gli passa un ambiente minimo: **il token GitHub non c'è**. Il checkout non conserva credenziali;
  il commit finale lo fa un passaggio separato.
- Ogni risposta viene validata: date reali e plausibili, stagione di al massimo 250 giorni, e una
  "frase di prova" che deve comparire davvero nella pagina. Altrimenti viene scartata.
- Se in un giro cambiano più del 30% dei rifugi già noti, l'Action si ferma senza pubblicare
  (e GitHub ti avvisa del fallimento).
- Il sito mostra i dati solo come testo, con il link alla pagina originale per verificarli.

Nei repository pubblici GitHub disattiva le Action programmate dopo 60 giorni senza attività:
se ricevi l'email di avviso, basta riattivarle dalla scheda Actions.

## Sviluppo

È un sito statico, senza build e senza server:

```sh
python3 -m http.server 8000
# poi apri http://localhost:8000
```

- `index.html`, `css/style.css`, `js/app.js`: il sito.
- `scripts/`: lettura dei siti (`update_hours.py`) e import da OSM (`seed_from_osm.py`), solo libreria standard di Python.
- `vendor/`: librerie incluse nel repository (Leaflet 1.9.4, opening_hours.js 3.17.0 con SunCalc).
  Le licenze sono in `vendor/licenses/`.

Viene pubblicato con GitHub Pages dal branch `main`.

## Crediti e licenze

- Dati © contributori OpenStreetMap, licenza [ODbL](https://www.openstreetmap.org/copyright).
- Mappe: OpenStreetMap e [OpenTopoMap](https://opentopomap.org) (CC-BY-SA).
- [Leaflet](https://leafletjs.com) (BSD-2-Clause), [opening_hours.js](https://github.com/opening-hours/opening_hours.js) (LGPL-3.0),
  [SunCalc](https://github.com/mourner/suncalc) (BSD-2-Clause).
