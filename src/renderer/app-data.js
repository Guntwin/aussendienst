'use strict';
// Renderer – Daten-Pipeline: OSM-Download, Master-Daten, Geocoding-Index,
// Routing-Graph, Daten-Update, Kachel-Cache, Status-Pills und die
// Bundesland-Erkennung (Nachladen fehlender Bundesländer per PLZ-Vorsilbe).
// Lade-Reihenfolge (index.html): diag.js → leaflet.js → … → app-data.js → app.js.

function initDataPanel() {
  // v0.8.34: Pipeline-Status-Indikator (Statusleiste, jeder Tab).
  appApi.onPipelineStatus(setPipelinePill);
  appApi.bundeslaender().then((bls) => {
    const wrap = document.getElementById('bl-list');
    wrap.innerHTML = ''; // Defensive: vor dem Rendern leeren (kein Duplizieren)
    for (const bl of bls) {
      const label = document.createElement('label');
      label.innerHTML = `<input type="checkbox" value="${bl.slug}"> ${bl.name}`;
      wrap.appendChild(label);
    }
  });
  document.getElementById('btn-dl').addEventListener('click', onDownload);
  document.getElementById('btn-wizard').addEventListener('click', () => openWizard());
  document.getElementById('btn-saum').addEventListener('click', () => maybeOfferBundeslaender(true));
  document.getElementById('btn-update').addEventListener('click', onUpdateData);
  // v0.8.33: Abgeleitete Daten neu bauen (Master → Index → Graph), OHNE
  // OSM-Download – wichtig nach einem Backup-Restore.
  // v0.8.33: Pfeilfunktion – sonst landet das Click-Event als 1. Argument in
  // onRebuild() und wird zu skipConfirm (truthy) -> Bestätigungs-Dialog
  // würde übersprungen.
  document.getElementById('btn-rebuild').addEventListener('click', () => onRebuild());
  document.getElementById('btn-clear-tiles').addEventListener('click', async () => {
    // v0.8.24: App-Dialog statt natives window.confirm (Windows-Style).
    const ok = await confirmDialog({
      title: 'Kachel-Cache leeren',
      text: 'Kachel-Cache leeren? (gesehene Kacheln werden neu geladen)',
      okText: 'Leeren',
    });
    if (!ok) return;
    const res = await appApi.clearTiles();
    toast('Kachel-Cache geleert (' + res.count + ' verblieben)', 'ok');
    await refreshDataStatus();
  });
  // v0.8.25: Backup + Restore (Punkt 4).
  document.getElementById('btn-backup').addEventListener('click', openBackupDialog);
  document.getElementById('btn-restore').addEventListener('click', onRestore);
  refreshBackupStatus();
  // v0.8.21: Die Pipeline-Buttons 1 (Master), 2 (Geocoding-Index) und
  // 3 (Graph) sind entfernt – Master + Index laufen automatisch, der
  // Graph-Import ist Teil von „Daten aktualisieren“.
  // v0.8.22: Auch der Routing-Service-Button ist weg – der Service startet
  // automatisch (beim App-Start und bei Bedarf, s. services
  // ._autoStartRouting). Es gibt im Daten-Tab keine Pipeline-Buttons mehr.
}

async function onDownload() {
  const slugs = [...document.querySelectorAll('#bl-list input:checked')].map((i) => i.value);
  if (slugs.length === 0) { toast('Kein Bundesland ausgewählt', 'err'); return; }
  toast(`Lade ${slugs.length} Bundesländer…`, 'ok');
  try {
    await appApi.downloadBundeslaender(slugs);
    // v0.8.6: Nach dem Download automatisch Master + Geocoding-Index neu
    // bauen (schnell, osmium). Der Routing-Graph bleibt manuell (Schritt 3).
    await autoBuildIndex();
  } catch (e) { toast('Fehler: ' + e.message, 'err'); }
}

// v0.8.6: true, während applyBundeslaender (Bundesland-Dialog, "Jetzt laden")
// läuft. Steuert, ob der Fortschritt im Bundesland-Dialog oder im Daten-Tab
// angezeigt wird.
let blOfferApplying = false;
// Timer für das automatische Ausblenden des globalen Fortschrittsbalkens
// (100 % erreicht). Wird bei Bedarf abgebrochen (z. B. wenn danach ein
// Index-Aufbau den Balken weiter belegt).
let progressHideTimer = null;
function hideProgressSoon() {
  clearTimeout(progressHideTimer);
  progressHideTimer = setTimeout(() => {
    document.getElementById('osm-progress').classList.add('hidden');
    const phaseEl = document.getElementById('osm-phase');
    if (phaseEl) phaseEl.classList.add('hidden');
  }, 1500);
}

