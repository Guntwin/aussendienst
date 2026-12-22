'use strict';
// Renderer-Kern: Zustand, Initialisierung, Tabs, Refresh und Utilities.
//
// Die Renderer-Logik ist thematisch aufgeteilt (alle sind Plain-Scripts im
// globalen Scope und dürfen sich gegenseitig aufrufen):
//   app-map.js        Karte, Kachel-Layer, Marker, Routen, Controls, Einstellungen
//   app-addresses.js  Adressen-Panel, Geocoding, Adress-/Diagnose-Dialoge
//   app-data.js       Daten-Pipeline, Bundesland-Erkennung, Fortschritt
//   app-matrix.js     Matrix-Panel (Seitenleiste)
//   app-wizard.js     Erststart-Wizard
//   app.js (diese)    Zustand, Init, Tabs, Refresh, Utils – wird ZULETZT
//                     geladen und setzt am Ende __diag appJs=OK.
// Lade-Reihenfolge in index.html: diag.js → leaflet.js → app-map.js →
// app-addresses.js → app-data.js → app-matrix.js → app-wizard.js → app.js.
const appApi = window.api;

// --- Zustand ---------------------------------------------------------------
// Layer-Gruppen werden erst in initMap() erzeugt (nicht beim Parsen):
// Wenn Leaflet (L) aus irgendeinem Grund fehlt, bricht das Skript damit
// NICHT ab, bevor die UI-Listener registriert sind (früher: tote UI).
const state = {
  set: 'A',
  addresses: { A: [], B: [] },
  addrSearch: '',        // PUNKT 8: Suchbegriff der Adresslisten-Suchmaske
  addrFilterUngeocoded: false, // v1.0.0-rc7 (Issue #7): Nur nicht geocodierte Adressen zeigen
  selected: null,        // { set, id } gefilterte Adresse
  settings: null,
  map: null,
  markersA: null,
  markersB: null,
  routeLayer: null,
  lastMatrix: null,
  // v0.8.13: Matrix-Sortierung (null | { type: 'row'|'col', index, dir }).
  matrixSort: null,
  // PUNKT 10: Routen-Filter (Top 10 km / Top 10 min) für den aktiven Filter.
  routeFilter: 'all',   // 'all' | 'dist' | 'time'
  lastRoutes: null,     // [{ target, route }] des letzten filterAddress-Laufs
  lastFrom: null,       // Startpunkt des letzten filterAddress-Laufs
  areaApplied: false,
  dataArea: null, // { south, west, north, east } der geladenen Daten (null = keine)
  offlineOnly: true, // Karte nur auf geladene Daten begrenzen (Offline-Karte)
};

// --- Init ------------------------------------------------------------------
// Jeder Step läuft isoliert: Ein Fehler in einem Daten-Step darf die Bedienung
// NICHT lahmlegen (früher brach ein Exception hier alle Listener ab → tote UI).
document.addEventListener('DOMContentLoaded', async () => {
  const safe = (name, fn) => {
    try { fn(); } catch (e) {
      console.error('[init] ' + name + ':', e);
      toast('Initialisierung „' + name + '“ fehlgeschlagen: ' + e.message, 'err');
    }
  };

  // Kritische UI-Listener zuerst und unbedingt – diese müssen immer greifen.
  // v0.8.19: Eigene Titelleiste + Fenster-Buttons (frameless-Fenster).
  safe('Fenster-Rahmen', initWindowFrame);
  safe('Karte', initMap);
  safe('Tabs', initTabs);
  safe('Adressen', initAddressPanel);
  safe('Daten', initDataPanel);
  safe('Matrix', initMatrixPanel);
  safe('Karten-Controls', initMapControls);
  // v0.8.13: Linke Leiste per Drag vergrößern/verkleinern (Breite persistiert).
  safe('Leisten-Resizer', initSidebarResize);
  // v0.8.26: Hilfe & Bedienung (Topbar-Button -> #dlg-help).
  safe('Hilfe', initHelp);

  appApi.onLog((p) => console.log('[main]', p.msg));
  appApi.onOsmProgress(onOsmProgress);

  // Daten-abhängige Schritte (dürfen fehlschlagen, ohne die UI zu killen).
  try {
    state.settings = await appApi.getSettings();
    // Zuerst die geladene Daten-Fläche bestimmen (maxBounds + Tile-Begrenzung),
    // dann den Kachel-Layer anlegen (der state.dataArea für createTile nutzt).
    await applyDataArea();
    safe('Kachel-Layer', applyTileUrl);
    safe('Einstellungen', initSettingsPanel);
    safe('Wizard', initWizard);
    safe('Layer-Sync', syncMapLayers);
    await refreshAll();
    // v0.8.14: Letzte Matrix aus dem Cache wiederherstellen (überlebt
    // Neustart – die Anzeige lag bisher nur im Speicher).
    safe('Matrix-Restore', () => restoreMatrix());
  } catch (e) {
    console.error('[init] Daten:', e);
    toast('Daten konnten nicht geladen werden: ' + e.message, 'err');
  }

  // v0.8.9: Assistent beim Start anbieten, SOLANGE keine kompletten Daten
  // vorhanden sind (früher: nur einmalig, per localStorage-Flag wizardDone/
  // wizardDismissed dauerhaft unterdrückt – auch wenn die Daten später weg
  // waren). "Komplette Daten" = Master + Graph + gefüllter Geocoding-Index.
  // "Später" unterdrückt nur für die SESSION (sessionStorage); beim nächsten
  // Start erscheint der Banner wieder, solange die Daten unvollständig sind.
  try {
    const d = await appApi.dataStatus();
    if (!hasCompleteData(d) && !sessionStorage.getItem('wizardDismissed')) {
      showFirstRunBanner();
    }
  } catch (e) {
    console.error('[init] dataStatus:', e);
  }
});

