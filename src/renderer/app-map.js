'use strict';
// Renderer – Karte: Leaflet-Map, Kachel-Layer (Offline-Cache), Marker,
// Routen, Karten-Controls und Einstellungen.
// Lade-Reihenfolge (index.html): diag.js → leaflet.js → … → app-map.js → app.js.
//
// WICHTIG: Kein Leaflet-Aufruf auf Top-Level (nur innerhalb von Funktionen).
// Wenn L fehlt, darf das Skript beim Parsen nicht abbrechen – die UI-Listener
// in app.js müssen trotzdem registriert werden (sonst: tote UI).

function initMap() {
  state.map = L.map('map', { zoomControl: true }).setView([51.1, 10.2], 6);
  state.map.on('zoomend', maybeRedrawRoutes);
  state.map.on('moveend', maybeRedrawRoutes);
  // Layer-Gruppen hier erzeugen (L ist zu diesem Punkt verfügbar).
  state.markersA = L.layerGroup();
  state.markersB = L.layerGroup();
  state.routeLayer = L.layerGroup();
  // Test-Hook (konsistent mit window.__diag): Leaflet-Map für UI-Tests.
  window.__map = state.map;
}

// Setzt maxBounds auf die geladene Daten-Fläche (mit Puffer) und zoomt beim
// ersten Mal darauf – aber nur im Offline-Modus ("Nur geladene Kartendaten").
// Im Online-Modus: keine Einschränkung. Ohne geladene Daten: keine Einschränkung.
async function applyDataArea() {
  if (!state.map) return;
  try {
    const d = await appApi.dataStatus();
    const a = d && d.area;
    if (!a) { state.dataArea = null; return; }
    state.dataArea = a;
    const pad = 0.05; // ~5% Puffer rund um die geladene Fläche
    const bounds = L.latLngBounds(
      [a.south - pad, a.west - pad],
      [a.north + pad, a.east + pad]
    );
    if (state.offlineOnly) {
      state.map.setMaxBounds(bounds);
      // Nur beim Start (vorher Standard-Ansicht Deutschland) darauf zoomen.
      if (!state.areaApplied) {
        state.areaApplied = true;
        state.map.fitBounds(bounds, { maxZoom: 9 });
      }
    } else {
      state.map.setMaxBounds(null);
    }
  } catch (e) {
    console.error('[map] applyDataArea:', e);
  }
}

// Prüft, ob eine Kachel (z/x/y) die geladene Daten-Fläche berührt.
// Offline-Modus aus (state.offlineOnly = false) oder ohne geladene Daten
// (state.dataArea = null): keine Einschränkung.
function tileInDataArea(z, x, y) {
  const a = state.dataArea;
  if (!a || !state.offlineOnly) return true;
  // Tile-Bounding-Box (Web-Mercator) aus z/x/y berechnen.
  const n = Math.pow(2, z);
  const west = (x / n) * 360 - 180;
  const east = ((x + 1) / n) * 360 - 180;
  const latFromY = (yy) => {
    const rad = Math.PI * (1 - (2 * yy) / n);
    return (180 / Math.PI) * Math.atan(Math.sinh(rad));
  };
  const north = latFromY(y);
  const south = latFromY(y + 1);
  const pad = 0.05;
  return !(east < a.west - pad || west > a.east + pad ||
           north < a.south - pad || south > a.north + pad);
}

