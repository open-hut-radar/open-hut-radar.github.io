/* Stile della mappa: dati vettoriali OpenFreeMap (schema OpenMapTiles), rilievo e curve di livello
   dal modello del terreno Mapzen/AWS (Terrarium). Tutto gratuito e senza chiavi. */
(function () {
  'use strict';

  const DEM_URL = 'https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png';
  const FONT = ['Noto Sans Regular'];
  const FONT_BOLD = ['Noto Sans Bold'];
  const FONT_ITALIC = ['Noto Sans Italic'];

  const C = {
    land: '#EEF0E4', wood: '#CFDDBF', grass: '#DFE8CF', rock: '#E6E2D8', ice: '#F5F8F8', farm: '#E8EBDA',
    town: '#E7E3DA', water: '#A8C8DA', waterLine: '#8DB4CC', road: '#FFFFFF', roadCase: '#D9D3C4',
    path: '#A4493D', contour: '#7D7560', text: '#2E3A34', halo: 'rgba(250,249,245,0.9)', peak: '#5B4E3A',
  };

  function build() {
    let contours = null;
    let demTiles = [DEM_URL];
    if (window.mlcontour && window.maplibregl) {
      try {
        const dem = new window.mlcontour.DemSource({ url: DEM_URL, encoding: 'terrarium', maxzoom: 13, worker: true });
        dem.setupMaplibre(window.maplibregl);
        demTiles = [dem.sharedDemProtocolUrl];
        contours = dem.contourProtocolUrl({
          multiplier: 1,
          thresholds: { 10: [200, 1000], 11: [100, 500], 12: [100, 500], 13: [50, 250], 14: [20, 100], 15: [10, 50] },
          elevationKey: 'ele', levelKey: 'level', contourLayer: 'contours',
        });
      } catch (err) {
        console.warn('Curve di livello non disponibili', err);
      }
    }

    const sources = {
      omt: { type: 'vector', url: 'https://tiles.openfreemap.org/planet',
        attribution: '<a href="https://openfreemap.org" target="_blank" rel="noopener">OpenFreeMap</a> © <a href="https://www.openmaptiles.org/" target="_blank" rel="noopener">OpenMapTiles</a> Dati © <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">contributori OpenStreetMap</a>' },
      dem: { type: 'raster-dem', tiles: demTiles, encoding: 'terrarium', tileSize: 256, maxzoom: 13,
        attribution: 'Rilievo: <a href="https://github.com/tilezen/joerd/blob/master/docs/attribution.md" target="_blank" rel="noopener">Mapzen Terrain Tiles</a>' },
      topo: { type: 'raster', tiles: ['https://a.tile.opentopomap.org/{z}/{x}/{y}.png', 'https://b.tile.opentopomap.org/{z}/{x}/{y}.png'],
        tileSize: 256, maxzoom: 17, attribution: 'Stile topografico © <a href="https://opentopomap.org" target="_blank" rel="noopener">OpenTopoMap</a> (CC-BY-SA)' },
    };
    sources.terrain = { type: 'raster-dem', tiles: [DEM_URL], encoding: 'terrarium', tileSize: 256, maxzoom: 13 };
    if (contours) sources.contours = { type: 'vector', tiles: [contours], maxzoom: 15 };

    const lc = (cls, color, opacity) => ({
      id: 'landcover-' + cls, type: 'fill', source: 'omt', 'source-layer': 'landcover',
      filter: ['==', ['get', 'class'], cls], paint: { 'fill-color': color, 'fill-opacity': opacity ?? 1 },
    });
    const nameExpr = ['coalesce', ['get', 'name:it'], ['get', 'name']];

    const layers = [
      { id: 'background', type: 'background', paint: { 'background-color': C.land } },
      lc('farmland', C.farm), lc('grass', C.grass), lc('wood', C.wood), lc('rock', C.rock), lc('sand', C.rock),
      lc('ice', C.ice), lc('wetland', C.grass, 0.7),
      { id: 'landuse-town', type: 'fill', source: 'omt', 'source-layer': 'landuse',
        filter: ['in', ['get', 'class'], ['literal', ['residential', 'suburb', 'neighbourhood', 'commercial', 'industrial']]],
        paint: { 'fill-color': C.town, 'fill-opacity': 0.8 } },
      { id: 'park', type: 'line', source: 'omt', 'source-layer': 'park', minzoom: 8,
        paint: { 'line-color': '#6E9A6A', 'line-width': 1, 'line-dasharray': [3, 2], 'line-opacity': 0.5 } },
      { id: 'hillshade', type: 'hillshade', source: 'dem',
        paint: { 'hillshade-shadow-color': '#3F4F45', 'hillshade-highlight-color': '#FFFFFF',
          'hillshade-accent-color': '#5D6B5F', 'hillshade-exaggeration': 0.42, 'hillshade-illumination-direction': 315 } },
      { id: 'water', type: 'fill', source: 'omt', 'source-layer': 'water', paint: { 'fill-color': C.water } },
      { id: 'waterway', type: 'line', source: 'omt', 'source-layer': 'waterway', minzoom: 9,
        paint: { 'line-color': C.waterLine, 'line-width': ['interpolate', ['linear'], ['zoom'], 9, 0.6, 15, 2] } },
    ];
    if (contours) {
      layers.push(
        { id: 'contours', type: 'line', source: 'contours', 'source-layer': 'contours', minzoom: 10,
          paint: { 'line-color': C.contour, 'line-opacity': ['match', ['get', 'level'], 1, 0.42, 0.22],
            'line-width': ['match', ['get', 'level'], 1, 0.9, 0.5] } },
        { id: 'contour-labels', type: 'symbol', source: 'contours', 'source-layer': 'contours', minzoom: 13,
          filter: ['>', ['get', 'level'], 0],
          layout: { 'symbol-placement': 'line', 'text-field': ['concat', ['number-format', ['get', 'ele'], { locale: 'it-IT' }], ' m'],
            'text-font': FONT, 'text-size': 10, 'text-max-angle': 30, 'symbol-spacing': 400 },
          paint: { 'text-color': C.contour, 'text-halo-color': C.halo, 'text-halo-width': 1.2 } });
    }
    layers.push(
      { id: 'topo', type: 'raster', source: 'topo', layout: { visibility: 'none' }, paint: { 'raster-opacity': 0.92 } },
      { id: 'boundary', type: 'line', source: 'omt', 'source-layer': 'boundary', filter: ['<=', ['get', 'admin_level'], 2],
        paint: { 'line-color': '#8E8672', 'line-width': 1.2, 'line-dasharray': [4, 2, 1, 2] } },
      { id: 'road-case', type: 'line', source: 'omt', 'source-layer': 'transportation', minzoom: 9,
        filter: ['in', ['get', 'class'], ['literal', ['motorway', 'trunk', 'primary', 'secondary', 'tertiary', 'minor']]],
        layout: { 'line-cap': 'round', 'line-join': 'round' },
        paint: { 'line-color': C.roadCase, 'line-width': ['interpolate', ['linear'], ['zoom'], 9, 1.2, 15, 7] } },
      { id: 'road', type: 'line', source: 'omt', 'source-layer': 'transportation', minzoom: 9,
        filter: ['in', ['get', 'class'], ['literal', ['motorway', 'trunk', 'primary', 'secondary', 'tertiary', 'minor']]],
        layout: { 'line-cap': 'round', 'line-join': 'round' },
        paint: { 'line-color': C.road, 'line-width': ['interpolate', ['linear'], ['zoom'], 9, 0.6, 15, 5] } },
      { id: 'road-major-low', type: 'line', source: 'omt', 'source-layer': 'transportation', maxzoom: 9,
        filter: ['in', ['get', 'class'], ['literal', ['motorway', 'trunk', 'primary']]],
        paint: { 'line-color': '#FFFFFF', 'line-width': 0.8, 'line-opacity': 0.8 } },
      { id: 'path', type: 'line', source: 'omt', 'source-layer': 'transportation', minzoom: 12,
        filter: ['in', ['get', 'class'], ['literal', ['path', 'track']]],
        paint: { 'line-color': C.path, 'line-width': ['interpolate', ['linear'], ['zoom'], 12, 0.8, 16, 1.8],
          'line-dasharray': [3, 2], 'line-opacity': 0.75 } },
      { id: 'aerialway', type: 'line', source: 'omt', 'source-layer': 'transportation', minzoom: 12,
        filter: ['==', ['get', 'class'], 'aerialway'],
        paint: { 'line-color': '#6B6B6B', 'line-width': 0.8, 'line-opacity': 0.35 } },
      { id: 'water-name', type: 'symbol', source: 'omt', 'source-layer': 'water_name', minzoom: 11,
        layout: { 'text-field': nameExpr, 'text-font': FONT_ITALIC, 'text-size': 11, 'text-max-width': 8 },
        paint: { 'text-color': '#3E6F8E', 'text-halo-color': C.halo, 'text-halo-width': 1 } },
      { id: 'peak', type: 'symbol', source: 'omt', 'source-layer': 'mountain_peak', minzoom: 10,
        filter: ['has', 'name'],
        layout: { 'text-field': ['case', ['has', 'ele'],
            ['format', nameExpr, {}, '\n', {}, ['concat', ['number-format', ['get', 'ele'], { locale: 'it-IT' }], ' m'], { 'font-scale': 0.85 }],
            nameExpr],
          'text-font': FONT_ITALIC, 'text-size': ['interpolate', ['linear'], ['zoom'], 10, 10, 14, 12],
          'text-max-width': 8, 'symbol-sort-key': ['-', 0, ['coalesce', ['get', 'ele'], 0]] },
        paint: { 'text-color': C.peak, 'text-halo-color': C.halo, 'text-halo-width': 1.2 } },
      { id: 'place-village', type: 'symbol', source: 'omt', 'source-layer': 'place', minzoom: 10,
        filter: ['in', ['get', 'class'], ['literal', ['village', 'hamlet']]],
        layout: { 'text-field': nameExpr, 'text-font': FONT, 'text-size': 11, 'text-max-width': 8 },
        paint: { 'text-color': C.text, 'text-halo-color': C.halo, 'text-halo-width': 1.4 } },
      { id: 'place-town', type: 'symbol', source: 'omt', 'source-layer': 'place', minzoom: 6,
        filter: ['in', ['get', 'class'], ['literal', ['town', 'city']]],
        layout: { 'text-field': nameExpr, 'text-font': FONT_BOLD, 'text-size': ['interpolate', ['linear'], ['zoom'], 6, 11, 12, 15],
          'text-max-width': 8 },
        paint: { 'text-color': C.text, 'text-halo-color': C.halo, 'text-halo-width': 1.6 } },
    );

    return {
      version: 8,
      glyphs: 'https://tiles.openfreemap.org/fonts/{fontstack}/{range}.pbf',
      sources, layers,
    };
  }

  window.OHRMapStyle = { build };
})();