// v0.8.9: Sind die Daten komplett? Master + Routing-Graph + gefüllter
// Geocoding-Index. Solange NICHT, macht der Assistent Sinn (Neuaufbau).
function hasCompleteData(d) {
  return !!(d && d.hasMaster && d.hasGraph && d.geoStreets > 0);
}

// --- Erststart-Banner (nicht-modal) ----------------------------------------
function showFirstRunBanner() {
  const banner = document.getElementById('first-run-banner');
  banner.classList.remove('hidden');
  document.getElementById('btn-open-wizard').onclick = () => {
    banner.classList.add('hidden');
    openWizard();
  };
  document.getElementById('btn-dismiss-wizard').onclick = () => {
    // v0.8.9: Nur für die Session unterdrücken (sessionStorage). Beim
    // nächsten Start erscheint der Banner wieder, solange die Daten
    // unvollständig sind (früher: localStorage -> dauerhaft weg).
    sessionStorage.setItem('wizardDismissed', '1');
    banner.classList.add('hidden');
  };
}

// --- Tabs ------------------------------------------------------------------
function initTabs() {
  document.querySelectorAll('.tab').forEach((btn) => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('.tab').forEach((b) => b.classList.remove('active'));
      document.querySelectorAll('.tabpane').forEach((p) => p.classList.remove('active'));
      btn.classList.add('active');
      document.getElementById('tab-' + btn.dataset.tab).classList.add('active');
      if (btn.dataset.tab === 'daten') refreshDataStatus();
      if (btn.dataset.tab === 'matrix') renderMatrix();
    });
  });
}

// --- v0.8.26: Hilfe & Bedienung --------------------------------------------
// Topbar-Button "❓ Hilfe" öffnet den Hilfe-Dialog (#dlg-help). Der Dialog
// erklärt den regulären Ablauf (Erststart mit Assistent → Adressen → Matrix)
// und alle Bereiche inkl. der dort vorkommenden Buttons. Escape/Backdrop
// schließen ihn (wie die anderen App-Dialoge).
function initHelp() {
  const openBtn = document.getElementById('btn-help');
  const closeBtn = document.getElementById('help-close');
  const dlg = document.getElementById('dlg-help');
  if (!openBtn || !dlg) return;
  openBtn.addEventListener('click', () => {
    // Scrollposition zurücksetzen, damit die Hilfe immer von oben startet.
    const body = dlg.querySelector('.help-body');
    if (body) body.scrollTop = 0;
    dlg.showModal();
  });
  if (closeBtn) closeBtn.addEventListener('click', () => dlg.close());
}