// Kachel-Layer über den Main-Prozess: Offline-Cache in data/tiles/ (tile:get).
// Cache-Miss lädt die konfigurierte Tile-URL und speichert die Kachel.
// Wiederverwendbar für die Hauptkarte UND den Geocoding-Kartenausschnitt.
//
// RETRY: Eine fehlgeschlagene Kachel (null/Fehler, z. B. Server-Hickup)
// blieb früher leer, bis eine NEUE Anfrage kam (Zoomwechsel/Re-Zoom) –
// deshalb "laden manche Kacheln erst nach Zoomwechsel". Jetzt wird eine
// fehlgeschlagene Kachel einmal verzögert erneut angefordert.
//
// v1.0.0-rc3 (Issue #2): Kachel-Fehler werden ZGEZÄHLT und ab einer
// Schwelle als Banner auf der Karte angezeigt. Bisher: leere Karte ohne
// jede Erklärung (Firewall blockiert den Tile-Server -> alle Kacheln null
// -> "Karte wird nicht angezeigt", diag/crash-log unauffällig). Der
// Main-Prozess loggt die Details nach geocode.log (s. _logTileError).
function makeCachedTileLayer() {
  const s = state.settings || {};
  const CachedTileLayer = L.TileLayer.extend({
    createTile(coords) {
      const img = document.createElement('img');
      img.alt = '';
      // Nur Kacheln innerhalb der geladenen Daten-Fläche laden (Offline-Modus).
      if (!tileInDataArea(coords.z, coords.x, coords.y)) return img;
      let settled = false;
      let attempts = 0;
      const MAX_ATTEMPTS = 2; // Initial + 1 Retry
      const load = () => {
        appApi.getTile(coords.z, coords.x, coords.y)
          .then((res) => {
            if (res) img.src = res.dataUrl;
            settled = true;
            maybeRetry();
          })
          .catch(() => { settled = true; maybeRetry(); });
      };
      const maybeRetry = () => {
        if (img.src || !settled) return; // geladen oder noch unterwegs
        if (++attempts < MAX_ATTEMPTS) {
          setTimeout(load, 1200);
        } else {
          // Alle Versuche fehlgeschlagen -> Kachel-Fehler zählen (v1.0.0-rc3).
          trackTileFailure();
        }
      };
      load();
      return img;
    },
  });
  return new CachedTileLayer({
    attribution: s.tileAttribution || '',
    minZoom: parseInt(s.minZoom || 6, 10),
    maxZoom: parseInt(s.maxZoom || 18, 10),
  });
}

// v1.0.0-rc3 (Issue #2): Kachel-Fehler zählen + Banner anzeigen.
// Eine einzelne fehlgeschlagene Kachel ist normal (Server-Hickup, Retry
// läuft). Ab 5 FEHLGESCHLAGENEN Kacheln (alle Versuche) ist es ein
// Systemproblem (z. B. Firewall) -> Banner mit Erklärung + Lösung.
// Der Zähler wird pro Kartenansicht zurückgesetzt (Zoom/Move -> neue
// Kacheln, alter Zustand ist nicht mehr relevant).
let _tileFailCount = 0;
let _tileFailBannerShown = false;
function trackTileFailure() {
  _tileFailCount++;
  if (_tileFailCount >= 5 && !_tileFailBannerShown) {
    _tileFailBannerShown = true;
    showTileErrorBanner();
  }
}
function resetTileFailures() {
  _tileFailCount = 0;
  _tileFailBannerShown = false;
  const el = document.getElementById('tile-error-banner');
  if (el) el.classList.add('hidden');
}
function showTileErrorBanner() {
  const el = document.getElementById('tile-error-banner');
  if (!el) return;
  const s = state.settings || {};
  const proxySet = s.proxyUrl && s.proxyUrl.trim();
  el.textContent = '';
  const msg = document.createElement('span');
  msg.textContent = proxySet
    ? '⚠️ Kartenkacheln können nicht geladen werden (Proxy: ' + s.proxyUrl + '). Details in data/geocode.log.'
    : '⚠️ Kartenkacheln können nicht geladen werden – vermutlich blockiert die Firewall den Tile-Server (tile.openstreetmap.de). Details in data/geocode.log.';
  el.appendChild(msg);
  if (!proxySet) {
    const hint = document.createElement('span');
    hint.textContent = ' Lösung: HTTP-Proxy in den Einstellungen setzen.';
    el.appendChild(hint);
  }
  const close = document.createElement('button');
  close.className = 'tile-error-close';
  close.textContent = '✕';
  close.title = 'Hinweis ausblenden';
  close.addEventListener('click', () => el.classList.add('hidden'));
  el.appendChild(close);
  el.classList.remove('hidden');
  // Auch in die Renderer-Log-Datei (data/diag.log) – für die Fehlersuche.
  try {
    if (window.api && typeof window.api.diagLog === 'function') {
      window.api.diagLog('Kartenkacheln: ' + _tileFailCount + ' Kacheln nicht ladbar (Proxy: ' + (proxySet ? s.proxyUrl : 'keiner') + ')');
    }
  } catch { /* egal */ }
}

function applyTileUrl() {
  const s = state.settings;
  if (!s || !state.map) return;
  const existing = state.map && state.map._tileLayer;
  if (existing) state.map.removeLayer(existing);
  // v1.0.0-rc3 (Issue #2): Neuer Layer = neue Kacheln -> Kachel-Fehler-Zähler
  // zurücksetzen + Banner ausblenden. Wichtig wenn der Nutzer das Problem
  // löst (z. B. Proxy setzen + Speichern): alte Fehler sind nicht mehr
  // relevant, neue Kacheln werden geladen.
  resetTileFailures();
  const layer = makeCachedTileLayer();
  layer.addTo(state.map);
  state.map._tileLayer = layer;
}