// Phasen-Text für die Build-Schritte nach dem Download (kein Byte-Fortschritt).
function phaseLabel(phase) {
  switch (phase) {
    case 'master': return 'Master-Daten werden zusammengeführt…';
    case 'geoindex': return 'Geocoding-Index wird gebaut…';
    case 'geocode': return 'Adressen werden geocodet…';
    // v0.8.12: Nachladen eines Bundeslands baut auch den Routing-Graph neu
    // (sonst keine Routen ins neue Bundesland).
    case 'graph': return 'Routing-Graph wird neu importiert…';
    // v0.8.16: Import fehlgeschlagen – Routing läuft auf dem alten Graph.
    case 'graphError': return '⚠️ Graph-Import fehlgeschlagen – Routing läuft auf dem alten Graph (ohne neue Bundesländer)';
    default: return 'Arbeite…';
  }
}

// v0.8.23 (Punkt 10): Download-Fortschritt. Zwei Formate:
//   - NEU (paralleler Download, _downloadSlugs):
//     { received, total, overallPct, doneCount, totalCount }
//     -> EIN Balken über ALLE Dateien (läuft zusammen, statt pro Datei zu
//        springen). Text: "Lade 2/3 Bundesländer – 45 %".
//   - ALT (pro Bundesland, z. B. ältere Stubs): { received, total, slug, index, count }.
// -> { pct, text }
function dlProgress(p) {
  if (p.overallPct != null || p.totalCount != null) {
    const pct = p.overallPct != null ? p.overallPct
      : (p.total ? Math.round((p.received / p.total) * 100) : 0);
    return { pct, text: `Lade ${p.doneCount || 0}/${p.totalCount || 0} Bundesländer – ${pct} %` };
  }
  const pct = p.total ? Math.round((p.received / p.total) * 100) : 0;
  return {
    pct,
    text: p.slug ? `Lade ${p.slug} (${(p.index || 0) + 1}/${p.count || 1}) – ${pct} %` : 'Lade…',
  };
}

function onOsmProgress(p) {
  const dp = dlProgress(p);
  // Es gibt drei Fortschrittsbalken, die denselben Ereignisstrom zeigen –
  // je nach offenem Dialog läuft genau EINER (sonst mehrere übereinander):
  //   1. Bundesland-Dialog (Nachladen, #dlg-bl-offer) – nur während applyBundeslaender
  //   2. Wizard (Schritt 2, #wiz-dl-progress)
  //   3. global im Daten-Tab (#osm-progress)
  const blDlg = document.getElementById('dlg-bl-offer');
  const blOpen = !!(blDlg && blDlg.open && blOfferApplying);
  const wizDlg = document.getElementById('dlg-wizard');
  const wizOpen = !!(wizDlg && wizDlg.open);
  const global = document.getElementById('osm-progress');

  if (blOpen) {
    global.classList.add('hidden');
    const wrap = document.getElementById('bl-offer-progress-wrap');
    const bar = document.getElementById('bl-offer-progress');
    const text = document.getElementById('bl-offer-progress-text');
    wrap.classList.remove('hidden');
    if (p.phase === 'done') {
      bar.classList.remove('indeterminate');
      bar.querySelector('.bar').style.width = '100%';
      text.textContent = 'Fertig';
    } else if (p.phase) {
      // Build-Phase (Master/Geocoding/Geocoding-Index): kein Byte-Fortschritt
      // -> unbestimmter (laufender) Balken + Phasen-Text.
      bar.classList.add('indeterminate');
      text.textContent = phaseLabel(p.phase);
    } else {
      bar.classList.remove('indeterminate');
      bar.querySelector('.bar').style.width = dp.pct + '%';
      text.textContent = dp.text;
    }
    return;
  }
  // Bundesland-Dialog nicht aktiv: sein Balken ausblenden (falls noch sichtbar).
  const blWrap = document.getElementById('bl-offer-progress-wrap');
  if (blWrap) blWrap.classList.add('hidden');

  if (wizOpen) {
    global.classList.add('hidden'); // Daten-Tab-Balken ausblenden
    const wiz = document.getElementById('wiz-dl-progress');
    if (wiz) {
      wiz.classList.remove('hidden');
      wiz.querySelector('.bar').style.width = dp.pct + '%';
      document.getElementById('wiz-dl-text').textContent = dp.text;
    }
  } else {
    // Daten-Tab (Download + Update): nur der globale Balken.
    global.classList.remove('hidden');
    const phaseEl = document.getElementById('osm-phase');
    if (p.phase) {
      // v0.8.14: Build-Phasen (Master/Geocoding/Graph/Geocoding) haben keinen
      // Byte-Fortschritt -> unbestimmter Balken + Phasen-Text. Ohne das
      // blendet der Balken nach dem Download aus und der LANGSTE Schritt
      // (Graph-Bau) lief unsichtbar (Nutzer: "Programm sehr langsam, kein
      // Feedback, Fenster schließt sich").
      global.classList.add('indeterminate');
      global.querySelector('.bar').style.width = '0%';
      if (phaseEl) {
        phaseEl.textContent = phaseLabel(p.phase);
        phaseEl.classList.remove('hidden');
      }
    } else {
      global.classList.remove('indeterminate');
      global.querySelector('.bar').style.width = dp.pct + '%';
      if (phaseEl) phaseEl.classList.add('hidden');
      if (dp.pct >= 100) hideProgressSoon();
    }
  }
}

