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

### Come si leggono le date

`scripts/update_hours.py` usa solo regole fisse, senza intelligenza artificiale:

- **Rifugi SAT (Trentino):** prima il servizio ufficiale della SAT con lo stato di ogni rifugio, lo stesso testo
  della pagina [Elenco rifugi e aperture](https://www.sat.tn.it/elenco-rifugi-e-aperture/)
  (es. "Attualmente chiuso. Riapertura per la stagione estiva 2027").
- **Pagine dei rifugi:** si tolgono i feed dei social (Instagram, Facebook) e i menu, poi si cercano gli intervalli
  di date ("dal 20 giugno al 20 settembre", "20/06 – 20/09/27"). Un intervallo preceduto da "chiuso" è una chiusura.
- **Frasi senza date** come "attualmente chiuso" o "chiuso per ristrutturazione": la mappa le usa solo per i giorni
  vicini alla lettura (il giro è settimanale).
- Se le date sono ambigue il rifugio resta "da verificare": meglio nessuna data che una data sbagliata.

Le frasi vere usate per provare le regole sono in `scripts/test_update_hours.py`
(`python3 scripts/test_update_hours.py`); il workflow settimanale le prova prima di leggere i siti.

### Portale rifugi CAI

La fonte principale dei rifugi CAI è il portale ufficiale [Unico Rifugi CAI](https://rifugi.cai.it), che ha un'API
pubblica. Ogni lunedì, prima di leggere le date, `scripts/seed_from_cai.py` scarica le strutture (solo le schede
cambiate, con pause) e scrive `data/cai-portale.json` con i soli dati pubblici: nome, posizione, quota, tipo
(rifugio custodito o incustodito, bivacco…), stato (in attività, momentaneamente chiuso…), sito e telefono del rifugio,
posti letto e invernali, animali ammessi, pagamento con carta. **I dati personali dei gestori presenti nelle schede
non vengono mai salvati.**

La mappa mostra queste strutture anche se OpenStreetMap non risponde; un rifugio OSM a meno di 300 m da una scheda
del portale è considerato lo stesso e ne prende solo gli orari OSM. I rifugi custoditi con un sito entrano
nell'elenco da cui si leggono le date (`"fonte": "cai"`). Il portale non pubblica le date di apertura.

### Rifugi dal libro CAI

`data/libro-cai.txt` contiene l'indice della *Guida ai Rifugi del CAI* (numero di pagina e nome, per regione).
A ogni modifica del file parte da sola l'Action "Importa rifugi dal libro CAI", che:

1. cerca ogni nome tra i rifugi OSM della stessa regione (tollera iniziali puntate, nomi di persona omessi,
   accenti e nomi tedeschi);
2. aggiunge a `data/rifugi.json` gli abbinamenti sicuri, anche senza sito, come `"manuale": true` con la pagina
   del libro: così in mappa contano come CAI anche se su OSM manca il gestore;
3. scrive tutti gli esiti in `data/libro-cai.json`: `sicuro`, `da_verificare` (con le alternative) o `non_trovato`;
4. legge subito le date dai siti trovati.

Per correggere un abbinamento o indicare il sito, aggiungi alla riga del libro `| node/123` (l'elemento OSM giusto)
e/o `| https://sito-del-rifugio.it`, poi salva: l'Action riparte.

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
- Schede dei rifugi CAI: Club Alpino Italiano, portale [Unico Rifugi CAI](https://rifugi.cai.it) (API pubblica;
  il portale non indica una licenza d'uso dei dati).
- Mappa: dati vettoriali [OpenFreeMap](https://openfreemap.org) / [OpenMapTiles](https://openmaptiles.org), rilievo e curve
  di livello da [Mapzen Terrain Tiles](https://github.com/tilezen/joerd/blob/master/docs/attribution.md) (AWS Open Data),
  stile topografico [OpenTopoMap](https://opentopomap.org) (CC-BY-SA).
- Caratteri Inter e Space Grotesk (SIL Open Font License 1.1), ospitati sul sito.
- [MapLibre GL JS](https://maplibre.org) e [maplibre-contour](https://github.com/onthegomap/maplibre-contour) (BSD-3-Clause), [opening_hours.js](https://github.com/opening-hours/opening_hours.js) (LGPL-3.0),
  [SunCalc](https://github.com/mourner/suncalc) (BSD-2-Clause).