// --- Karten-Controls -------------------------------------------------------
function initMapControls() {
  // v0.8.14: Karten-Checkboxen (A/B/Routen) werden in localStorage gemerkt
  // und beim Start wiederhergestellt. „Routen anzeigen" ist vorbelegt.
  try {
    const saved = JSON.parse(localStorage.getItem('mapControls') || 'null');
    if (saved && typeof saved === 'object') {
      for (const id of ['chk-showA', 'chk-showB', 'chk-routes']) {
        const el = document.getElementById(id);
        if (el && typeof saved[id] === 'boolean') el.checked = saved[id];
      }
    }
  } catch { /* localStorage nicht verfügbar – ignorieren. */ }
  const persistControls = () => {
    try {
      localStorage.setItem('mapControls', JSON.stringify({
        'chk-showA': document.getElementById('chk-showA').checked,
        'chk-showB': document.getElementById('chk-showB').checked,
        'chk-routes': document.getElementById('chk-routes').checked,
      }));
    } catch { /* ignorieren */ }
  };
  document.getElementById('chk-showA').addEventListener('change', () => { persistControls(); syncMapLayers(); });
  document.getElementById('chk-showB').addEventListener('change', () => { persistControls(); syncMapLayers(); });
  document.getElementById('chk-routes').addEventListener('change', () => { persistControls(); syncMapLayers(); });
  // Online/Offline-Umschalter (Punkt 3): begrenzt die Karte auf die geladenen
  // Kartendaten (Offline) oder zeigt die komplette Online-Karte.
  document.getElementById('chk-offline').addEventListener('change', (e) => {
    state.offlineOnly = e.target.checked;
    applyDataArea(); // maxBounds setzen/aufheben
    // Kachel-Layer neu anlegen, damit die neue Tile-Begrenzung greift.
    applyTileUrl();
    syncMapLayers();
  });
  // PUNKT 10: Routen-Filter (Top 10 km / Top 10 min / Alle).
  const rfModes = { 'rf-all': 'all', 'rf-dist': 'dist', 'rf-time': 'time' };
  for (const [id, mode] of Object.entries(rfModes)) {
    document.getElementById(id).addEventListener('click', () => {
      state.routeFilter = mode;
      applyRouteFilter();
    });
  }
}

// Fügt die Layer-Gruppen je nach Checkbox-Status zur Karte hinzu/entfernt sie.
function syncMapLayers() {
  if (!state.map) return; // Karte nicht initialisiert (Leaflet fehlt?)
  const showA = document.getElementById('chk-showA').checked;
  const showB = document.getElementById('chk-showB').checked;
  const showRoutes = document.getElementById('chk-routes').checked;
  if (state.markersA) { if (showA) state.markersA.addTo(state.map); else state.map.removeLayer(state.markersA); }
  if (state.markersB) { if (showB) state.markersB.addTo(state.map); else state.map.removeLayer(state.markersB); }
  if (state.routeLayer) { if (showRoutes) state.routeLayer.addTo(state.map); else state.map.removeLayer(state.routeLayer); }
}

function makeMarker(a, set) {
  const cls = set === 'A' ? 'marker-a' : 'marker-b';
  // PUNKT 7: Der aktuell markierte (gefilterte) Aussendienstler/Kunde wird
  // mit einem pulsierenden Ring hervorgehoben.
  const sel = state.selected && state.selected.set === set && state.selected.id === a.id;
  const icon = L.divIcon({
    className: '',
    html: `<div class="${cls}${sel ? ' marker-selected' : ''}" style="width:14px;height:14px;border-radius:50%;border:2px solid #fff;box-shadow:0 0 5px rgba(0,0,0,.7)"></div>`,
    iconSize: [14, 14], iconAnchor: [7, 7],
  });
  const m = L.marker([a.lat, a.lon], { icon });
  m.bindPopup(`<b>${esc(a.ext_id || '#' + a.id)}</b><br>${esc(a.street)}<br>${esc(a.plz || '')} ${esc(a.ort || '')}`);
  return m;
}

// v1.0.0-rc13: Nur endliche lat UND lon an Leaflet geben – ein NaN/NULL
// stürzt Leaflet ab ("Invalid LatLng object" / "infinite number of tiles").
function hasCoords(a) {
  return a && Number.isFinite(a.lat) && Number.isFinite(a.lon);
}