// v0.8.6: Automatisch Master + Geocoding-Index neu bauen, nachdem sich die
// OSM-Daten geändert haben (Download / Update). Diese zwei Schritte sind
// schnell (osmium, Sekunden) und müssen NACH JEDEM Daten-Änderung laufen,
// sonst ist der Index veraltet (Nutzer-Frage: "Sollten die Schritte nicht
// automatisch angestoßen werden?"). Der Routing-Graph-Import bleibt MANUELL
// (Schritt 3): er ist langsam + RAM-hungrig (16–32 GB) und muss nicht nach
// jedem Download neu.
async function autoBuildIndex() {
  const global = document.getElementById('osm-progress');
  clearTimeout(progressHideTimer);
  global.classList.remove('hidden');
  global.classList.add('indeterminate');
  global.querySelector('.bar').style.width = '0%';
  try {
    await appApi.buildMaster();
    global.querySelector('.bar').style.width = '50%';
    const n = await appApi.buildGeocodeIndex();
    global.querySelector('.bar').style.width = '100%';
    toast(`Index aktualisiert: Master + ${n} Straßen`, 'ok');
  } catch (e) {
    toast('Index-Aufbau fehlgeschlagen: ' + e.message, 'err');
  } finally {
    global.classList.remove('indeterminate');
    hideProgressSoon();
    refreshDataStatus();
  }
}

async function refreshDataStatus() {
  const d = await appApi.dataStatus();
  const el = document.getElementById('data-status');
  el.innerHTML = `
    <b>Bundesländer:</b> ${d.bundeslaender.length ? d.bundeslaender.join(', ') : '–'}<br>
    <b>Master-Daten:</b> ${d.hasMaster ? (d.masterSize / 1048576).toFixed(0) + ' MB' : 'fehlt'}<br>
    <b>Routing-Graph:</b> ${d.hasGraph ? 'vorhanden' : 'fehlt'}<br>
    <b>Geocoding:</b> ${d.geoStreets} Straßen, ${d.geoHouseNumbers} Hausnummern<br>
    <b>Kachel-Cache:</b> ${d.tiles ? d.tiles.count + ' Kacheln (' + (d.tiles.bytes / 1048576).toFixed(1) + ' MB)' : '–'}<br>
    <b>Adressen:</b> A ${d.counts.aGeo}/${d.counts.a} geocodet · B ${d.counts.bGeo}/${d.counts.b} geocodet`;
  // v0.8.9: Assistent-Button nur anzeigen, solange die Daten unvollständig
  // sind. Bei kompletten Daten (Master + Graph + Geocoding-Index) macht der
  // Neuaufbau-Assistent keinen Sinn mehr -> ausblenden.
  const wizBtn = document.getElementById('btn-wizard');
  if (wizBtn) wizBtn.classList.toggle('hidden', hasCompleteData(d));
  refreshStatusPills();
  refreshUpdateStatus();
  refreshBackupStatus();
  // Geladene Gebiete verändert? -> Karten-Begrenzung aktualisieren.
  applyDataArea();
}

