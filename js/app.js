/* Open Hut Radar: i rifugi CAI aperti nel giorno o nel periodo della tua gita. */
(function () {
  'use strict';

  const OVERPASS_ENDPOINTS = [
    'https://overpass-api.de/api/interpreter',
    'https://overpass.kumi.systems/api/interpreter',
    'https://maps.mail.ru/osm/tools/overpass/api/interpreter',
  ];
  const NOMINATIM = 'https://nominatim.openstreetmap.org/search';
  const OSM_MIN_ZOOM = 10;          // sotto questo zoom non si chiedono a OSM i rifugi della zona
  const SAME_HUT_M = 300;           // un rifugio OSM così vicino a una scheda del portale è lo stesso
  const MAX_NIGHTS = 21;
  const LIST_LIMIT = 150;
  // Gestore o proprietario CAI (SAT = sezione trentina del CAI). Stessa regola di scripts/seed_from_osm.py.
  const CAI_RE = /(^|[^a-z])(cai|sat)([^a-z]|$)|club alpino italiano|alpinisti tridentini/i;
  const DEFAULT_VIEW = { lat: 46.53, lon: 11.85, zoom: 10 }; // Dolomiti
  const PORTAL_BIVOUAC = new Set(['Bivacco', "Punto d'appoggio"]);
  const PORTAL_CLOSED = new Set(['Momentaneamente chiuso', 'Cessazione affido', 'Chiuso', 'Immobile non agibile', 'In ristrutturazione', 'Rudere']);
  const COLORS = { open: '#15803D', closed: '#64748B', unknown: '#C2410C' };
  const STATUS_LABEL = { open: 'Aperto', closed: 'Chiuso', unknown: 'Da verificare' };
  const SOURCE_LABEL = { sito: 'dal sito del rifugio', osm: 'da OpenStreetMap', portale: 'dal portale CAI', none: '' };
  const ELE_MAX = 4600;

  const $ = (id) => document.getElementById(id);
  const els = {
    panel: $('panel'), sheetHandle: $('sheet-handle'), listView: $('list-view'), detail: $('detail-view'),
    list: $('list'), countTitle: $('count-title'), countSub: $('count-sub'), activeTags: $('active-tags'),
    toast: $('toast'), searchForm: $('search-form'), searchInput: $('search-input'),
    dateBtn: $('date-btn'), dateLabel: $('date-label'), dateSub: $('date-sub'),
    chipCai: $('chip-cai'), chipOpen: $('chip-open'), chipBiv: $('chip-biv'),
    filtersBtn: $('filters-btn'), filtersCount: $('filters-count'), filters: $('filters'),
    from: $('f-from'), to: $('f-to'), periodHint: $('period-hint'),
    eleMin: $('f-ele-min'), eleMax: $('f-ele-max'), eleOut: $('ele-out'),
    dist: $('f-dist'), sort: $('f-sort'), bedsOut: $('beds-out'), unknown: $('f-unknown'),
    locate: $('locate-btn'), styleSeg: $('style-seg'),
  };

  const DEFAULT_FILTERS = () => ({
    cai: true, onlyOpen: false, bivouacs: true,
    eleMin: 0, eleMax: ELE_MAX, km: null,
    sources: { sito: true, osm: true, portale: true, none: true },
    inverno: false, animali: false, carta: false, beds: 0, includeUnknown: true, sort: 'dist',
  });

  const state = {
    portal: [],           // rifugi del portale CAI, sempre presenti
    extra: new Map(),     // id -> rifugio da OSM o dall'elenco che il portale non copre
    from: null, to: null, // periodo scelto (giorni, ora locale); from null = oggi, adesso
    filters: DEFAULT_FILTERS(),
    userPos: null,        // [lon, lat]
    selected: null,
    country: 'it',
  };

  /* ---------- Mappa ---------- */
  const initial = readHash();
  if (initial.from) { state.from = initial.from; state.to = initial.to || null; }

  const map = new maplibregl.Map({
    container: 'map',
    style: OHRMapStyle.build(),
    center: [initial.lon, initial.lat],
    zoom: initial.zoom,
    maxPitch: 75,
    attributionControl: false,
    locale: {
      'AttributionControl.ToggleAttribution': 'Mostra i crediti',
      'ScrollZoomBlocker.CtrlMessage': 'Usa Ctrl + rotella per lo zoom',
      'ScrollZoomBlocker.CmdMessage': 'Usa ⌘ + rotella per lo zoom',
      'TouchPanBlocker.Message': 'Usa due dita per spostare la mappa',
    },
  });
  map.addControl(new maplibregl.AttributionControl({
    compact: true,
    customAttribution: 'Schede rifugi: <a href="https://rifugi.cai.it/" target="_blank" rel="noopener">portale rifugi CAI</a>',
  }), 'bottom-right');
  map.addControl(new maplibregl.ScaleControl({ unit: 'metric' }), 'bottom-left');
  map.dragRotate.disable();
  map.touchZoomRotate.disableRotation();

  const mapReady = new Promise((resolve) => map.on('load', resolve));
  // su computer il pannello copre la parte sinistra: la mappa centra i rifugi nello spazio libero
  function setPadding() {
    const wide = !window.matchMedia('(max-width: 760px)').matches;
    map.setPadding(wide ? { left: Math.min(412, window.innerWidth * 0.45), top: 70, right: 0, bottom: 0 } : { left: 0, top: 110, right: 0, bottom: 170 });
    if (!wide) document.querySelectorAll('.maplibregl-ctrl-attrib').forEach((a) => a.classList.remove('maplibregl-compact-show'));
  }
  window.addEventListener('resize', setPadding);
  mapReady.then(() => {
    setPadding();
    addHutImages();
    map.addSource('huts', { type: 'geojson', data: emptyFC(), cluster: true, clusterMaxZoom: 8, clusterRadius: 44 });
    map.addSource('me', { type: 'geojson', data: emptyFC() });
    map.addLayer({ id: 'clusters', type: 'circle', source: 'huts', filter: ['has', 'point_count'],
      paint: { 'circle-color': '#18221E', 'circle-opacity': 0.88, 'circle-stroke-color': '#FFFFFF', 'circle-stroke-width': 2,
        'circle-radius': ['step', ['get', 'point_count'], 16, 20, 20, 80, 26] } });
    map.addLayer({ id: 'cluster-count', type: 'symbol', source: 'huts', filter: ['has', 'point_count'],
      layout: { 'text-field': ['get', 'point_count_abbreviated'], 'text-font': ['Noto Sans Bold'], 'text-size': 13, 'text-allow-overlap': true },
      paint: { 'text-color': '#FFFFFF' } });
    map.addLayer({ id: 'hut-selected', type: 'circle', source: 'huts', filter: ['==', ['get', 'id'], ''],
      paint: { 'circle-radius': 25, 'circle-color': 'rgba(24,34,30,0.12)', 'circle-stroke-color': '#18221E', 'circle-stroke-width': 3 } });
    map.addLayer({ id: 'huts', type: 'symbol', source: 'huts', filter: ['!', ['has', 'point_count']],
      layout: {
        'icon-image': ['concat', ['get', 'kind'], '-', ['get', 'status']],
        'icon-size': ['interpolate', ['linear'], ['zoom'], 7, 0.55, 11, 0.8, 14, 1],
        'icon-allow-overlap': true, 'icon-ignore-placement': true,
        'symbol-sort-key': ['get', 'rank'],
        'text-field': ['step', ['zoom'], '', 11, ['get', 'short']],
        'text-font': ['Noto Sans Bold'], 'text-size': 12.5, 'text-anchor': 'left', 'text-offset': [1.6, 0],
        'text-optional': true, 'text-max-width': 12,
      },
      paint: { 'text-color': '#18221E', 'text-halo-color': 'rgba(255,255,255,0.96)', 'text-halo-width': 2.2 } });
    map.addLayer({ id: 'me', type: 'circle', source: 'me',
      paint: { 'circle-radius': 8, 'circle-color': '#2563EB', 'circle-stroke-color': '#FFFFFF', 'circle-stroke-width': 3 } });

    map.on('click', 'huts', (e) => { const f = e.features && e.features[0]; if (f) select(f.properties.id, false); });
    map.on('click', 'clusters', async (e) => {
      const f = e.features[0];
      const zoom = await map.getSource('huts').getClusterExpansionZoom(f.properties.cluster_id);
      map.easeTo({ center: f.geometry.coordinates, zoom });
    });
    for (const id of ['huts', 'clusters']) {
      map.on('mouseenter', id, () => { map.getCanvas().style.cursor = 'pointer'; });
      map.on('mouseleave', id, () => { map.getCanvas().style.cursor = ''; });
    }
  });

  // segnaposti: tondo per i rifugi, quadrato arrotondato per i bivacchi, colore dello stato
  function addHutImages() {
    const S = 2, size = 38 * S, o = 4 * S, r = size / 2;
    for (const kind of ['hut', 'bivouac']) {
      for (const status of Object.keys(COLORS)) {
        const c = document.createElement('canvas');
        c.width = c.height = size + 2 * o;
        const g = c.getContext('2d');
        g.shadowColor = 'rgba(24,34,30,.35)'; g.shadowBlur = 5 * S; g.shadowOffsetY = 1.5 * S;
        g.fillStyle = '#FFFFFF';
        g.beginPath(); g.roundRect(o, o, size, size, kind === 'bivouac' ? 12 * S : r); g.fill();
        g.shadowColor = 'transparent';
        g.fillStyle = COLORS[status];
        g.beginPath(); g.roundRect(o + 3 * S, o + 3 * S, size - 6 * S, size - 6 * S, kind === 'bivouac' ? 9 * S : r - 3 * S); g.fill();
        g.fillStyle = '#FFFFFF';
        g.save(); g.translate(o + r - 9 * S, o + r - 9.5 * S); g.scale(0.75 * S, 0.75 * S);
        g.fill(new Path2D(kind === 'bivouac' ? 'M3 20L12 5l9 15z' : 'M3 12L12 4l9 8v8h-6v-5H9v5H3z'));
        g.restore();
        map.addImage(kind + '-' + status, g.getImageData(0, 0, c.width, c.height), { pixelRatio: S });
      }
    }
  }

  map.on('moveend', () => { writeHash(); scheduleOsm(); render(); });

  /* ---------- Dati ---------- */
  const webData = new Map(); // "node/123" o "cai/123" -> date lette dal sito del rifugio

  const dataReady = Promise.all([
    getJson('data/cai-portale.json', { rifugi: [] }).then((d) => {
      for (const p of Array.isArray(d.rifugi) ? d.rifugi : []) {
        if (!p || !/^cai-\d+$/.test(String(p.id)) || !Number.isFinite(p.lat) || !Number.isFinite(p.lon)) continue;
        if (typeof p.nome !== 'string') continue;
        state.portal.push(portalHut(p));
      }
      portalGrid.build(state.portal);
    }),
    getJson('data/aperture.json', { rifugi: {} }).then((d) => {
      for (const e of Object.values(d.rifugi || {})) {
        if (!e || !e.osm || e.stato !== 'ok' || !Array.isArray(e.periodi)) continue;
        if (!Array.isArray(e.chiusure)) e.chiusure = [];
        if (e.adesso !== 'chiuso' && e.adesso !== 'aperto') delete e.adesso;
        if (e.periodi.length || e.chiusure.length || e.adesso) webData.set(e.osm, e);
      }
    }),
    getJson('data/rifugi.json', []),
  ]).then(([, , list]) => {
    // rifugi dell'elenco (OSM CAI e libro CAI): quelli che il portale non copre restano come voci proprie
    for (const h of Array.isArray(list) ? list : []) {
      if (!h || typeof h.osm !== 'string' || !/^(node|way|relation)\/\d+$/.test(h.osm)) continue;
      if (!Number.isFinite(h.lat) || !Number.isFinite(h.lon) || typeof h.nome !== 'string') continue;
      const [type, id] = h.osm.split('/');
      const tags = { tourism: 'alpine_hut', name: h.nome };
      if (typeof h.url === 'string' && h.url) tags.website = h.url;
      if (typeof h.gestore === 'string' && h.gestore) tags.operator = h.gestore;
      const hut = toHut({ type, id, lat: h.lat, lon: h.lon, tags });
      if (hut) { hut.cai = true; hut.listed = true; addExtra(hut); }
    }
  });

  function getJson(url, fallback) {
    return fetch(url, { cache: 'no-cache' }).then((r) => (r.ok ? r.json() : fallback)).catch(() => fallback);
  }

  // griglia di circa 1 km per trovare in fretta la scheda del portale più vicina
  const portalGrid = {
    cells: new Map(),
    build(list) {
      for (const p of list) {
        const k = Math.floor(p.lat * 100) + ':' + Math.floor(p.lon * 70);
        if (!this.cells.has(k)) this.cells.set(k, []);
        this.cells.get(k).push(p);
      }
    },
    nearest(lat, lon, maxM) {
      let best = null, bestD = maxM;
      const a = Math.floor(lat * 100), b = Math.floor(lon * 70);
      for (let i = -1; i <= 1; i++) for (let j = -1; j <= 1; j++) {
        for (const p of this.cells.get((a + i) + ':' + (b + j)) || []) {
          const d = distance(lat, lon, p.lat, p.lon);
          if (d < bestD) { best = p; bestD = d; }
        }
      }
      return best;
    },
  };

  function portalHut(p) {
    const tags = { name: p.nome };
    if (Number.isFinite(p.quota)) tags.ele = String(p.quota);
    if (typeof p.telefono === 'string') tags.phone = p.telefono;
    if (typeof p.sito === 'string') tags.website = p.sito;
    if (typeof p.sezione === 'string') tags.operator = 'CAI ' + p.sezione;
    return {
      id: p.id.replace('-', '/'), lat: p.lat, lon: p.lon, tags,
      kind: PORTAL_BIVOUAC.has(p.tipo) ? 'bivouac' : 'hut',
      cai: true, portal: p, osmId: null,
    };
  }

  function toHut(e) {
    const lat = e.lat ?? (e.center && e.center.lat);
    const lon = e.lon ?? (e.center && e.center.lon);
    if (lat == null || lon == null || !e.tags) return null;
    return {
      id: e.type + '/' + e.id, lat, lon, tags: e.tags,
      kind: e.tags.tourism === 'wilderness_hut' ? 'bivouac' : 'hut',
      cai: CAI_RE.test(e.tags.operator || '') || CAI_RE.test(e.tags.owner || ''),
    };
  }

  // un rifugio OSM vicino a una scheda del portale si unisce a quella, portando i suoi orari e il suo id
  function addExtra(hut) {
    const p = portalGrid.nearest(hut.lat, hut.lon, SAME_HUT_M);
    if (p) {
      if (!p.osmId || hut.kind === p.kind) {
        p.osmId = hut.id;
        if (hut.tags.opening_hours && !p.tags.opening_hours) { p.tags.opening_hours = hut.tags.opening_hours; p.oh = undefined; p.result = null; }
        if (!p.tags.website && hut.tags.website) p.tags.website = hut.tags.website;
        const mail = hut.tags.email || hut.tags['contact:email'];
        if (!p.tags.email && mail) p.tags.email = mail;
        if (hut.tags.description && !p.tags.description) p.tags.description = hut.tags.description;
      }
      return;
    }
    const old = state.extra.get(hut.id);
    if (old) {
      hut.cai = hut.cai || old.cai;
      hut.listed = old.listed;
      if (!hut.tags.website && old.tags.website) hut.tags.website = old.tags.website;
    }
    state.extra.set(hut.id, hut);
  }

  function allHuts() { return state.portal.concat([...state.extra.values()]); }

  /* ---------- Rifugi da OpenStreetMap per la zona visibile ---------- */
  let osmTimer = null, osmInflight = null, osmDone = [], osmWarned = false;
  function scheduleOsm() {
    clearTimeout(osmTimer);
    osmTimer = setTimeout(fetchOsm, 700);
  }
  async function fetchOsm() {
    if (map.getZoom() < OSM_MIN_ZOOM) return;
    const b = map.getBounds();
    const bb = [b.getSouth(), b.getWest(), b.getNorth(), b.getEast()];
    if (osmDone.some((d) => d[0] <= bb[0] && d[1] <= bb[1] && d[2] >= bb[2] && d[3] >= bb[3])) return;
    const pad = 0.15 * (bb[2] - bb[0]);
    const q = [bb[0] - pad, bb[1] - pad, bb[2] + pad, bb[3] + pad];
    const bbox = q.map((n) => n.toFixed(4)).join(',');
    const query = '[out:json][timeout:25];(nwr["tourism"="alpine_hut"](' + bbox + ');nwr["tourism"="wilderness_hut"](' + bbox + '););out center tags;';
    if (osmInflight) osmInflight.abort();
    const controller = new AbortController();
    osmInflight = controller;
    try {
      const data = await overpass(query, controller.signal);
      await dataReady;
      for (const e of data.elements || []) { const h = toHut(e); if (h) addExtra(h); }
      osmDone.push(q);
      if (osmDone.length > 30) osmDone.shift();
      refresh();
    } catch (err) {
      if (err.name === 'AbortError') return;
      console.warn(err);
      if (!state.filters.cai || !osmWarned) toast('OpenStreetMap non risponde: mostro i rifugi del portale CAI e del nostro elenco.');
      osmWarned = true;
    } finally {
      if (osmInflight === controller) osmInflight = null;
    }
  }

  async function overpass(query, signal) {
    let lastErr;
    for (const url of OVERPASS_ENDPOINTS) {
      try {
        const res = await fetch(url, { method: 'POST', body: new URLSearchParams({ data: query }), signal });
        if (!res.ok) throw new Error('HTTP ' + res.status + ' da ' + url);
        return await res.json();
      } catch (err) {
        if (err.name === 'AbortError') throw err;
        lastErr = err;
      }
    }
    throw lastErr;
  }

  /* ---------- Aperture ---------- */
  function hours(hut) {
    if (hut.oh !== undefined) return hut.oh;
    hut.oh = null; hut.ohError = false;
    const raw = hut.tags.opening_hours;
    if (raw) {
      try {
        hut.oh = new opening_hours(raw, { lat: hut.lat, lon: hut.lon, address: { country_code: state.country, state: '' } }, { mode: 0, locale: 'it' });
      } catch (err) { hut.ohError = true; }
    }
    return hut.oh;
  }

  function web(hut) { return webData.get(hut.id) || (hut.osmId && webData.get(hut.osmId)) || null; }

  const STATE_VALID_DAYS = 10; // "attualmente chiuso" vale solo per i giorni vicini alla lettura (il giro è settimanale)
  function webPeriods(w, key = 'periodi') {
    return w[key]
      .map((p) => ({ from: parseDay(p.apertura, false), to: parseDay(p.chiusura, true) }))
      .filter((p) => p.from && p.to)
      .sort((a, b) => a.from - b.from);
  }

  // stato in un istante: { status, text, source }
  function evaluate(hut, date, exact) {
    const p = hut.portal;
    if (p && PORTAL_CLOSED.has(p.stato)) return { status: 'closed', text: p.stato.toLowerCase(), source: 'portale' };
    const w = web(hut);
    const oh = hours(hut);
    if (w) {
      const shut = webPeriods(w, 'chiusure').find((x) => x.from <= date && date <= x.to);
      if (shut) return { status: 'closed', text: 'chiuso fino al ' + dayLabel(shut.to, date), source: 'sito' };
      const periods = webPeriods(w);
      const cur = periods.find((x) => x.from <= date && date <= x.to);
      if (cur) return { status: 'open', text: 'fino al ' + dayLabel(cur.to, date), source: 'sito' };
      const read = new Date(String(w.letto_il || ''));
      const near = !isNaN(read) && date >= new Date(read.getTime() - 864e5) && date <= new Date(read.getTime() + STATE_VALID_DAYS * 864e5);
      const next = periods.find((x) => x.from > date);
      if (w.adesso === 'chiuso' && near) return { status: 'closed', text: next ? 'apre il ' + dayLabel(next.from, date) : 'attualmente chiuso', source: 'sito' };
      if (w.adesso === 'aperto' && near) return { status: 'open', text: 'attualmente aperto', source: 'sito' };
      if (next) return { status: 'closed', text: 'apre il ' + dayLabel(next.from, date), source: 'sito' };
      if (!oh) return { status: 'unknown', text: periods.length ? 'stagione sul sito già finita, date nuove non ancora lette'
        : 'date non ancora pubblicate' + (w.prova ? ' · «' + w.prova + '»' : ''), source: 'sito' };
    }
    if (!oh) {
      if (p && hut.kind === 'bivouac') return { status: 'open', text: 'sempre accessibile', source: 'portale' };
      if (p && p.tipo === 'Rifugio incustodito') return { status: 'unknown', text: 'incustodito: chiedi alla sezione come accedere', source: 'portale' };
      if (hut.kind === 'bivouac') return { status: 'unknown', text: 'di solito sempre accessibile', source: 'none' };
      return { status: 'unknown', text: hut.ohError ? 'orari scritti in modo non leggibile' : 'date non pubblicate', source: 'none' };
    }
    try {
      const open = oh.getState(date), unknown = oh.getUnknown(date), comment = oh.getComment(date);
      const next = oh.getNextChange(date, new Date(date.getTime() + 366 * 864e5));
      if (unknown) return { status: 'unknown', text: comment || 'apertura da verificare', source: 'osm' };
      if (open) return { status: 'open', text: next ? 'chiude ' + formatWhen(next, date, exact) : 'aperto', source: 'osm', comment };
      return { status: 'closed', text: next ? 'apre ' + formatWhen(next, date, exact) : 'chiuso', source: 'osm', comment };
    } catch (err) {
      return { status: 'unknown', text: 'orari scritti in modo non leggibile', source: 'osm' };
    }
  }

  // stato nel periodo scelto: aperto solo se è aperto tutte le notti
  function evaluatePeriod(hut) {
    if (!state.from) return evaluate(hut, new Date(), true);
    const rs = periodDays().map((d) => evaluate(hut, d, false));
    const first = rs[0];
    if (rs.length === 1) return first;
    if (rs.every((r) => r.status === 'open')) {
      return { ...first, text: first.source === 'portale' ? first.text : 'tutte le ' + rs.length + ' notti' };
    }
    if (rs.some((r) => r.status === 'closed')) {
      const openN = rs.filter((r) => r.status === 'open').length;
      return openN ? { status: 'closed', text: 'aperto solo ' + openN + (openN === 1 ? ' notte' : ' notti') + ' su ' + rs.length, source: first.source }
        : rs.find((r) => r.status === 'closed');
    }
    return rs.find((r) => r.status === 'unknown');
  }

  function periodDays() {
    const out = [];
    const end = state.to && state.to > state.from ? state.to : null;
    const d = new Date(state.from); d.setHours(18, 0, 0, 0);
    do { out.push(new Date(d)); d.setDate(d.getDate() + 1); } while (end && d < end && out.length < MAX_NIGHTS);
    return out;
  }

  // mesi di apertura per la barra dell'anno: 12 valori veri o falsi, oppure null se non si sa
  function months(hut) {
    if (hut.months !== undefined) return hut.months;
    const year = (state.from || new Date()).getFullYear();
    let out = null;
    const p = hut.portal, w = web(hut);
    if (p && PORTAL_CLOSED.has(p.stato)) out = Array(12).fill(false);
    else if (w) {
      const ps = webPeriods(w);
      out = ps.length ? Array.from({ length: 12 }, (_, m) => ps.some((x) => x.from <= new Date(year, m + 1, 0, 23) && x.to >= new Date(year, m, 1))) : [];
      if (!out.some(Boolean)) out = null;
    } else if (hours(hut)) {
      try { out = Array.from({ length: 12 }, (_, m) => [5, 15, 25].some((d) => hut.oh.getState(new Date(year, m, d, 12)))); } catch (e) { out = null; }
    } else if (p && hut.kind === 'bivouac') out = Array(12).fill(true);
    hut.months = out;
    return out;
  }

  /* ---------- Filtri ---------- */
  function facts(hut) {
    const p = hut.portal || {};
    const t = hut.tags;
    return {
      ele: Number.isFinite(p.quota) ? p.quota : (t.ele && !isNaN(parseFloat(t.ele)) ? Math.round(parseFloat(t.ele)) : null),
      beds: Number.isFinite(p.posti) && p.posti > 0 ? p.posti : parseInt(t.beds || t.capacity, 10) || null,
      inverno: Number.isFinite(p.posti_invernali) ? p.posti_invernali > 0 : (t.winter_room === 'yes' ? true : t.winter_room === 'no' ? false : null),
      animali: typeof p.animali === 'boolean' ? p.animali : (t.dog === 'yes' ? true : t.dog === 'no' ? false : null),
      carta: typeof p.pos === 'boolean' ? p.pos : (/yes/.test(t['payment:credit_cards'] || t['payment:cards'] || '') ? true : null),
    };
  }

  function origin() {
    if (state.userPos) return state.userPos;
    const c = map.getCenter();
    return [c.lng, c.lat];
  }

  function passes(h) {
    const f = state.filters, x = h.facts;
    if (f.cai && !h.cai) return false;
    if (!f.bivouacs && h.kind === 'bivouac') return false;
    if (f.onlyOpen && h.result.status !== 'open') return false;
    if (!f.sources[h.result.source]) return false;
    if (f.eleMin > 0 || f.eleMax < ELE_MAX) {
      if (x.ele == null) { if (!f.includeUnknown) return false; } else if (x.ele < f.eleMin || x.ele > f.eleMax) return false;
    }
    for (const k of ['inverno', 'animali', 'carta']) {
      if (!f[k]) continue;
      if (x[k] === false) return false;
      if (x[k] == null && !f.includeUnknown) return false;
    }
    if (f.beds > 0) {
      if (x.beds == null) { if (!f.includeUnknown) return false; } else if (x.beds < f.beds) return false;
    }
    if (f.km && h.dist > f.km * 1000) return false;
    return true;
  }

  function activeFilterTags() {
    const f = state.filters, out = [];
    if (f.eleMin > 0 || f.eleMax < ELE_MAX) out.push('Quota ' + fmtInt(f.eleMin) + ' – ' + fmtInt(f.eleMax) + ' m');
    if (f.km) out.push('Entro ' + f.km + ' km');
    const on = Object.values(f.sources).filter(Boolean).length;
    if (on < 4) out.push('Fonti delle date: ' + on + ' su 4');
    if (f.inverno) out.push('Locale invernale');
    if (f.animali) out.push('Animali ammessi');
    if (f.carta) out.push('Pagamento con carta');
    if (f.beds > 0) out.push('Almeno ' + f.beds + ' posti');
    if (!f.includeUnknown) out.push('Solo dati certi');
    return out;
  }

  /* ---------- Disegno ---------- */
  function refresh() {
    for (const h of allHuts()) h.result = null;
    render();
  }

  function render() {
    const all = allHuts();
    if (!all.length) return;
    const o = origin();
    for (const h of all) {
      if (!h.result) { h.result = evaluatePeriod(h); h.facts = facts(h); }
      h.dist = distance(o[1], o[0], h.lat, h.lon);
    }
    const visible = all.filter(passes);
    if (map.getSource('huts')) {
      map.getSource('huts').setData({
        type: 'FeatureCollection',
        features: visible.map((h) => ({
          type: 'Feature', geometry: { type: 'Point', coordinates: [h.lon, h.lat] },
          properties: { id: h.id, status: h.result.status, kind: h.kind, short: shortName(h), rank: rank(h) },
        })),
      });
      map.setFilter('hut-selected', ['==', ['get', 'id'], state.selected || '']);
    }
    const b = map.getBounds();
    const inView = visible.filter((h) => b.contains([h.lon, h.lat]));
    const sorters = {
      dist: (a, c) => rank(a) - rank(c) || a.dist - c.dist,
      ele: (a, c) => (c.facts.ele ?? -1) - (a.facts.ele ?? -1),
      name: (a, c) => displayName(a).localeCompare(displayName(c), 'it'),
    };
    inView.sort(sorters[state.filters.sort] || sorters.dist);
    const inArea = all.filter((h) => b.contains([h.lon, h.lat]) && (!state.filters.cai || h.cai)).length;
    renderHeader(inView, inArea);
    renderList(inView);
    renderChips();
  }

  function renderHeader(inView, inArea) {
    const open = inView.filter((h) => h.result.status === 'open').length;
    const what = state.filters.bivouacs ? 'rifugi e bivacchi' : 'rifugi';
    els.countTitle.textContent = open ? open + (open === 1 ? ' aperto' : ' aperti') : inView.length + ' ' + what;
    const when = !state.from ? 'adesso' : state.to && state.to > state.from
      ? 'tutte le notti ' + rangeLabel(state.from, state.to) : fmtDayLong.format(state.from);
    const excluded = inArea - inView.length;
    els.countSub.textContent = when + ' · su ' + inView.length + ' ' + what + ' in quest\'area' +
      (excluded > 0 ? ' · ' + excluded + ' esclusi dai filtri' : '');
    const tags = activeFilterTags();
    const sortName = { dist: 'stato e distanza', ele: 'quota', name: 'nome' }[state.filters.sort];
    els.activeTags.innerHTML = tags.map((t) => '<span class="tag">' + esc(t) + '</span>').join('') +
      '<span class="tag tag--plain">Ordina: ' + sortName + '</span>';
    const n = tags.length + (state.from ? 1 : 0);
    els.filtersCount.hidden = !n;
    els.filtersCount.textContent = n;
  }

  function renderList(huts) {
    if (!huts.length) {
      els.list.innerHTML = '<li class="empty">Nessun rifugio corrisponde ai filtri in quest\'area. Sposta la mappa o allarga i filtri.</li>';
      return;
    }
    const more = huts.length - LIST_LIMIT;
    els.list.innerHTML = huts.slice(0, LIST_LIMIT).map((h) => {
      const r = h.result;
      return '<li><button type="button" class="card' + (h.id === state.selected ? ' is-active' : '') + '" data-id="' + esc(h.id) + '">' +
        '<span class="card-top"><span class="card-name">' + esc(displayName(h)) + '</span>' +
        '<span class="card-dist">' + formatDistance(h.dist) + '</span></span>' +
        '<span class="card-meta">' + esc(metaLine(h)) + '</span>' +
        '<span class="card-status"><span class="pill ' + r.status + '">' + STATUS_LABEL[r.status] + '</span>' +
        '<span class="card-detail">' + esc(r.text) + '</span></span>' +
        monthsBar(h) +
        '</button></li>';
    }).join('') + (more > 0 ? '<li class="empty">E altri ' + more + ': avvicinati per vederli tutti.</li>' : '');
  }

  function monthsBar(h) {
    const m = months(h);
    if (!m) return '';
    return '<span class="months" role="img" aria-label="' + esc(monthsText(m)) + '">' +
      m.map((v) => '<i' + (v ? ' class="on"' : '') + '></i>').join('') + '</span>' +
      '<span class="months-legend" aria-hidden="true"><span>GEN</span><span>APR</span><span>LUG</span><span>OTT</span><span>DIC</span></span>';
  }
  function monthsText(m) {
    if (m.every(Boolean)) return 'Aperto tutto l\'anno';
    if (!m.some(Boolean)) return 'Chiuso tutto l\'anno';
    const names = ['gennaio', 'febbraio', 'marzo', 'aprile', 'maggio', 'giugno', 'luglio', 'agosto', 'settembre', 'ottobre', 'novembre', 'dicembre'];
    return 'Aperto in: ' + names.filter((_, i) => m[i]).join(', ');
  }

  function metaLine(h) {
    const x = h.facts;
    return [kindLabel(h), x.ele != null ? fmtInt(x.ele) + ' m' : null, x.beds ? x.beds + ' posti' : null, h.tags.operator || null]
      .filter(Boolean).join(' · ');
  }

  function renderChips() {
    const f = state.filters;
    els.chipCai.setAttribute('aria-pressed', String(f.cai));
    els.chipOpen.setAttribute('aria-pressed', String(f.onlyOpen));
    els.chipBiv.setAttribute('aria-pressed', String(f.bivouacs));
    if (!state.from) { els.dateLabel.textContent = 'Oggi'; els.dateSub.textContent = ''; }
    else if (!state.to || state.to <= state.from) { els.dateLabel.textContent = cap(fmtDayLong.format(state.from)); els.dateSub.textContent = ''; }
    else {
      els.dateLabel.textContent = rangeLabel(state.from, state.to);
      const n = nights(state.from, state.to);
      els.dateSub.textContent = '· ' + n + (n === 1 ? ' notte' : ' notti');
    }
  }

  /* ---------- Scheda del rifugio ---------- */
  function select(id, fly) {
    const h = allHuts().find((x) => x.id === id);
    if (!h) return;
    state.selected = id;
    if (fly) map.flyTo({ center: [h.lon, h.lat], zoom: Math.max(map.getZoom(), 13), speed: 1.4 });
    render();
    showDetail(h);
    openSheet(true);
  }

  function closeDetail() {
    const id = state.selected;
    state.selected = null;
    els.detail.hidden = true;
    els.detail.innerHTML = '';
    els.listView.hidden = false;
    render();
    const card = id && els.list.querySelector('.card[data-id="' + CSS.escape(id) + '"]');
    if (card) card.focus();
  }

  function showDetail(h) {
    const t = h.tags, r = h.result, x = h.facts, p = h.portal;
    const phone = (t.phone || t['contact:phone'] || '').split(';')[0].trim();
    const site = safeUrl(t.website || t['contact:website'] || t.url);
    const email = (t.email || t['contact:email'] || '').split(';')[0].trim();
    const osmRef = p ? h.osmId : h.id;
    const when = !state.from ? 'adesso' : state.to && state.to > state.from ? rangeLabel(state.from, state.to) : fmtDayLong.format(state.from);
    const kicker = [kindLabel(h), p && p.sezione ? 'CAI ' + p.sezione : (t.operator || '')].filter(Boolean).join(' · ');
    const rows = [
      ['Quota', x.ele != null ? fmtInt(x.ele) + ' m' : null],
      ['Posti letto', x.beds ? String(x.beds) : null],
      ['Locale invernale', p && Number.isFinite(p.posti_invernali) ? (p.posti_invernali > 0 ? p.posti_invernali + ' posti' : 'no') : yesNo(x.inverno)],
      ['Animali', yesNo(x.animali, 'ammessi', 'non ammessi')],
      ['Pagamento con carta', yesNo(x.carta, 'sì', null)],
      ['Dove', p ? [p.localita, p.comune, p.valle].filter(Boolean).join(' · ') : null],
      ['Stato sul portale', p ? p.stato : null],
    ].filter(([, v]) => v);

    els.detail.innerHTML =
      '<button type="button" class="back" id="detail-back"><svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true"><path d="M15 5l-7 7 7 7" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/></svg>Elenco</button>' +
      '<div class="detail-head">' +
        (kicker ? '<span class="kicker">' + esc(kicker) + '</span>' : '') +
        '<h2>' + esc(displayName(h)) + '</h2>' +
        '<span class="muted">' + esc([x.ele != null ? fmtInt(x.ele) + ' m' : null, x.beds ? x.beds + ' posti letto' : null,
          state.userPos ? formatDistance(h.dist) + ' da te' : null].filter(Boolean).join(' · ')) + '</span>' +
      '</div>' +
      '<div class="status-box">' +
        '<div class="status-line"><span class="pill ' + r.status + '">' + STATUS_LABEL[r.status] + '</span><span>' + esc(when) + '</span></div>' +
        '<div class="status-text">' + esc(cap(r.text)) + (SOURCE_LABEL[r.source] ? ' <span class="muted">· ' + esc(SOURCE_LABEL[r.source]) + '</span>' : '') + '</div>' +
        monthsBar(h) +
        (r.comment ? '<div class="muted">' + esc(r.comment) + '</div>' : '') +
        webHtml(web(h)) +
        (t.opening_hours ? '<div class="osm-hours"><span class="muted">Orari su OpenStreetMap</span><code>' + esc(t.opening_hours) + '</code></div>' : '') +
      '</div>' +
      '<div class="actions">' +
        (phone ? '<a class="btn primary" href="tel:' + esc(phone.replace(/[^\d+]/g, '')) + '">Chiama</a>' : '') +
        '<a class="btn" href="https://www.openstreetmap.org/directions?to=' + h.lat + '%2C' + h.lon + '" target="_blank" rel="noopener">Percorso</a>' +
        (site ? '<a class="btn" href="' + esc(site) + '" target="_blank" rel="noopener">Sito</a>' : '') +
        (email && /^[^\s@<>"]+@[^\s@<>"]+\.[a-z]{2,}$/i.test(email) ? '<a class="btn" href="mailto:' + esc(email) + '">Email</a>' : '') +
      '</div>' +
      '<p class="call-note">' + (phone ? 'Telefona prima di partire: ' + esc(phone) : 'Verifica sempre con il rifugio o con la sezione prima di partire.') + '</p>' +
      (rows.length ? '<dl class="facts">' + rows.map(([k, v]) => '<div><dt>' + esc(k) + '</dt><dd>' + esc(v) + '</dd></div>').join('') + '</dl>' : '') +
      (t.description ? '<p class="desc">' + esc(t.description) + '</p>' : '') +
      '<p class="src">' +
        (p ? 'Scheda dal <a href="https://rifugi.cai.it/" target="_blank" rel="noopener">portale rifugi CAI</a>' +
          (parseDay(String(p.aggiornato || '').slice(0, 10)) ? ', aggiornata il ' + esc(fmtDayYear.format(parseDay(String(p.aggiornato).slice(0, 10)))) : '') + '. ' : '') +
        (osmRef ? '<a href="https://www.openstreetmap.org/' + esc(osmRef) + '" target="_blank" rel="noopener">Modifica su OpenStreetMap</a>' : '') +
      '</p>';
    els.listView.hidden = true;
    els.detail.hidden = false;
    els.panel.scrollTop = 0;
    els.detail.scrollTop = 0;
    $('detail-back').addEventListener('click', closeDetail);
    $('detail-back').focus({ preventScroll: true });
  }

  function webHtml(w) {
    if (!w) return '';
    const fmt = (iso) => { const d = parseDay(iso, false); return d ? fmtDayYear.format(d) : ''; };
    const periods = w.periodi.map((p) => 'aperto ' + esc(fmt(p.apertura)) + ' – ' + esc(fmt(p.chiusura)))
      .concat(w.chiusure.map((p) => 'chiuso ' + esc(fmt(p.apertura)) + ' – ' + esc(fmt(p.chiusura))))
      .concat(w.adesso ? ['al momento della lettura: ' + (w.adesso === 'chiuso' ? 'chiuso' : 'aperto')] : []).join('<br>');
    const read = parseDay(String(w.letto_il || '').slice(0, 10), false);
    const url = safeUrl(w.url);
    const who = w.metodo === 'sat' ? 'Dall\'elenco aperture della SAT' : 'Dal sito del rifugio';
    return '<div class="web">' +
      '<div><strong>' + who + '</strong>' + (read ? ', letto il ' + esc(fmtDayYear.format(read)) : '') + ':</div>' +
      '<div>' + periods + '</div>' +
      (w.prova ? '<blockquote>“' + esc(w.prova) + '”</blockquote>' : '') +
      (url ? '<a href="' + esc(url) + '" target="_blank" rel="noopener">Verifica sul sito</a>' : '') +
      '</div>';
  }

  /* ---------- Comandi ---------- */
  els.list.addEventListener('click', (e) => {
    const b = e.target.closest('.card');
    if (b) select(b.dataset.id, true);
  });

  els.chipCai.addEventListener('click', () => { state.filters.cai = !state.filters.cai; render(); });
  els.chipOpen.addEventListener('click', () => { state.filters.onlyOpen = !state.filters.onlyOpen; render(); });
  els.chipBiv.addEventListener('click', () => { state.filters.bivouacs = !state.filters.bivouacs; render(); });

  $('zoom-in').addEventListener('click', () => map.zoomIn());
  $('zoom-out').addEventListener('click', () => map.zoomOut());

  els.styleSeg.addEventListener('click', (e) => {
    const b = e.target.closest('[data-style]');
    if (b) setMapStyle(b.dataset.style);
  });
  function setMapStyle(s) {
    for (const b of els.styleSeg.querySelectorAll('[data-style]')) b.setAttribute('aria-checked', String(b.dataset.style === s));
    mapReady.then(() => {
      const topo = s === 'topo';
      map.setLayoutProperty('topo', 'visibility', topo ? 'visible' : 'none');
      for (const id of ['hillshade', 'contours', 'contour-labels']) if (map.getLayer(id)) map.setLayoutProperty(id, 'visibility', topo ? 'none' : 'visible');
      if (s === '3d') {
        map.setTerrain({ source: 'terrain', exaggeration: 1.3 });
        map.dragRotate.enable(); map.touchZoomRotate.enableRotation();
        map.easeTo({ pitch: 62, duration: 800 });
        toast('Vista 3D: trascina con il tasto destro o con due dita per ruotare.');
      } else {
        map.setTerrain(null);
        map.dragRotate.disable(); map.touchZoomRotate.disableRotation();
        map.easeTo({ pitch: 0, bearing: 0, duration: 600 });
      }
    });
  }

  els.locate.addEventListener('click', () => {
    if (!navigator.geolocation) { toast('Il tuo browser non permette di rilevare la posizione.'); return; }
    toast('Cerco la tua posizione…');
    navigator.geolocation.getCurrentPosition((pos) => {
      state.userPos = [pos.coords.longitude, pos.coords.latitude];
      mapReady.then(() => map.getSource('me').setData({ type: 'FeatureCollection', features: [{ type: 'Feature', geometry: { type: 'Point', coordinates: state.userPos }, properties: {} }] }));
      map.flyTo({ center: state.userPos, zoom: Math.max(map.getZoom(), 11) });
      hideToast();
    }, () => toast('Non riesco a rilevare la posizione. Controlla i permessi del browser.'),
    { enableHighAccuracy: false, timeout: 10000, maximumAge: 300000 });
  });

  els.searchForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    const q = els.searchInput.value.trim();
    if (!q) return;
    await dataReady;
    const words = norm(q).split(' ').filter((w) => w.length > 1 && !['rifugio', 'rif', 'bivacco', 'biv', 'capanna'].includes(w));
    const hits = words.length ? allHuts().filter((h) => {
      const n = norm(displayName(h) + ' ' + (h.portal && h.portal.nome_portale ? h.portal.nome_portale : ''));
      return words.every((w) => n.split(' ').some((x) => x.startsWith(w)));
    }) : [];
    if (hits.length) {
      const o = origin();
      hits.sort((a, b) => distance(o[1], o[0], a.lat, a.lon) - distance(o[1], o[0], b.lat, b.lon));
      select(hits[0].id, true);
      if (hits.length > 1) toast(hits.length + ' rifugi corrispondono: ti mostro il più vicino.');
      return;
    }
    try {
      const url = NOMINATIM + '?' + new URLSearchParams({ q, format: 'jsonv2', limit: '1', 'accept-language': 'it', countrycodes: 'it,ch,at,fr,si,sm,va' });
      const res = await fetch(url);
      const [place] = await res.json();
      if (!place) { toast('Nessun rifugio o luogo trovato per “' + q + '”.'); return; }
      const bb = place.boundingbox.map(Number);
      map.fitBounds([[bb[2], bb[0]], [bb[3], bb[1]]], { maxZoom: 13, padding: 60 });
    } catch (err) {
      console.error(err);
      toast('Ricerca dei luoghi non disponibile al momento.');
    }
  });

  /* ----- pannello dei filtri ----- */
  let lastFocus = null;
  function openFilters(focusPeriod) {
    lastFocus = document.activeElement;
    syncFilterForm();
    els.filters.hidden = false;
    document.body.classList.add('filters-open');
    (focusPeriod ? els.from : els.filters.querySelector('.filters-head .ctl')).focus();
  }
  function closeFilters() {
    els.filters.hidden = true;
    document.body.classList.remove('filters-open');
    if (lastFocus) lastFocus.focus();
  }
  els.filtersBtn.addEventListener('click', () => openFilters(false));
  els.dateBtn.addEventListener('click', () => openFilters(true));
  els.filters.addEventListener('click', (e) => { if (e.target.closest('[data-close]')) closeFilters(); });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !els.filters.hidden) closeFilters();
    else if (e.key === 'Escape' && state.selected) closeDetail();
    else if (e.key === 'Tab' && !els.filters.hidden) {
      const f = [...els.filters.querySelectorAll('button, input, [tabindex="0"]')].filter((x) => x.offsetParent);
      if (!f.length) return;
      if (e.shiftKey && document.activeElement === f[0]) { f[f.length - 1].focus(); e.preventDefault(); }
      else if (!e.shiftKey && document.activeElement === f[f.length - 1]) { f[0].focus(); e.preventDefault(); }
    }
  });

  function syncFilterForm() {
    const f = state.filters;
    els.from.value = isoDay(state.from || new Date());
    els.to.value = state.to ? isoDay(state.to) : '';
    els.from.min = isoDay(new Date());
    els.eleMin.value = f.eleMin; els.eleMax.value = f.eleMax;
    setRadio(els.dist, (b) => (b.dataset.km ? +b.dataset.km : null) === f.km);
    setRadio(els.sort, (b) => b.dataset.sort === f.sort);
    for (const c of els.filters.querySelectorAll('[data-src]')) c.checked = f.sources[c.dataset.src];
    for (const b of els.filters.querySelectorAll('[data-svc]')) b.setAttribute('aria-pressed', String(f[b.dataset.svc]));
    els.bedsOut.textContent = f.beds;
    els.unknown.checked = f.includeUnknown;
    updateEleOut(); updatePeriodHint();
    $('dist-hint').textContent = state.userPos ? 'Distanza in linea d\'aria da te.'
      : 'Distanza in linea d\'aria dal centro della mappa. Premi “Vicino a me” per misurarla da te.';
  }
  function setRadio(group, pick) {
    for (const b of group.querySelectorAll('[role=radio]')) {
      const on = pick(b);
      b.setAttribute('aria-checked', String(on));
      b.tabIndex = on ? 0 : -1;
    }
  }

  function applyPeriod() {
    const from = parseDay(els.from.value, false);
    let to = parseDay(els.to.value, false);
    const today = new Date(); today.setHours(0, 0, 0, 0);
    if (!from || (+from === +today && !to)) { state.from = null; state.to = null; }
    else {
      if (to && to <= from) to = null;
      if (to && nights(from, to) > MAX_NIGHTS) { to = new Date(from); to.setDate(to.getDate() + MAX_NIGHTS); els.to.value = isoDay(to); }
      state.from = from; state.to = to;
    }
    for (const h of allHuts()) h.months = undefined;
    updatePeriodHint();
    writeHash();
    refresh();
  }
  function updatePeriodHint() {
    const from = parseDay(els.from.value, false), to = parseDay(els.to.value, false);
    if (from && to && to > from) {
      const n = Math.min(nights(from, to), MAX_NIGHTS);
      els.periodHint.textContent = n === 1 ? 'Aperto vuol dire aperto la notte del ' + fmtDay.format(from) + '.'
        : 'Aperto vuol dire aperto tutte e ' + n + ' le notti del soggiorno.';
    } else els.periodHint.textContent = 'Un solo giorno: lascia vuota la partenza.';
    els.to.min = els.from.value;
  }
  els.from.addEventListener('change', applyPeriod);
  els.to.addEventListener('change', applyPeriod);
  els.filters.querySelector('.quick').addEventListener('click', (e) => {
    const b = e.target.closest('[data-quick]');
    if (!b) return;
    const d = new Date(); d.setHours(0, 0, 0, 0);
    if (b.dataset.quick === 'oggi') { els.from.value = isoDay(d); els.to.value = ''; }
    else if (b.dataset.quick === 'domani') { d.setDate(d.getDate() + 1); els.from.value = isoDay(d); els.to.value = ''; }
    else {
      // sabato e domenica di questa settimana (di domenica: solo oggi)
      const day = d.getDay();
      const sat = new Date(d); sat.setDate(d.getDate() + (day === 0 ? 0 : 6 - day));
      const end = new Date(sat); end.setDate(sat.getDate() + (day === 0 ? 1 : 2));
      els.from.value = isoDay(sat); els.to.value = isoDay(end);
    }
    applyPeriod();
  });

  function updateEleOut() {
    els.eleOut.textContent = fmtInt(+els.eleMin.value) + ' – ' + fmtInt(+els.eleMax.value) + ' m';
    $('ele-range').style.setProperty('--a', (+els.eleMin.value / ELE_MAX * 100) + '%');
    $('ele-range').style.setProperty('--b', (+els.eleMax.value / ELE_MAX * 100) + '%');
  }
  for (const el of [els.eleMin, els.eleMax]) {
    el.addEventListener('input', () => {
      if (+els.eleMin.value > +els.eleMax.value) { if (el === els.eleMin) els.eleMax.value = els.eleMin.value; else els.eleMin.value = els.eleMax.value; }
      state.filters.eleMin = +els.eleMin.value; state.filters.eleMax = +els.eleMax.value;
      updateEleOut(); render();
    });
  }
  els.dist.addEventListener('click', (e) => {
    const b = e.target.closest('[data-km]');
    if (!b) return;
    state.filters.km = b.dataset.km ? +b.dataset.km : null;
    setRadio(els.dist, (x) => x === b);
    render();
  });
  els.sort.addEventListener('click', (e) => {
    const b = e.target.closest('[data-sort]');
    if (!b) return;
    state.filters.sort = b.dataset.sort;
    setRadio(els.sort, (x) => x === b);
    render();
  });
  for (const c of els.filters.querySelectorAll('[data-src]')) c.addEventListener('change', () => { state.filters.sources[c.dataset.src] = c.checked; render(); });
  for (const b of els.filters.querySelectorAll('[data-svc]')) {
    b.addEventListener('click', () => {
      const k = b.dataset.svc; state.filters[k] = !state.filters[k];
      b.setAttribute('aria-pressed', String(state.filters[k])); render();
    });
  }
  $('beds-minus').addEventListener('click', () => { state.filters.beds = Math.max(0, state.filters.beds - 5); els.bedsOut.textContent = state.filters.beds; render(); });
  $('beds-plus').addEventListener('click', () => { state.filters.beds = Math.min(200, state.filters.beds + 5); els.bedsOut.textContent = state.filters.beds; render(); });
  els.unknown.addEventListener('change', () => { state.filters.includeUnknown = els.unknown.checked; render(); });
  $('filters-reset').addEventListener('click', () => {
    const f = state.filters;
    state.filters = { ...DEFAULT_FILTERS(), cai: f.cai, onlyOpen: f.onlyOpen, bivouacs: f.bivouacs };
    state.from = null; state.to = null;
    for (const h of allHuts()) h.months = undefined;
    syncFilterForm(); writeHash(); refresh();
  });
  for (const seg of [els.dist, els.sort, els.styleSeg]) {
    seg.addEventListener('keydown', (e) => {
      if (!['ArrowLeft', 'ArrowRight'].includes(e.key)) return;
      const bs = [...seg.querySelectorAll('[role=radio]')];
      const i = bs.indexOf(document.activeElement);
      if (i < 0) return;
      const n = bs[(i + (e.key === 'ArrowRight' ? 1 : bs.length - 1)) % bs.length];
      n.focus(); n.click(); e.preventDefault();
    });
  }
  setRadio(els.styleSeg, (b) => b.dataset.style === 'rilievo');

  /* ----- foglio dell'elenco su telefono ----- */
  const phone = window.matchMedia('(max-width: 760px)');
  function openSheet(open) {
    if (!phone.matches) return;
    els.panel.classList.toggle('is-open', open);
    els.sheetHandle.setAttribute('aria-expanded', String(open));
  }
  els.sheetHandle.addEventListener('click', () => openSheet(!els.panel.classList.contains('is-open')));

  /* ---------- Utilità ---------- */
  let toastTimer;
  function toast(msg) {
    els.toast.textContent = msg;
    els.toast.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(hideToast, 5000);
  }
  function hideToast() { els.toast.hidden = true; }

  function esc(s) {
    return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }
  function safeUrl(u) {
    if (!u) return null;
    u = String(u).split(';')[0].trim();
    if (!/^https?:\/\//i.test(u)) { if (/^[a-z][a-z0-9+.-]*:/i.test(u)) return null; u = 'https://' + u; }
    try { const p = new URL(u); return /^https?:$/.test(p.protocol) ? p.href : null; } catch { return null; }
  }
  function norm(s) { return String(s).normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim(); }
  function emptyFC() { return { type: 'FeatureCollection', features: [] }; }
  function cap(s) { return s ? s[0].toUpperCase() + s.slice(1) : s; }
  function yesNo(v, yes = 'sì', no = 'no') { return v === true ? yes : v === false ? no : null; }
  function rank(h) { return { open: 0, unknown: 1, closed: 2 }[h.result.status]; }
  function kindLabel(h) { return h.portal && h.portal.tipo ? h.portal.tipo : h.kind === 'bivouac' ? 'Bivacco' : 'Rifugio'; }
  function displayName(h) { return h.tags.name || (h.kind === 'bivouac' ? 'Bivacco senza nome' : 'Rifugio senza nome'); }
  function shortName(h) {
    const n = displayName(h).replace(/^(rifugio|rif\.|bivacco|biv\.|capanna|baita)\s+/i, '');
    return n.length > 26 ? n.slice(0, 24) + '…' : n;
  }
  function distance(lat1, lon1, lat2, lon2) {
    const r = Math.PI / 180, k = Math.cos(((lat1 + lat2) / 2) * r);
    return 6371000 * Math.hypot((lat2 - lat1) * r, (lon2 - lon1) * r * k);
  }
  function formatDistance(m) {
    return m < 1000 ? Math.round(m / 10) * 10 + ' m' : (m / 1000).toFixed(m < 10000 ? 1 : 0).replace('.', ',') + ' km';
  }
  function parseDay(iso, endOfDay) {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(iso));
    if (!m) return null;
    return endOfDay ? new Date(+m[1], +m[2] - 1, +m[3], 23, 59, 59) : new Date(+m[1], +m[2] - 1, +m[3]);
  }
  function isoDay(d) { const p = (n) => String(n).padStart(2, '0'); return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()); }
  function nights(a, b) { return Math.round((b - a) / 864e5); }

  const fmtNum = new Intl.NumberFormat('it-IT', { useGrouping: 'always' });
  function fmtInt(n) { return fmtNum.format(n); }
  const fmtTime = new Intl.DateTimeFormat('it-IT', { hour: '2-digit', minute: '2-digit' });
  const fmtDay = new Intl.DateTimeFormat('it-IT', { day: 'numeric', month: 'short' });
  const fmtDayYear = new Intl.DateTimeFormat('it-IT', { day: 'numeric', month: 'short', year: 'numeric' });
  const fmtDayLong = new Intl.DateTimeFormat('it-IT', { weekday: 'short', day: 'numeric', month: 'short' });
  function sameDay(a, b) { return a.toDateString() === b.toDateString(); }
  function formatWhen(d, ref, exact) {
    if (exact && sameDay(d, ref)) return 'alle ' + fmtTime.format(d);
    const tomorrow = new Date(ref); tomorrow.setDate(ref.getDate() + 1);
    if (exact && sameDay(d, tomorrow)) return 'domani alle ' + fmtTime.format(d);
    return 'il ' + dayLabel(d, ref);
  }
  function dayLabel(d, ref) { return (d.getFullYear() === ref.getFullYear() ? fmtDay : fmtDayYear).format(d); }
  function rangeLabel(a, b) {
    const sameMonth = a.getMonth() === b.getMonth() && a.getFullYear() === b.getFullYear();
    return (sameMonth ? a.getDate() : fmtDay.format(a)) + ' – ' + fmtDay.format(b);
  }

  // indirizzo: #zoom/lat/lon[/aaaa-mm-gg[/aaaa-mm-gg]], per condividere zona e periodo
  function readHash() {
    const parts = location.hash.replace(/^#/, '').split('/');
    const zoom = parseFloat(parts[0]), lat = parseFloat(parts[1]), lon = parseFloat(parts[2]);
    const out = Number.isFinite(zoom) && Math.abs(lat) <= 85 && Math.abs(lon) <= 180
      ? { zoom: Math.min(Math.max(zoom, 3), 18), lat, lon } : { ...DEFAULT_VIEW };
    const from = parts[3] && parseDay(decodeURIComponent(parts[3]).slice(0, 10), false);
    if (from) {
      out.from = from;
      const to = parts[4] && parseDay(decodeURIComponent(parts[4]).slice(0, 10), false);
      if (to && to > from) out.to = nights(from, to) > MAX_NIGHTS ? new Date(from.getFullYear(), from.getMonth(), from.getDate() + MAX_NIGHTS) : to;
    }
    return out;
  }
  function writeHash() {
    const c = map.getCenter();
    let h = '#' + Math.round(map.getZoom() * 100) / 100 + '/' + c.lat.toFixed(4) + '/' + c.lng.toFixed(4);
    if (state.from) h += '/' + isoDay(state.from) + (state.to ? '/' + isoDay(state.to) : '');
    history.replaceState(null, '', h);
  }

  // con "oggi" gli stati seguono l'ora: si aggiornano ogni minuto
  setInterval(() => { if (!state.from && allHuts().length) refresh(); }, 60000);

  Promise.all([dataReady, mapReady]).then(() => {
    refresh();
    scheduleOsm();
    if (!state.portal.length) toast('Elenco dei rifugi CAI non disponibile: riprova più tardi.');
  });
})();
