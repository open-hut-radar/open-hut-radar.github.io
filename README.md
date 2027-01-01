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

## Sviluppo

È un sito statico, senza build e senza server:

```sh
python3 -m http.server 8000
# poi apri http://localhost:8000
```

- `index.html`, `css/style.css`, `js/app.js`: il sito.
- `vendor/`: librerie incluse nel repository (Leaflet 1.9.4, opening_hours.js 3.17.0 con SunCalc).
  Le licenze sono in `vendor/licenses/`.

Viene pubblicato con GitHub Pages dal branch `main`.

## Crediti e licenze

- Dati © contributori OpenStreetMap, licenza [ODbL](https://www.openstreetmap.org/copyright).
- Mappe: OpenStreetMap e [OpenTopoMap](https://opentopomap.org) (CC-BY-SA).
- [Leaflet](https://leafletjs.com) (BSD-2-Clause), [opening_hours.js](https://github.com/opening-hours/opening_hours.js) (LGPL-3.0),
  [SunCalc](https://github.com/mourner/suncalc) (BSD-2-Clause).