async function refreshStatusPills() {
  const d = await appApi.dataStatus();
  const r = await appApi.routingStatus();
  setPill('pill-graph', d.hasGraph, 'Graph: ' + (d.hasGraph ? '✓' : '–'));
  setPill('pill-routing', r.running, 'Service: ' + (r.running ? 'läuft' : 'stopp'));
  setPill('pill-geo', d.geoStreets > 0, 'Geocoding: ' + (d.geoStreets > 0 ? d.geoStreets + ' Str.' : '–'));
}
function setPill(id, ok, text) {
  const el = document.getElementById(id);
  el.textContent = text;
  el.className = 'pill ' + (ok ? 'ok' : '');
}

// v0.8.34: Dauerhafter „Operation läuft"-Indikator in der Statusleiste
// (sichtbar in JEDEM Tab). Wird vom Main-Prozess gesteuert (pipeline:status,
// s. services._acquirePipeline/_releasePipeline) – nicht vom Renderer.
// Ohne das sah der Nutzer bei langen Operationen (Graph-Import: Minuten)
// auf anderen Tabs nur „Graph: –" + „Service: Stop" und dachte, die App
// wäre fertig/defekt (Nutzer-Report: nach Restore-Neubau Matrix-Fehler,
// weil der Import noch lief). label = null -> ausblenden.
function setPipelinePill(label) {
  const el = document.getElementById('pill-pipeline');
  if (!el) return;
  if (!label) {
    el.classList.add('hidden');
    el.textContent = '⏳ … läuft';
    return;
  }
  el.textContent = '⏳ ' + label + ' läuft';
  el.title = 'Daten-Operation läuft: ' + label + ' – bitte warten, bis sie fertig ist';
  el.classList.remove('hidden');
}

// --- v0.8.25: Backup + Restore (Punkt 4) -----------------------------------
// app.db enthält den kompletten Kern-Datensatz (Adressen, Matrix-Cache,
// Einstellungen, Geocoding-Index) – bei Laptop-Crash/Defekt wäre das weg.
// Backup = Zip (app.db immer, OSM optional). Restore ersetzt die Daten und
// öffnet die DB neu (s. services.restoreBackup).
function fmtBytes(n) {
  if (n == null) return '–';
  if (n < 1024) return n + ' B';
  if (n < 1048576) return (n / 1024).toFixed(0) + ' KB';
  return (n / 1048576).toFixed(1) + ' MB';
}

async function refreshBackupStatus() {
  const el = document.getElementById('backup-status');
  if (!el) return;
  try {
    const s = await appApi.backupStatus();
    el.innerHTML = `Datenbank (Kern-Daten): <b>${fmtBytes(s.dbBytes)}</b>` +
      (s.osmCount ? ` · OSM: ${s.osmCount} Datei(en), ${fmtBytes(s.osmBytes)}` : ' · keine OSM-Daten');
  } catch {
    el.textContent = 'Backup-Status nicht verfügbar.';
  }
}

// v0.8.25: „Backup erstellen": OSM optional, dann erzeugen.
// v0.8.32: Der „Speichern unter"-Dialog geht DIREKT auf (Nutzer-Wunsch:
// Speicherort beim Anlegen wählen). OSM-Checkbox + Bestätigung bleiben im
// App-Dialog; der Pfad kommt aus dem Save-Dialog.
async function openBackupDialog() {
  // OSM-Checkbox nur anbieten, wenn OSM-Daten vorhanden sind.
  const osmChk = document.getElementById('backup-include-osm');
  let hasOsm = false;
  try {
    const s = await appApi.backupStatus();
    hasOsm = s.osmCount > 0;
  } catch { }
  osmChk.disabled = !hasOsm;
  osmChk.checked = false;
  // v0.8.32: „Speichern unter" direkt (Main öffnet den Save-Dialog mit
  // Datum im Dateinamen). Abbrechen -> nichts passiert.
  const outPath = await appApi.saveBackupDialog();
  if (!outPath) return;
  const dlg = document.getElementById('dlg-backup');
  const pathEl = document.getElementById('backup-path');
  const okBtn = document.getElementById('backup-ok');
  pathEl.value = outPath;
  okBtn.disabled = false;
  let settled = false;
  const finish = (doIt) => {
    if (settled) return;
    settled = true;
    if (dlg.open) dlg.close();
    if (doIt) runBackup();
  };
  dlg.addEventListener('close', () => finish(false), { once: true });
  document.getElementById('backup-cancel').onclick = () => finish(false);
  okBtn.onclick = () => finish(true);
  dlg.showModal();
}