// --- v0.8.13: Linke Leiste per Drag vergrößern/verkleinern -----------------
// Der Resizer-Griff (#sidebar-resizer) sitzt zwischen Leiste und Karte. Ein
// mousedown startet den Drag; die Breite folgt dem Mauszeiger (relativ zum
// Layout-Start) und wird in localStorage persistiert (sidebarWidth).
function initSidebarResize() {
  const sidebar = document.querySelector('.sidebar');
  const handle = document.getElementById('sidebar-resizer');
  if (!sidebar || !handle) return;
  // Persistierte Breite wiederherstellen (falls vorhanden).
  try {
    const saved = parseInt(localStorage.getItem('sidebarWidth'), 10);
    if (saved >= 260 && saved <= Math.min(window.innerWidth * 0.7, 900)) {
      sidebar.style.width = saved + 'px';
    }
  } catch { /* localStorage nicht verfügbar – ignorieren. */ }

  let dragging = false;
  handle.addEventListener('mousedown', (e) => {
    e.preventDefault();
    dragging = true;
    handle.classList.add('dragging');
    document.body.classList.add('resizing');
  });
  window.addEventListener('mousemove', (e) => {
    if (!dragging) return;
    const layout = document.querySelector('.layout');
    const rect = layout.getBoundingClientRect();
    let w = e.clientX - rect.left;
    // Begrenzung: nicht schmaler als 260px, nicht breiter als 70% des Fensters.
    w = Math.max(260, Math.min(w, Math.min(window.innerWidth * 0.7, 900)));
    sidebar.style.width = w + 'px';
  });
  window.addEventListener('mouseup', () => {
    if (!dragging) return;
    dragging = false;
    handle.classList.remove('dragging');
    document.body.classList.remove('resizing');
    // Breite persistieren.
    try {
      const w = parseInt(sidebar.style.width, 10);
      if (w) localStorage.setItem('sidebarWidth', String(w));
    } catch { /* ignorieren */ }
    // Karte neu ausmessen (Breite hat sich geändert).
    if (state.map) state.map.invalidateSize();
  });
}

// --- Refresh ---------------------------------------------------------------
async function refreshAddresses() {
  state.addresses.A = await appApi.listAddresses('A');
  state.addresses.B = await appApi.listAddresses('B');
  renderAddressList();
  renderMarkers();
}
async function refreshAll() {
  await refreshAddresses();
  await refreshStatusPills();
}

// --- Utils -----------------------------------------------------------------
// v0.8.24: Generischer Bestätigungs-Dialog im App-Design (ersetzt die
// nativen window.confirm-Aufrufe, die im Windows-Style gerendert wurden).
// -> Promise<boolean> (true = OK, false = Abbrechen/Escape/Backdrop).
// opts: { title, text, okText } (alle optional, sinnvolle Defaults).
function confirmDialog(opts = {}) {
  return new Promise((resolve) => {
    const dlg = document.getElementById('dlg-confirm');
    document.getElementById('dlg-confirm-title').textContent = opts.title || 'Bestätigen';
    document.getElementById('dlg-confirm-text').textContent = opts.text || '';
    const okBtn = document.getElementById('dlg-confirm-ok');
    okBtn.textContent = opts.okText || 'OK';
    let settled = false;
    // v0.8.33: openedByMe ist true, sobald DIESER confirmDialog den Dialog
    // geöffnet hat (im setTimeout, kurz vor showModal). Ein veralteter
    // 'close'-Event des vorherigen Dialogs (asynchron ausgeliefert, z. B.
    // „Restore" -> „Abgeleitete Daten neu bauen") findet openedByMe=false
    // und wird ignoriert – sonst würde er den neuen Dialog sofort wieder
    // schließen (settled=true, showModal nie aufgerufen).
    let openedByMe = false;
    let onClose = null;
    const finish = (v) => {
      if (settled) return;
      settled = true;
      openedByMe = false;
      if (onClose) { dlg.removeEventListener('close', onClose); onClose = null; }
      if (dlg.open) dlg.close();
      resolve(v);
    };
    onClose = () => { if (openedByMe) finish(false); };
    dlg.addEventListener('close', onClose);
    okBtn.onclick = () => finish(true);
    document.getElementById('dlg-confirm-cancel').onclick = () => finish(false);
    // v0.8.33: showModal() erst im NÄCHSTEN Task – nach dem ein evtl.
    // veralteter 'close'-Event des vorherigen Dialogs ausgeliefert wurde.
    setTimeout(() => {
      if (!settled) {
        openedByMe = true;
        dlg.showModal();
      }
    }, 0);
  });
}

function esc(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, (c) =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
// app.js ist vollständig gelaufen -> Diagnose-Status "OK" setzen.
if (window.__diag) window.__diag.mark('appJs', 'OK');

let toastTimer = null;
function toast(msg, kind) {
  const el = document.getElementById('toast');
  el.textContent = msg;
  el.className = 'toast ' + (kind || '');
  el.classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.add('hidden'), 4000);
}
