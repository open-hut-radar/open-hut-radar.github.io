# Open Hut Radar

Trova i rifugi di montagna aperti **adesso** o **nel giorno della tua gita**.

👉 https://open-hut-radar.github.io

## Come funziona

- Di base la mappa mostra solo rifugi e bivacchi **CAI** (SAT inclusa); togli "Solo CAI" per vedere anche gli altri.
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
(`.github/workflows/aggiorna-aperture.yml`) ogni lunedì, gratis:

1. legge i siti elencati in `data/rifugi.json` (rispettando `robots.txt`, con pause tra le richieste);
2. ricava le date con regole fisse ("dal 20 giugno al 20 settembre", "15.06. - 30.09.", anche in tedesco e inglese);
3. le valida (date reali, stagione di al massimo 250 giorni, anno plausibile) e aggiorna `data/aperture.json`,
   che il sito mostra con la frase originale, la data di lettura e il link per verificare.

Le pagine in cui ci sono date ma le regole non le capiscono con certezza finiscono nel log dell'Action
come "da controllare a mano". Se in un giro cambiano più del 30% dei rifugi già noti, l'Action si ferma
senza pubblicare (e GitHub ti avvisa).

### Attivazione

1. Riempi l'elenco dei rifugi CAI: **Actions → "Aggiorna elenco rifugi CAI da OpenStreetMap" → Run workflow**,
   con zona `IT` (tutta Italia) oppure un riquadro `sud,ovest,nord,est`. Sono considerati CAI i rifugi il cui
   gestore o proprietario su OSM contiene CAI, Club Alpino Italiano o SAT; le voci che non lo sono più vengono tolte
   (tranne quelle segnate `"manuale": true`). Puoi anche modificare `data/rifugi.json` a mano
   (per un rifugio puoi aggiungere `"pagine": ["https://.../orari"]` se le date sono in un'altra pagina).
2. Per un primo giro senza aspettare lunedì: **Actions → "Aggiorna aperture dai siti dei rifugi" → Run workflow**.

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