async function runBackup() {
  const pathEl = document.getElementById('backup-path');
  const includeOsm = document.getElementById('backup-include-osm').checked;
  const outPath = pathEl.value.trim();
  if (!outPath) { toast('Bitte eine Ziel-Datei wählen', 'err'); return; }
  const btn = document.getElementById('btn-backup');
  btn.disabled = true;
  toast('Backup wird erstellt…', 'ok');
  try {
    const res = await appApi.createBackup(outPath, includeOsm);
    toast('Backup erstellt: ' + res.path + ' (' + fmtBytes(res.bytes) + ')', 'ok');
    await refreshBackupStatus();
  } catch (e) {
    toast('Backup fehlgeschlagen: ' + e.message, 'err');
  } finally {
    btn.disabled = false;
  }
}

// „Restore": Zip wählen -> Inhalt validieren (app.db muss drin sein) ->
// Bestätigung (Daten werden ERSETZT) -> Restore -> UI komplett neu laden.
async function onRestore() {
  const file = await appApi.openBackupDialog();
  if (!file) return;
  // Validierung: Zip öffnen, app.db muss enthalten sein.
  let info;
  try {
    info = await appApi.inspectBackup(file);
  } catch (e) {
    toast('Backup ungültig: ' + e.message, 'err');
    return;
  }
  const hasDb = (info.entries || []).some((e) => e.name === 'app.db');
  if (!hasDb) {
    toast('Backup ungültig: app.db fehlt im Zip.', 'err');
    return;
  }
  // v0.8.32: Kompatibilitätsprüfung (Backup-Version gegen aktuelle App).
  // Ein Backup aus einer NEUEN Version wird blockiert (App erst aktualisieren).
  const compat = info.compatibility;
  if (compat && !compat.compatible) {
    toast('Inkompatibles Backup: ' + compat.reason, 'err');
    return;
  }
  const osmEntries = (info.entries || []).filter((e) => e.name.startsWith('osm/')).length;
  const created = info.info && info.info.created
    ? new Date(info.info.created).toLocaleString('de-DE') : 'unbekannt';
  const compatLine = compat
    ? '\nVersion: v' + (compat.backupVersion || 'unbekannt') + ' (App: v' + compat.currentVersion + ')\n' + compat.reason
    : '';
  const ok = await confirmDialog({
    title: 'Restore',
    text: 'Daten aus dem Backup wiederherstellen?\n\n' + file +
      '\nErstellt: ' + created +
      '\nInhalt: ' + (info.entries || []).length + ' Datei(en)' +
      (osmEntries ? ' (inkl. ' + osmEntries + ' OSM-Datei(en))' : '') +
      compatLine +
      '\n\nACHTUNG: Die aktuellen Daten (Adressen, Matrix-Cache, Einstellungen' +
      (osmEntries ? ', OSM-Daten' : '') + ') werden ERSETZT.',
    okText: 'Restore',
  });
  if (!ok) return;
  toast('Restore läuft…', 'ok');
  try {
    const res = await appApi.restoreBackup(file);
    // Nach dem Restore sind DB + ggf. OSM-Daten neu -> komplette UI-Aktualisierung.
    await refreshAll();
    await refreshDataStatus();
    toast('Restore abgeschlossen' + (res.routingRestarted ? ' (Routing neu gestartet)' : ''), 'ok');
    // v0.8.33: Nach dem Restore den Neubau der abgeleiteten Daten anbieten
    // (der lokale Routing-Graph ist nicht im Backup und kann veraltet sein).
    await offerRebuildAfterRestore();
  } catch (e) {
    toast('Restore fehlgeschlagen: ' + e.message, 'err');
  }
}

// --- Daten-Update ----------------------------------------------------------
function fmtDate(iso) {
  if (!iso) return '–';
  const d = new Date(iso);
  return d.toLocaleDateString('de-DE') + ' ' + d.toLocaleTimeString('de-DE', { hour: '2-digit', minute: '2-digit' });
}