function renderMarkers() {
  if (!state.map || !state.markersA || !state.markersB) return;
  state.markersA.clearLayers();
  state.markersB.clearLayers();
  let shownA = 0, shownB = 0;
  for (const a of state.addresses.A) { if (hasCoords(a)) { state.markersA.addLayer(makeMarker(a, 'A')); shownA++; } }
  for (const b of state.addresses.B) { if (hasCoords(b)) { state.markersB.addLayer(makeMarker(b, 'B')); shownB++; } }
  updateMapHint(shownA, shownB);
}

// Hinweis, wenn Adressen vorhanden sind, aber (noch) keine Pins:
// Pins erscheinen erst nach erfolgreichem Geocoding (Koordinaten vorhanden).
function updateMapHint(shownA, shownB) {
  const el = document.getElementById('map-hint');
  if (!el) return;
  const totalA = state.addresses.A.length, totalB = state.addresses.B.length;
  const missing = (totalA - shownA) + (totalB - shownB);
  if (missing > 0 && shownA + shownB === 0) {
    el.textContent = 'ℹ️ ' + missing + ' Adresse(n) ohne Koordinaten – erst geocoden (Tab „Adressen" → „Geocoden"), dann erscheinen die Pins.';
    el.classList.remove('hidden');
  } else if (missing > 0) {
    // PUNKT 5: auch "geocodet" ohne Koordinaten (veralteter Zustand) zählt
    // dazu – Hinweis nennt die Ursache und den Weg (erneut Geocoden).
    el.textContent = 'ℹ️ ' + missing + ' Adresse(n) ohne Koordinaten – keine Pins dafür. ' +
      'Bitte erneut „Geocoden" (Tab „Adressen") – auch als „geocodet" markierte ' +
      'Adressen ohne Pin werden dabei neu geocodet.';
    el.classList.remove('hidden');
  } else {
    el.classList.add('hidden');
  }
}

// --- Filter + Routen -------------------------------------------------------
async function filterAddress(set, a) {
  state.selected = { set, id: a.id };
  renderMarkers(); // PUNKT 7: selektierten Marker sofort pulsierend markieren
  const info = document.getElementById('filter-info');
  info.classList.remove('hidden');
  info.textContent = `Filter: ${a.ext_id || '#' + a.id} (${a.street}) – berechne Strecken…`;
  document.getElementById('chk-routes').checked = true;
  syncMapLayers();

  const from = { lat: a.lat, lon: a.lon };
  const targets = (set === 'A' ? state.addresses.B : state.addresses.A).filter(hasCoords);
  info.textContent = `Filter: ${a.ext_id || '#' + a.id} (${a.street}) – berechne ${targets.length} Strecken (parallel)…`;
  // Alle Strecken in einem IPC-Call, parallel im Main-Prozess (Batches à 10).
  const results = await appApi.calcRoutes(from, targets.map((t) => ({ lat: t.lat, lon: t.lon })), 10);
  const routes = [];
  targets.forEach((t, i) => {
    if (results[i]) routes.push({ target: t, route: results[i] });
  });
  // PUNKT 10: Alle Routen merken (für den Top-10-Filter) und Filter-Leiste
  // einblenden. Der Filter-Modus bleibt zwischen Filtern erhalten.
  state.lastRoutes = routes;
  state.lastFrom = from;
  document.getElementById('route-filter').classList.remove('hidden');
  applyRouteFilter();
  info.innerHTML = `Filter: <b>${esc(a.ext_id || '#' + a.id)}</b> (${esc(a.street)})<br>` +
    `${routes.length} Routen · Summe ${(routes.reduce((s, r) => s + r.route.distance, 0) / 1000).toFixed(1)} km`;
}

// PUNKT 10: Zeigt je nach Modus alle Routen oder nur die 10 kürzesten
// (nach Entfernung bzw. Fahrzeit). Die Auswahl wird auf state.lastRoutes
// angewendet und neu gezeichnet.
function applyRouteFilter() {
  const btns = { all: 'rf-all', dist: 'rf-dist', time: 'rf-time' };
  for (const [mode, id] of Object.entries(btns)) {
    document.getElementById(id).classList.toggle('active', state.routeFilter === mode);
  }
  if (!state.lastRoutes || !state.lastFrom) return;
  let routes = state.lastRoutes;
  if (state.routeFilter !== 'all' && routes.length > 10) {
    const key = state.routeFilter === 'dist' ? (r) => r.route.distance : (r) => r.route.time;
    routes = [...routes].sort((x, y) => key(x) - key(y)).slice(0, 10);
  }
  drawRoutes(routes, state.lastFrom);
}

