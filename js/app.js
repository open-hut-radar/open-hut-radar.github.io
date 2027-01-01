/* Open Hut Radar: finds mountain huts in OpenStreetMap and tells you which are open. */
(function () {
  'use strict';

  const OVERPASS_ENDPOINTS = [
    'https://overpass-api.de/api/interpreter',
    'https://overpass.kumi.systems/api/interpreter',
    'https://maps.mail.ru/osm/tools/overpass/api/interpreter',
  ];
  const NOMINATIM = 'https://nominatim.openstreetmap.org/search';
  const MIN_SCAN_ZOOM = 9;
  // Gestore o proprietario CAI (SAT = sezione trentina del CAI). Stessa regola di scripts/seed_from_osm.py.
  const CAI_RE = /(^|[^a-z])(cai|sat)([^a-z]|$)|club alpino italiano|alpinisti tridentini/i;
  const DEFAULT_VIEW = { lat: 46.53, lon: 11.85, zoom: 11 }; // Dolomiti

  const $ = (id) => document.getElementById(id);
  const els = {
    list: $('list'), summary: $('summary'), toast: $('toast'), panel: $('panel'),
    handle: $('panel-handle'), when: $('when-input'), now: $('now-btn'),
    onlyOpen: $('only-open'), onlyCai: $('only-cai'), bivouacs: $('show-bivouacs'), scan: $('scan-btn'),
    locate: $('locate-btn'), searchForm: $('search-form'), searchInput: $('search-input'),
  };

  const state = {
    huts: [],          // { id, lat, lon, tags, kind, oh, ohError, result }
    when: null,        // Date, or null for "now"
    userPos: null,     // L.LatLng
    markers: new Map(),
    activeId: null,
    country: null,
    scanCenter: null,  // L.LatLng the current results were fetched around
  };

  /* ---------- Map ---------- */
  const initial = readHash();
  const map = L.map('map', { zoomControl: true }).setView(
    [initial.lat, initial.lon], initial.zoom
  );
  const osm = L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
    maxZoom: 19,
    attribution: '© <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>',
  });
  const topo = L.tileLayer('https://{s}.tile.opentopomap.org/{z}/{x}/{y}.png', {
    maxZoom: 17,
    attribution: '© <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>, SRTM | stile © <a href="https://opentopomap.org">OpenTopoMap</a> (CC-BY-SA)',
  });
  topo.addTo(map);
  L.control.layers({ 'Topografica': topo, 'OpenStreetMap': osm }, null, { position: 'topright' }).addTo(map);
  L.control.scale({ imperial: false, position: 'bottomleft' }).addTo(map);
  const markerLayer = L.layerGroup().addTo(map);
  let userMarker = null;

  if (initial.when) {
    state.when = initial.when;
    els.when.value = toLocalInput(initial.when);
  } else {
    els.when.value = toLocalInput(new Date());
  }

  map.on('moveend', writeHash);

  /* ---------- Overpass ---------- */
  let inflight = null;

  async function scan() {
    if (map.getZoom() < MIN_SCAN_ZOOM) {
      toast('Avvicinati un po\' alla zona che ti interessa, poi premi di nuovo “Cerca”.');
      return;
    }
    const b = map.getBounds().pad(0.05);
    const bbox = [b.getSouth(), b.getWest(), b.getNorth(), b.getEast()].map((n) => n.toFixed(4)).join(',');
    const c = map.getCenter();
    const query =
      '[out:json][timeout:25];' +
      '(nwr["tourism"="alpine_hut"](' + bbox + ');nwr["tourism"="wilderness_hut"](' + bbox + '););' +
      'out center tags;' +
      'is_in(' + c.lat.toFixed(4) + ',' + c.lng.toFixed(4) + ')->.a;' +
      'area.a["admin_level"="2"]["ISO3166-1"];out tags;';

    if (inflight) inflight.abort();
    const controller = new AbortController();
    inflight = controller;
    setScanning(true);
    try {
      const [data] = await Promise.all([overpass(query, controller.signal), webDataReady]);
      const elements = data.elements || [];
      const countryEl = elements.find((e) => e.type === 'area');
      state.scanCenter = c;
      state.country = countryEl ? String(countryEl.tags['ISO3166-1']).toLowerCase() : null;
      state.huts = elements
        .filter((e) => e.type !== 'area' && e.tags)
        .map(toHut)
        .filter(Boolean);
      // rifugi dell'elenco che su OSM non sono segnati come rifugio (es. albergo): aggiunti dai nostri dati
      const have = new Set(state.huts.map((h) => h.id));
      for (const h of caiList) {
        if (have.has(h.osm) || !b.contains([h.lat, h.lon])) continue;
        const [type, id] = h.osm.split('/');
        const tags = { tourism: 'alpine_hut', name: h.nome };
        if (h.url) tags.website = h.url;
        if (h.gestore) tags.operator = h.gestore;
        const hut = toHut({ type, id, lat: h.lat, lon: h.lon, tags });
        if (hut) state.huts.push(hut);
      }
      evaluateAll();
      renderMarkers();
      renderList();
      if (!state.huts.length) toast('Nessun rifugio trovato in quest\'area.');
      else if (els.onlyCai.checked && !state.huts.some((h) => h.cai)) toast('Nessun rifugio CAI in quest\'area: togli “Solo CAI” per vedere gli altri.');
    } catch (err) {
      if (err.name === 'AbortError') return;
      console.error(err);
      toast('Il servizio dati OpenStreetMap è occupato. Riprova tra qualche secondo.');
    } finally {
      if (inflight === controller) { inflight = null; setScanning(false); }
    }
  }

  async function overpass(query, signal) {
    let lastErr;
    for (const url of OVERPASS_ENDPOINTS) {
      try {
        const res = await fetch(url, {
          method: 'POST',
          body: new URLSearchParams({ data: query }),
          signal,
        });
        if (!res.ok) throw new Error('HTTP ' + res.status + ' da ' + url);
        return await res.json();
      } catch (err) {
        if (err.name === 'AbortError') throw err;
        lastErr = err;
      }
    }
    throw lastErr;
  }

  function toHut(e) {
    const lat = e.lat ?? (e.center && e.center.lat);
    const lon = e.lon ?? (e.center && e.center.lon);
    if (lat == null || lon == null) return null;
    return {
      id: e.type + '/' + e.id,
      lat, lon,
      tags: e.tags,
      kind: e.tags.tourism === 'wilderness_hut' ? 'bivouac' : 'hut',
      cai: CAI_RE.test(e.tags.operator || '') || CAI_RE.test(e.tags.owner || '') || caiIds.has(e.type + '/' + e.id),
    };
  }

  /* ---------- Opening hours ---------- */
  function parseHours(hut) {
    const raw = hut.tags.opening_hours;
    hut.oh = null; hut.ohError = null;
    if (!raw) return;
    const nominatim = { lat: hut.lat, lon: hut.lon, address: { country_code: state.country || 'it', state: '' } };
    try {
      hut.oh = new opening_hours(raw, nominatim, { mode: 0, locale: 'it' });
    } catch (err) {
      hut.ohError = String(err);
    }
  }

  /* ---------- Dates read from the huts' own websites (data/aperture.json) ---------- */
  const webData = new Map(); // "node/123" -> entry
  const caiIds = new Set(); // rifugi dell'elenco (OSM CAI e libro CAI): contano come CAI anche senza gestore su OSM
  const caiList = []; // le stesse voci, con posizione, per mostrarle anche se OSM non le segna come rifugio
  const webDataReady = Promise.all([
    fetch('data/aperture.json', { cache: 'no-cache' })
      .then((r) => (r.ok ? r.json() : { rifugi: {} }))
      .then((d) => {
        for (const e of Object.values(d.rifugi || {})) {
          if (e && e.osm && e.stato === 'ok' && Array.isArray(e.periodi) && e.periodi.length) webData.set(e.osm, e);
        }
      })
      .catch(() => {}),
    fetch('data/rifugi.json', { cache: 'no-cache' })
      .then((r) => (r.ok ? r.json() : []))
      .then((list) => {
        for (const h of Array.isArray(list) ? list : []) {
          if (!h || typeof h.osm !== 'string' || !/^(node|way|relation)\/\d+$/.test(h.osm)) continue;
          caiIds.add(h.osm);
          if (Number.isFinite(h.lat) && Number.isFinite(h.lon) && typeof h.nome === 'string') {
            caiList.push({ osm: h.osm, lat: h.lat, lon: h.lon, nome: h.nome,
              url: typeof h.url === 'string' ? h.url : '', gestore: typeof h.gestore === 'string' ? h.gestore : '' });
          }
        }
      })
      .catch(() => {}),
  ]);

  function parseDay(iso, endOfDay) {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(iso));
    if (!m) return null;
    return endOfDay ? new Date(+m[1], +m[2] - 1, +m[3], 23, 59, 59) : new Date(+m[1], +m[2] - 1, +m[3]);
  }

  function evaluateWeb(web, date) {
    const periods = web.periodi
      .map((p) => ({ from: parseDay(p.apertura, false), to: parseDay(p.chiusura, true) }))
      .filter((p) => p.from && p.to)
      .sort((a, b) => a.from - b.from);
    const current = periods.find((p) => p.from <= date && date <= p.to);
    if (current) {
      return { status: 'open', text: 'Aperto · stagione fino al ' + dayLabel(current.to, date) + ' (dal sito)', source: 'sito' };
    }
    const next = periods.find((p) => p.from > date);
    if (next) {
      return { status: 'closed', text: 'Chiuso · apre il ' + dayLabel(next.from, date) + ' (dal sito)', source: 'sito' };
    }
    return { status: 'unknown', text: 'Stagione indicata sul sito già conclusa: date nuove non ancora lette', source: 'sito' };
  }

  function evaluate(hut, date) {
    const web = webData.get(hut.id);
    if (web) {
      const r = evaluateWeb(web, date);
      if (r.status !== 'unknown' || !hut.oh) return r;
    }
    if (!hut.oh) {
      return {
        status: 'unknown',
        text: hut.ohError ? 'Orari scritti in modo non leggibile'
          : hut.kind === 'bivouac' ? 'Bivacco: di solito sempre accessibile, orari non indicati'
          : 'Orari non indicati',
      };
    }
    let open, unknown, comment, next;
    try {
      open = hut.oh.getState(date);
      unknown = hut.oh.getUnknown(date);
      comment = hut.oh.getComment(date);
      const horizon = new Date(date.getTime() + 366 * 864e5);
      next = hut.oh.getNextChange(date, horizon);
    } catch (err) {
      return { status: 'unknown', text: 'Orari scritti in modo non leggibile' };
    }
    if (unknown) {
      return { status: 'unknown', text: comment ? 'Da verificare: ' + comment : 'Apertura da verificare' };
    }
    if (open) {
      return { status: 'open', text: next ? 'Aperto · chiude ' + formatWhen(next, date) : 'Aperto', comment };
    }
    return { status: 'closed', text: next ? 'Chiuso · apre ' + formatWhen(next, date) : 'Chiuso', comment };
  }

  function evaluateAll() {
    const date = state.when || new Date();
    for (const hut of state.huts) {
      parseHours(hut);
      hut.result = evaluate(hut, date);
    }
  }

  function reevaluate() {
    const date = state.when || new Date();
    for (const hut of state.huts) hut.result = evaluate(hut, date);
    renderMarkers();
    renderList();
    writeHash();
  }

  /* ---------- Rendering ---------- */
  const COLORS = { open: '#16a34a', closed: '#9ca3af', unknown: '#d97706' };

  function visibleHuts() {
    return state.huts.filter((h) =>
      (els.bivouacs.checked || h.kind !== 'bivouac') &&
      (!els.onlyCai.checked || h.cai) &&
      (!els.onlyOpen.checked || h.result.status === 'open')
    );
  }

  function renderMarkers() {
    markerLayer.clearLayers();
    state.markers.clear();
    for (const hut of visibleHuts()) {
      const m = L.circleMarker([hut.lat, hut.lon], {
        radius: hut.kind === 'bivouac' ? 6 : 8,
        color: '#fff', weight: 2,
        fillColor: COLORS[hut.result.status], fillOpacity: 1,
      });
      m.bindPopup(() => popupHtml(hut), { maxWidth: 300 });
      m.bindTooltip(hut.tags.name || nameFallback(hut), { direction: 'top', offset: [0, -6] });
      m.on('click', () => highlight(hut.id, false));
      m.addTo(markerLayer);
      state.markers.set(hut.id, m);
    }
  }

  function renderList() {
    const origin = state.userPos || state.scanCenter || map.getCenter();
    const huts = visibleHuts()
      .map((h) => ({ h, d: origin.distanceTo([h.lat, h.lon]) }))
      .sort((a, b) => rank(a.h) - rank(b.h) || a.d - b.d);

    if (!state.huts.length) {
      els.summary.textContent = 'Sposta la mappa su una zona di montagna e premi “Cerca”.';
      els.list.innerHTML = '';
      return;
    }
    const open = huts.filter((x) => x.h.result.status === 'open').length;
    const label = state.when ? formatFull(state.when) : 'adesso';
    els.summary.textContent = open + ' apert' + (open === 1 ? 'o' : 'i') + ' ' + label + ' su ' + huts.length + ' in zona';

    if (!huts.length) {
      els.list.innerHTML = '<li class="empty">Nessun rifugio corrisponde ai filtri.</li>';
      return;
    }
    const from = state.userPos ? 'da te' : 'dal centro della ricerca';
    els.list.innerHTML = huts.map(({ h, d }) => {
      const t = h.tags;
      const meta = [
        h.kind === 'bivouac' ? 'Bivacco' : 'Rifugio',
        t.ele ? Math.round(parseFloat(t.ele)) + ' m' : null,
        t.beds || t.capacity ? (t.beds || t.capacity) + ' posti' : null,
        t.operator || null,
      ].filter(Boolean).join(' · ');
      return '<li class="item' + (h.id === state.activeId ? ' active' : '') + '" tabindex="0" data-id="' + esc(h.id) + '">' +
        '<i class="dot ' + h.result.status + '"></i>' +
        '<span class="name">' + esc(t.name || nameFallback(h)) + '</span>' +
        '<span class="dist" title="Distanza in linea d\'aria ' + from + '">' + formatDistance(d) + '</span>' +
        '<span class="meta">' + esc(meta) + '</span>' +
        '<span class="status ' + h.result.status + '">' + esc(h.result.text) + '</span>' +
        '</li>';
    }).join('');
  }

  function rank(h) {
    return { open: 0, unknown: 1, closed: 2 }[h.result.status];
  }

  function popupHtml(hut) {
    const t = hut.tags;
    const r = hut.result;
    const phone = t.phone || t['contact:phone'];
    const web = safeUrl(t.website || t['contact:website'] || t.url);
    const email = t.email || t['contact:email'];
    const ele = t.ele ? Math.round(parseFloat(t.ele)) + ' m' : '';
    const sub = [hut.kind === 'bivouac' ? 'Bivacco' : 'Rifugio', ele, t.operator].filter(Boolean).join(' · ');
    const links = [];
    if (phone) phone.split(';').slice(0, 2).forEach((p) => {
      links.push('<a href="tel:' + esc(p.replace(/[^\d+]/g, '')) + '">📞 ' + esc(p.trim()) + '</a>');
    });
    if (email) links.push('<a href="mailto:' + esc(email.split(';')[0].trim()) + '">✉️ Email</a>');
    if (web) links.push('<a href="' + esc(web) + '" target="_blank" rel="noopener">🌐 Sito</a>');
    links.push('<a href="https://www.openstreetmap.org/directions?to=' + hut.lat + '%2C' + hut.lon + '" target="_blank" rel="noopener">🧭 Percorso</a>');
    links.push('<a href="https://www.openstreetmap.org/' + esc(hut.id) + '" target="_blank" rel="noopener">Modifica su OSM</a>');

    return '<div class="pop">' +
      '<h3>' + esc(t.name || nameFallback(hut)) + '</h3>' +
      '<div class="sub">' + esc(sub) + '</div>' +
      '<div class="status ' + r.status + '">' + esc(r.text) + '</div>' +
      (r.comment ? '<div>' + esc(r.comment) + '</div>' : '') +
      webHtml(webData.get(hut.id)) +
      (t.opening_hours ? '<div>Orari su OSM:</div><code>' + esc(t.opening_hours) + '</code>' : '') +
      (t.description ? '<p>' + esc(t.description) + '</p>' : '') +
      '<div class="links">' + links.join('') + '</div>' +
      '</div>';
  }

  function webHtml(web) {
    if (!web) return '';
    const fmt = (iso) => { const d = parseDay(iso, false); return d ? fmtDayYear.format(d) : ''; };
    const periods = web.periodi.map((p) => esc(fmt(p.apertura)) + ' – ' + esc(fmt(p.chiusura))).join('<br>');
    const read = parseDay(String(web.letto_il || '').slice(0, 10), false);
    const url = safeUrl(web.url);
    return '<div class="web">' +
      '<div><strong>Dal sito del rifugio</strong>' + (read ? ' (letto il ' + esc(fmtDayYear.format(read)) + ')' : '') + ':</div>' +
      '<div>' + periods + '</div>' +
      (web.prova ? '<blockquote>“' + esc(web.prova) + '”</blockquote>' : '') +
      (url ? '<a href="' + esc(url) + '" target="_blank" rel="noopener">Verifica sul sito</a>' : '') +
      '</div>';
  }

  function highlight(id, pan) {
    state.activeId = id;
    const hut = state.huts.find((h) => h.id === id);
    const m = state.markers.get(id);
    if (hut && m) {
      if (pan) map.setView([hut.lat, hut.lon], Math.max(map.getZoom(), 13));
      m.openPopup();
    }
    for (const li of els.list.querySelectorAll('.item')) {
      li.classList.toggle('active', li.dataset.id === id);
      if (li.dataset.id === id && !pan) li.scrollIntoView({ block: 'nearest' });
    }
  }

  /* ---------- Controls ---------- */
  els.scan.addEventListener('click', scan);
  els.onlyOpen.addEventListener('change', () => { renderMarkers(); renderList(); });
  els.onlyCai.addEventListener('change', () => { renderMarkers(); renderList(); });
  els.bivouacs.addEventListener('change', () => { renderMarkers(); renderList(); });

  els.when.addEventListener('change', () => {
    const d = els.when.value ? new Date(els.when.value) : null;
    state.when = d && !isNaN(d) ? d : null;
    reevaluate();
  });
  els.now.addEventListener('click', () => {
    state.when = null;
    els.when.value = toLocalInput(new Date());
    reevaluate();
  });

  els.list.addEventListener('click', (e) => {
    const li = e.target.closest('.item');
    if (li) { highlight(li.dataset.id, true); collapsePanelOnMobile(); }
  });
  els.list.addEventListener('keydown', (e) => {
    const li = e.target.closest('.item');
    if (li && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); highlight(li.dataset.id, true); }
  });

  els.handle.addEventListener('click', () => {
    if (!window.matchMedia('(max-width: 760px)').matches) return;
    const collapsed = els.panel.classList.toggle('collapsed');
    els.handle.setAttribute('aria-expanded', String(!collapsed));
    map.invalidateSize();
  });
  function collapsePanelOnMobile() {
    if (window.matchMedia('(max-width: 760px)').matches) {
      els.panel.classList.add('collapsed');
      els.handle.setAttribute('aria-expanded', 'false');
      map.invalidateSize();
    }
  }

  els.locate.addEventListener('click', () => {
    if (!navigator.geolocation) { toast('Il tuo browser non permette di rilevare la posizione.'); return; }
    toast('Cerco la tua posizione…');
    navigator.geolocation.getCurrentPosition((pos) => {
      state.userPos = L.latLng(pos.coords.latitude, pos.coords.longitude);
      if (userMarker) userMarker.remove();
      userMarker = L.circleMarker(state.userPos, { radius: 7, color: '#fff', weight: 3, fillColor: '#2563eb', fillOpacity: 1 })
        .bindTooltip('Sei qui').addTo(map);
      map.setView(state.userPos, 12);
      hideToast();
      scan();
    }, () => toast('Non riesco a rilevare la posizione. Controlla i permessi del browser.'),
    { enableHighAccuracy: false, timeout: 10000, maximumAge: 300000 });
  });

  els.searchForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    const q = els.searchInput.value.trim();
    if (!q) return;
    try {
      const url = NOMINATIM + '?' + new URLSearchParams({ q, format: 'jsonv2', limit: '1', 'accept-language': 'it' });
      const res = await fetch(url);
      const [place] = await res.json();
      if (!place) { toast('Nessun luogo trovato per “' + q + '”.'); return; }
      const bb = place.boundingbox.map(Number);
      map.fitBounds([[bb[0], bb[2]], [bb[1], bb[3]]], { maxZoom: 13 });
      if (map.getZoom() < MIN_SCAN_ZOOM + 1) map.setZoom(MIN_SCAN_ZOOM + 2);
      scan();
    } catch (err) {
      console.error(err);
      toast('Ricerca non disponibile al momento.');
    }
  });

  /* ---------- Helpers ---------- */
  function setScanning(on) {
    els.scan.disabled = on;
    els.scan.textContent = on ? 'Cerco…' : 'Cerca rifugi in quest\'area';
  }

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
    u = u.split(';')[0].trim();
    if (!/^https?:\/\//i.test(u)) u = 'https://' + u;
    try { const p = new URL(u); return /^https?:$/.test(p.protocol) ? p.href : null; } catch { return null; }
  }

  function nameFallback(h) { return h.kind === 'bivouac' ? 'Bivacco senza nome' : 'Rifugio senza nome'; }

  function formatDistance(m) {
    return m < 1000 ? Math.round(m) + ' m' : (m / 1000).toFixed(m < 10000 ? 1 : 0).replace('.', ',') + ' km';
  }

  const fmtTime = new Intl.DateTimeFormat('it-IT', { hour: '2-digit', minute: '2-digit' });
  const fmtDay = new Intl.DateTimeFormat('it-IT', { day: 'numeric', month: 'short' });
  const fmtDayYear = new Intl.DateTimeFormat('it-IT', { day: 'numeric', month: 'short', year: 'numeric' });
  const fmtFull = new Intl.DateTimeFormat('it-IT', { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });

  function sameDay(a, b) { return a.toDateString() === b.toDateString(); }
  function formatWhen(d, ref) {
    if (sameDay(d, ref)) return 'alle ' + fmtTime.format(d);
    const tomorrow = new Date(ref); tomorrow.setDate(ref.getDate() + 1);
    if (sameDay(d, tomorrow)) return 'domani alle ' + fmtTime.format(d);
    return 'il ' + (d.getFullYear() === ref.getFullYear() ? fmtDay : fmtDayYear).format(d);
  }
  function dayLabel(d, ref) { return (d.getFullYear() === ref.getFullYear() ? fmtDay : fmtDayYear).format(d); }
  function formatFull(d) { return 'il ' + fmtFull.format(d); }

  function toLocalInput(d) {
    const p = (n) => String(n).padStart(2, '0');
    return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + 'T' + p(d.getHours()) + ':' + p(d.getMinutes());
  }

  // URL hash: #zoom/lat/lon[/yyyy-mm-ddThh:mm] so a view and date can be shared.
  function readHash() {
    const parts = location.hash.replace(/^#/, '').split('/');
    const zoom = parseInt(parts[0], 10), lat = parseFloat(parts[1]), lon = parseFloat(parts[2]);
    const out = Number.isFinite(zoom) && Number.isFinite(lat) && Number.isFinite(lon)
      ? { zoom, lat, lon } : { ...DEFAULT_VIEW };
    if (parts[3]) {
      const d = new Date(decodeURIComponent(parts[3]));
      if (!isNaN(d)) out.when = d;
    }
    return out;
  }
  function writeHash() {
    const c = map.getCenter();
    let h = '#' + map.getZoom() + '/' + c.lat.toFixed(4) + '/' + c.lng.toFixed(4);
    if (state.when) h += '/' + toLocalInput(state.when);
    history.replaceState(null, '', h);
  }

  // Refresh "now" every minute so statuses stay current while the page is open.
  setInterval(() => {
    if (!state.when && state.huts.length) { els.when.value = toLocalInput(new Date()); reevaluate(); }
  }, 60000);

  writeHash();
  scan();
})();