async function refreshUpdateStatus() {
  const el = document.getElementById('update-status');
  if (!el) return;
  const info = await appApi.dataUpdateInfo();
  el.textContent = `Letztes Update: ${fmtDate(info.last)} · Intervall: ${info.intervalDays} Tage` +
    (info.due ? ' · ⚠️ Update fällig' : ' · aktuell');
  el.style.color = info.due ? 'var(--warn)' : '';
}

async function onUpdateData() {
  // v0.8.24: App-Dialog statt natives window.confirm (Windows-Style).
  const ok = await confirmDialog({
    title: 'Kartendaten aktualisieren',
    text: 'Kartendaten aktualisieren? (Download + Graph-Bau, kann dauern)',
    okText: 'Aktualisieren',
  });
  if (!ok) return;
  const btn = document.getElementById('btn-update');
  btn.disabled = true;
  toast('Daten werden aktualisiert… (kann dauern)', 'ok');
  document.getElementById('osm-progress').classList.remove('hidden');
  try {
    const res = await appApi.updateData();
    // v0.8.16: Graph-Import-Fehler klar melden (Routing läuft auf altem Graph).
    if (res && res.graphError) {
      toast('Daten aktualisiert, ABER Graph-Import fehlgeschlagen – Routing ' +
        'läuft auf dem alten Graph. Bitte „Daten aktualisieren" erneut ausführen.', 'err');
    } else {
      toast('Daten aktualisiert', 'ok');
    }
    await refreshAddresses();
    await refreshDataStatus();
  } catch (e) {
    toast('Update fehlgeschlagen: ' + e.message, 'err');
  } finally {
    btn.disabled = false;
    hideProgressSoon();
  }
}

// v0.8.33: Abgeleitete Daten neu bauen (Master → Geocoding-Index → Graph →
// Routing), OHNE OSM-Download. Wichtig nach einem Backup-Restore: app.db
// (inkl. Geocoding-Index + Matrix-Cache) kommt aus dem Backup, der lokale
// Routing-Graph (graph/) aber aus den ALTEN OSM-Daten -> Matrix/Routen
// schlagen fehl. Der Neubau baut alles aus den vorhandenen PBFs neu.
// skipConfirm: true, wenn der Aufrufer bereits gefragt hat (Restore-Angebot).
async function onRebuild(skipConfirm = false) {
  if (!skipConfirm) {
    // v1.0.0-rc11: Explizite Stunden-Warnung (Nutzer-Wunsch) – bei vielen
    // Bundesländern dauert der Neubau mehrere Stunden. Abbrechen/Fortsetzen.
    const ok = await confirmDialog({
      title: 'Abgeleitete Daten neu bauen',
      text: 'Dieser Vorgang wird mehrere Stunden dauern. Master-Daten, ' +
        'Geocoding-Index und Routing-Graph werden aus den VORHANDENEN ' +
        'OSM-Daten neu gebaut (ohne Download). Sind Sie sich sicher?',
      okText: 'Fortsetzen',
    });
    if (!ok) return;
  }
  const btn = document.getElementById('btn-rebuild');
  btn.disabled = true;
  toast('Abgeleitete Daten werden neu gebaut… (kann dauern)', 'ok');
  document.getElementById('osm-progress').classList.remove('hidden');
  try {
    const res = await appApi.rebuildDerived();
    if (res && res.graphError) {
      toast('Neubau, ABER Graph-Import fehlgeschlagen – Routing läuft auf ' +
        'dem alten Graph. Bitte erneut ausführen.', 'err');
    } else {
      toast('Abgeleitete Daten neu gebaut (Master + Geocoding-Index + Graph)', 'ok');
    }
    await refreshAddresses();
    await refreshDataStatus();
  } catch (e) {
    toast('Neubau fehlgeschlagen: ' + e.message, 'err');
  } finally {
    btn.disabled = false;
    hideProgressSoon();
  }
}