function drawRoutes(routes, from) {
  if (!state.map || !state.routeLayer) return;
  state.routeLayer.clearLayers();
  const zoom = state.map.getZoom();
  for (const { target, route } of routes) {
    if (!hasCoords(target) || !route.points.every((p) => Number.isFinite(p[0]) && Number.isFinite(p[1]))) continue;
    if (route.points.length > 1) {
      // v0.8.12: Linie deutlich dicker/sichtbarer (vorher weight 2, opacity 0.7).
      L.polyline(route.points, { color: '#4da3ff', weight: 4, opacity: 0.85 }).addTo(state.routeLayer);
    }
    // ID (ext_id des Ziels) in Zeile 1, km + Fahrzeit in Zeile 2.
    const label = L.divIcon({
      className: '',
      html: `<div class="route-label"><div class="route-label-id">${esc(target.ext_id || '#' + target.id)}</div>` +
        `${(route.distance / 1000).toFixed(1)} km · ${Math.round(route.time / 60)} min</div>`,
      iconSize: [0, 0],
    });
    L.marker([target.lat, target.lon], { icon: label, interactive: false }).addTo(state.routeLayer);
  }
  // Auf den Filter-Bereich zoomen.
  if (routes.length > 0) {
    const pts = [from, ...routes.map((r) => [r.target.lat, r.target.lon])];
    state.map.fitBounds(L.latLngBounds(pts).pad(0.15), { maxZoom: 13 });
  }
}

// Einzelroute (Klick in Matrix)
async function showSingleRoute(a, b) {
  if (!state.map || !state.routeLayer || !hasCoords(a) || !hasCoords(b)) return;
  state.routeLayer.addTo(state.map);
  document.getElementById('chk-routes').checked = true;
  const r = await appApi.calcRoute({ lat: a.lat, lon: a.lon }, { lat: b.lat, lon: b.lon });
  state.routeLayer.clearLayers();
  // v0.8.12: Linie deutlich dicker/sichtbarer (vorher weight 3, opacity 0.9).
  L.polyline(r.points, { color: '#ff7a45', weight: 5, opacity: 0.95 }).addTo(state.routeLayer);
  // ID (ext_id des Ziels) in Zeile 1, km + Fahrzeit in Zeile 2.
  const label = L.divIcon({
    className: '',
    html: `<div class="route-label"><div class="route-label-id">${esc(b.ext_id || '#' + b.id)}</div>` +
      `${(r.distance / 1000).toFixed(1)} km · ${Math.round(r.time / 60)} min</div>`,
    iconSize: [0, 0],
  });
  L.marker([b.lat, b.lon], { icon: label, interactive: false }).addTo(state.routeLayer);
  state.map.fitBounds(L.latLngBounds([r.points[0], r.points[r.points.length - 1]]).pad(0.2));
}

function maybeRedrawRoutes() {
  // Bei Zoom/Move: Routen-Labels bleiben (vereinfacht), nur Re-Render bei Bedarf.
}

// --- Einstellungen ---------------------------------------------------------
function initSettingsPanel() {
  const s = state.settings;
  if (!s) return;
  const fillSettings = (v) => {
    document.getElementById('set-tileUrl').value = v.tileUrl;
    document.getElementById('set-geofabrikUrl').value = v.geofabrikUrl;
    document.getElementById('set-proxyUrl').value = v.proxyUrl || '';
    document.getElementById('set-ghPort').value = v.ghPort;
    document.getElementById('set-updateIntervalDays').value = v.updateIntervalDays;
  };
  fillSettings(s);
  document.getElementById('btn-save-settings').addEventListener('click', async () => {
    await appApi.setSettings({
      tileUrl: document.getElementById('set-tileUrl').value,
      geofabrikUrl: document.getElementById('set-geofabrikUrl').value,
      // v1.0.0-rc2 (Issue #1): Proxy für den OSM-Download (leer = Direktverbindung).
      proxyUrl: document.getElementById('set-proxyUrl').value.trim(),
      ghPort: document.getElementById('set-ghPort').value,
      updateIntervalDays: document.getElementById('set-updateIntervalDays').value,
    });
    state.settings = await appApi.getSettings();
    fillSettings(state.settings);
    applyTileUrl();
    toast('Einstellungen gespeichert', 'ok');
  });
  // v0.8.18: „Standard wiederherstellen" – setzt ALLE nutzerseitig
  // anpassbaren Einstellungen (Kartenkacheln, Geofabrik, Port,
  // Update-Intervall) auf die Standardwerte zurück.
  document.getElementById('btn-reset-settings').addEventListener('click', async () => {
    state.settings = await appApi.resetSettings();
    fillSettings(state.settings);
    applyTileUrl();
    toast('Standardwerte wiederhergestellt', 'ok');
  });
}