// v0.8.33: Nach dem Restore den Neubau der abgeleiteten Daten anbieten.
// Der lokale Routing-Graph (graph/) ist NICHT im Backup – er wurde aus den
// Daten VOR dem Restore gebaut und kann veraltet sein (Matrix/Routen
// fehlerhaft). Der Nutzer bekommt den Hinweis + das Angebot, sofort zu bauen.
async function offerRebuildAfterRestore() {
  let st = null;
  try { st = await appApi.dataStatus(); } catch { }
  const hasGraph = !!(st && st.hasGraph);
  const text = (hasGraph
    ? 'Der lokale Routing-Graph wurde NICHT vom Backup übernommen (er stammt ' +
      'aus den Daten VOR dem Restore) und kann veraltet sein – Matrix und ' +
      'Routen können dadurch fehlerhaft sein.\n\n'
    : 'Der lokale Routing-Graph fehlt (Backups enthalten ihn nicht). Ohne ihn ' +
      'funktionieren Matrix und Routen nicht.\n\n') +
    'Abgeleitete Daten jetzt neu bauen (Master + Geocoding-Index + Graph, ' +
    'ohne Download)?';
  const ok = await confirmDialog({
    title: 'Abgeleitete Daten neu bauen',
    text,
    okText: 'Jetzt neu bauen',
  });
  if (ok) onRebuild(true);
}

// --- Bundesland-Erkennung (v0.8.4, offline per PLZ-Vorsilbe) ----------------
// Nach dem Geocoding: Adressen, die nicht geocodet wurden, werden OFFLINE
// über die PLZ-Vorsilbe einem Bundesland zugeordnet (src/core/plz.js).
// Fehlt das Bundesland im geladenen Datensatz, wird es zum Nachladen
// (Geofabrik) angeboten – ohne jeden Online-Dienst.
//
// Grenze-PLZ-Vorsilben (z. B. 07xxx = Thüringen + Sachsen) liefern mehrere
// Kandidaten – der Nutzer wählt. Bereits geladene Bundesländer werden
// nicht vorgeschlagen (lean).
// fromButton: manueller Klick (Daten-Tab) -> bei leerem Ergebnis Feedback
// per Toast; nach dem Geocoding bleibt es still (der Geocoding-Toast
// reicht).
async function maybeOfferBundeslaender(fromButton = false) {
  // v0.8.16: Die Zählung ist bewusst über BEIDE Sets (A+B) und zählt ALLE
  // Adressen ohne Koordinaten (pending + not_found) – nicht nur die, die im
  // letzten Geocoding-Lauf fehlgeschlagen sind. Das ist für die
  // Bundesland-Erkennung richtig (welches BL fehlt insgesamt?), war aber
  // verwirrend, weil der Nutzer "wieviel haben gerade nicht geklappt?"
  // erwartet. -> Aufschlüsselung pro Set + klarere Formulierung.
  const isMissing = (a) => a.geocode_status === 'pending' || a.geocode_status === 'not_found';
  const missingA = (state.addresses.A || []).filter(isMissing);
  const missingB = (state.addresses.B || []).filter(isMissing);
  const missing = [...missingA, ...missingB];
  if (missing.length === 0) {
    if (fromButton) toast('Keine fehlenden Adressen', 'ok');
    return;
  }

  let plan;
  try {
    plan = await appApi.planBundeslaender();
  } catch (e) {
    toast('Bundesland-Erkennung fehlgeschlagen: ' + e.message, 'err');
    return;
  }
  const suggest = plan.suggest || [];
  const nohelp = plan.nohelp || [];
  if (suggest.length === 0 && nohelp.length === 0) {
    if (fromButton) toast('Alle Bundesländer sind bereits geladen', 'ok');
    return;
  }

  document.getElementById('bl-offer-count').textContent = missing.length;
  // v0.8.16: Aufschlüsselung pro Set, damit der Nutzer sieht, dass die Zahl
  // über beide Sets (A+B) geht und ALLE offenen Adressen zählt (nicht nur
  // die des letzten Geocoding-Laufs).
  const detail = document.getElementById('bl-offer-count-detail');
  if (detail) {
    const parts = [];
    if (missingA.length) parts.push('Set A: ' + missingA.length);
    if (missingB.length) parts.push('Set B: ' + missingB.length);
    detail.textContent = parts.length ? '(' + parts.join(', ') + ', beide Sets zusammen)' : '';
  }

  // v0.8.8: Hinweis auf die Geocoding-Log-Datei. Dort steht die Diagnose zu
  // den "offenen" Adressen (Suchstufen, Index-Statistik, ähnliche Straßen) –
  // für den Nutzer teilbar, ohne Dev-Console.
  try {
    const d = await appApi.dataStatus();
    const hint = document.getElementById('bl-offer-log-hint');
    if (d && d.logPath) {
      hint.innerHTML = 'Details zu den offenen Adressen: <code>' + esc(d.logPath) + '</code> (Geocoding-Log, für Support teilbar).';
      hint.classList.remove('hidden');
    } else {
      hint.classList.add('hidden');
    }
  } catch { /* Hinweis ist optional – kein Crash. */ }

  // Sektion 1: fehlende Bundesländer (nachladbar).
  const list = document.getElementById('bl-offer-list');
  list.innerHTML = '';
  for (const b of suggest) {
    const el = document.createElement('label');
    el.className = 'bl-offer-item';
    el.innerHTML = `
      <input type="checkbox" checked value="${esc(b.slug)}">
      <div>
        <div class="rname">${esc(b.name)}</div>
        <div class="rsub">${b.count} Adresse(n) · z. B. ${esc((b.addrs || []).slice(0, 3).join(', '))}${b.addrs.length > 3 ? ' …' : ''}</div>
      </div>`;
    list.appendChild(el);
  }
  document.getElementById('bl-offer-suggest-wrap').classList.toggle('hidden', suggest.length === 0);

  // Sektion 2: kein Nachladen möglich (keine/ungültige PLZ).
  const nohelpList = document.getElementById('bl-offer-nohelp');
  nohelpList.innerHTML = '';
  for (const n of nohelp) {
    const el = document.createElement('div');
    el.className = 'bl-offer-item';
    el.innerHTML = `<b>${esc(n.address.ext_id || '#' + n.address.id)}</b> · ${esc(n.address.street)} · ${esc(n.address.plz || '')} ${esc(n.address.ort || '')} ` +
      '<span class="sub">keine gültige PLZ – Bundesland nicht erkennbar</span>';
    nohelpList.appendChild(el);
  }
  document.getElementById('bl-offer-nohelp-wrap').classList.toggle('hidden', nohelp.length === 0);

  const applyBtn = document.getElementById('bl-offer-apply');
  applyBtn.disabled = suggest.length === 0;
  applyBtn.onclick = async () => {
    const chosen = [...list.querySelectorAll('input:checked')].map((i) => i.value);
    if (chosen.length === 0) return;
    // v0.8.6: Dialog BLEIBT offen – der Fortschritt (Download + Master +
    // Geocoding) wird im Dialog angezeigt. Ohne das wusste der Nutzer nicht,
    // ob überhaupt geladen wird.
    blOfferApplying = true;
    applyBtn.disabled = true;
    document.getElementById('bl-offer-progress-wrap').classList.remove('hidden');
    document.getElementById('bl-offer-progress-text').textContent =
      `Lade ${chosen.length} Bundesland…`;
    document.getElementById('bl-offer-progress').classList.add('indeterminate');
    document.querySelector('#bl-offer-progress .bar').style.width = '0%';
    try {
      const res = await appApi.applyBundeslaender(chosen);
      toast(`Bundesland fertig: ${res.loaded.join(', ')} · ${res.geocoded} geocodet, ${res.stillMissing} offen` +
        (res.graphError ? ' · ⚠️ Graph-Import fehlgeschlagen (Routing auf altem Graph)' : ''),
        res.stillMissing || res.graphError ? 'warn' : 'ok');
      await refreshAddresses();
      await refreshDataStatus();
      // Kurze Pause, damit der Nutzer "Fertig" sieht, dann Dialog schließen.
      setTimeout(() => document.getElementById('dlg-bl-offer').close(), 1200);
    } catch (e) {
      toast('Bundesland-Nachladen fehlgeschlagen: ' + e.message, 'err');
      document.getElementById('bl-offer-progress-text').textContent = 'Fehler – siehe Meldung';
    } finally {
      blOfferApplying = false;
      applyBtn.disabled = false;
      document.getElementById('bl-offer-progress').classList.remove('indeterminate');
      // Balken zurücksetzen, falls der Dialog erneut geöffnet wird.
      document.querySelector('#bl-offer-progress .bar').style.width = '0%';
    }
  };
  document.getElementById('bl-offer-cancel').onclick = () => document.getElementById('dlg-bl-offer').close();
  document.getElementById('dlg-bl-offer').showModal();
}
