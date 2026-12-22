'use strict';
// Electron-Hauptprozess: Fenster, IPC, Service-Instanz.
const { app, BrowserWindow, ipcMain, dialog } = require('electron');
const os = require('os');
const path = require('path');
const fs = require('fs');
const { Service, BUNDESLAENDER } = require('./services');
const logutil = require('../core/logutil');
const crashlog = require('../core/crashlog');
const matrix = require('../core/matrix');

// --- Pfad-Auflösung (dev vs. portable) ------------------------------------
// v0.8.27: Dev-Pfade für java/osmium sind portabel: zuerst die
// Umgebungsvariablen JAVA_BIN/OSMIUM_BIN (wie in der CI), dann der
// historische Miniforge-Default unter $HOME (funktioniert auf jeder
// Dev-Maschine, kein hartkodeter Benutzername mehr).
function devToolPath(envVar, name) {
  if (process.env[envVar]) return process.env[envVar];
  return path.join(os.homedir(), '.local', 'miniforge3', 'envs', 'osrm', 'bin', name);
}

function resolvePaths() {
  const isDev = !app.isPackaged;
  const projectRoot = isDev ? path.join(__dirname, '..', '..') : path.dirname(process.execPath);
  const dataDir = isDev
    ? path.join(projectRoot, 'data')
    : path.join(path.dirname(process.execPath), 'data'); // neben der .exe (portable)

  const resources = isDev ? path.join(projectRoot, 'resources') : path.join(path.dirname(process.execPath), 'resources');
  const ext = process.platform === 'win32' ? '.exe' : '';

  return {
    isDev,
    dataDir,
    jarPath: path.join(resources, 'osrm', 'graphhopper-web.jar'),
    javaPath: isDev
      ? devToolPath('JAVA_BIN', 'java')
      : path.join(resources, 'jre', 'bin', `java${ext}`),
    osmiumPath: isDev
      ? devToolPath('OSMIUM_BIN', 'osmium')
      : path.join(resources, 'osm', `osmium${ext}`),
  };
}

let win = null;
let service = null;
// PUNKT 9: Letztes Matrix-Ergebnis (für das eigenständige Matrix-Fenster).
let matrixData = null;

function createWindow() {
  // v0.8.19: frameless – der helle Windows-Fensterrahmen + die native
  // Menü-Leiste (File/Edit/View) werden entfernt. Die dunkle Topbar im
  // Renderer wird zur eigenen Titelleiste (ziehbar) mit eigenen
  // Fenster-Buttons (s. window-frame.js). Edit-Shortcuts (Strg+C/V/X)
  // bleiben erhalten, weil das (unsichtbare) Anwendungsmenü aktiv bleibt.
  win = new BrowserWindow({
    width: 1400,
    height: 900,
    title: 'Außendienst Routenplaner',
    frame: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  win.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));
  // v1.0.0-rc10: Renderer-Absturz sichtbar machen + Fenster neu laden
  // (statt still zu sterben / Fenster zu verlieren).
  win.webContents.on('render-process-gone', (_e, details) => {
    try {
      const fs = require('fs');
      const p = resolvePaths();
      fs.appendFileSync(path.join(p.dataDir, 'crash.log'),
        `[${require('../core/logutil').localTs()}] RENDERER GONE: ${JSON.stringify(details)}\n`);
    } catch { /* best-effort */ }
    if (!win.isDestroyed()) win.reload();
  });
  if (process.argv.includes('--dev')) win.webContents.openDevTools();
}

// PUNKT 9: Eigenes, maximiertes Fenster für die A×B-Matrix (passt in die
// schmale Seitenleiste nicht). Lädt matrix.html mit demselben Preload.
function createMatrixWindow() {
  // v0.8.19: frameless (wie das Hauptfenster) – dunkle Titelleiste mit
  // eigenen Fenster-Buttons (s. window-frame.js + matrix.html).
  const mw = new BrowserWindow({
    width: 1280,
    height: 800,
    title: 'Außendienst Routenplaner – Matrix',
    frame: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  mw.maximize();
  mw.loadFile(path.join(__dirname, '..', 'renderer', 'matrix.html'));
  if (process.argv.includes('--dev')) mw.webContents.openDevTools();
}

function send(channel, payload) {
  if (win && !win.isDestroyed()) win.webContents.send(channel, payload);
}

async function initService() {
  const p = resolvePaths();
  service = new Service({
    dataDir: p.dataDir,
    jarPath: p.jarPath,
    javaPath: p.javaPath,
    osmiumPath: p.osmiumPath,
    onLog: (msg) => send('log', { msg, ts: Date.now() }),
    // v0.8.34: Pipeline-Status (label oder null) an den Renderer ->
    // dauerhafter Indikator in der Statusleiste (sichtbar in jedem Tab).
    onPipeline: (label) => send('pipeline:status', { label }),
  });
  return p;
}

// --- IPC-Handler -----------------------------------------------------------
function registerIpc() {
  // Adressen
  ipcMain.handle('addr:list', (_e, setName) => service.listAddresses(setName));
  ipcMain.handle('addr:import', async (_e, setName, filePath, strategy) => {
    const text = fs.readFileSync(filePath, 'utf8');
    return service.importCsv(setName, text, strategy || 'skip');
  });
  ipcMain.handle('addr:importText', (_e, setName, text) => service.importCsv(setName, text));
  // v0.8.25: CSV-Vorschau (Punkt 6) – Main liest die Datei und zählt
  // Zeilen/Duplikate/ohne-PLZ, BEVOR der Import-Dialog die Strategie fragt.
  ipcMain.handle('addr:preview', async (_e, setName, filePath) => {
    const text = fs.readFileSync(filePath, 'utf8');
    return service.previewCsv(setName, text);
  });
  ipcMain.handle('addr:create', (_e, setName, fields) => service.createAddress(setName, fields));
  ipcMain.handle('addr:update', (_e, id, fields) => service.updateAddress(id, fields));
  ipcMain.handle('addr:delete', (_e, id) => service.deleteAddress(id));
  // v0.8.31: Komplettes Set leeren („Alles löschen"). Liefert die Anzahl
  // gelöschter Adressen zurück (für Toast/Bestätigung im Renderer).
  ipcMain.handle('addr:clearSet', (_e, setName) => service.clearSet(setName));
  // v0.8.13: Manueller Pin (Backup, falls Geocoding nicht klappt).
  ipcMain.handle('addr:manualPin', (_e, id, lat, lon) => service.manualPin(id, lat, lon));

  // Geocoding
  ipcMain.handle('geo:buildIndex', (_e, pbfPath) => service.buildGeocodeIndex(pbfPath));
  ipcMain.handle('geo:search', (_e, q) => service.searchAddress(q));
  ipcMain.handle('geo:confirm', (_e, id, result) => service.confirmAddress(id, result));
  // v0.8.23: Fortschritt an die UI durchreichen (Batch-Transaktionen, s.
  // services.geocodeSet) – "Geocoding: 450/1200" statt eingefrorenem Fenster.
  ipcMain.handle('geo:geocodeSet', (_e, setName, force) =>
    service.geocodeSet(setName, force, { onProgress: (p) => send('geo:progress', p) }));
  // v0.8.20: Einzelne Adresse geocodieren (Zielscheiben-Klick).
  ipcMain.handle('geo:geocodeSingle', (_e, id) => service.geocodeSingle(id));
  // v0.8.9: Diagnose einer einzelnen Adresse auf Abruf („Warum offen?").
  ipcMain.handle('geo:diagnose', (_e, addressId) => service.geocodeDiagnose(addressId));

  // OSM-Daten
  ipcMain.handle('osm:download', async (_e, slugs) => {
    return service.downloadBundeslaender(slugs, { onProgress: (p) => send('osm:progress', p) });
  });
  ipcMain.handle('osm:buildMaster', () => service.buildMasterPbf());

  // Bundesland-Erkennung (v0.8.4, offline per PLZ-Vorsilbe)
  ipcMain.handle('bl:plan', () => service.planBundeslaender());
  // v0.8.6: Download-Fortschritt + Phasen (master/geoindex/geocode) an den
  // Renderer durchreichen -> Fortschrittsbalken im Bundesland-Dialog.
  ipcMain.handle('bl:apply', (_e, slugs) =>
    service.applyBundeslaender(slugs, { onProgress: (p) => send('osm:progress', p) }));

  // Daten-Update
  ipcMain.handle('data:updateInfo', () => service.dataUpdateInfo());
  ipcMain.handle('data:update', () => service.updateData({ onProgress: (p) => send('osm:progress', p) }));
  // v0.8.33: Abgeleitete Daten neu bauen (Master → Index → Graph), OHNE
  // OSM-Download. Wichtig nach einem Backup-Restore (s. services
  // .rebuildDerived).
  ipcMain.handle('data:rebuild', () => service.rebuildDerived({ onProgress: (p) => send('osm:progress', p) }));

  // Kartenkacheln (Offline-Cache)
  ipcMain.handle('tile:get', (_e, z, x, y) => service.getTile(z, x, y));
  ipcMain.handle('tile:stats', () => service.tileStats());
  ipcMain.handle('tile:clear', () => service.clearTiles());

  // GraphHopper
  ipcMain.handle('gh:import', () => service.importGraph());
  ipcMain.handle('gh:start', () => service.startRouting());
  ipcMain.handle('gh:stop', () => service.stopRouting());
  ipcMain.handle('gh:status', () => service.routingStatus());

  // Routen & Matrix
  ipcMain.handle('route:calc', (_e, from, to) => service.route(from, to));
  ipcMain.handle('route:calcMany', (_e, from, toPoints, concurrency) =>
    service.routesFrom(from, toPoints, { concurrency }));
  // v0.8.14: Matrix-Daten für das eigenständige Fenster (matrix.html)
  // persistent halten – überleben den Programm-Neustart. Ohne das war
  // „Groß anzeigen" nach einem Neustart leer (matrixData lag nur im
  // Speicher des Main-Prozesses).
  ipcMain.handle('matrix:calc', async (_e, aList, bList, useCache) => {
    // v0.8.14: useCache=false -> Cache ignorieren und neu berechnen.
    // Wichtig, wenn der Cache NULL-Werte enthält (Matrix wurde berechnet,
    // während der Routing-Service gestoppt war -> alle Zellen "–").
    const res = await service.computeMatrix(aList, bList, { useCache: useCache !== false });
    matrixData = { aList, bList, distances: res.distances, times: res.times };
    return res;
  });
  ipcMain.handle('matrix:export', async (_e, aList, bList, result) => {
    const { canceled, filePath } = await dialog.showSaveDialog(win, {
      defaultPath: 'distanzmatrix.csv',
      filters: [{ name: 'CSV', extensions: ['csv'] }],
    });
    if (canceled || !filePath) return null;
    return service.exportMatrixCsv(aList, bList, result, filePath);
  });

  // PUNKT 9: Matrix in eigenem maximierten Fenster anzeigen.
  // Der Renderer übergibt die Daten (aList/bList/distances/times), der
  // Main-Prozess speichert sie und öffnet matrix.html.
  ipcMain.handle('win:openMatrix', (_e, data) => {
    matrixData = data || null;
    createMatrixWindow();
    return true;
  });
  ipcMain.handle('matrix:getData', () => matrixData);
  // v0.8.14: Letzte Matrix aus dem Cache laden (für die Seitenleiste nach
  // einem Neustart). Liefert null, wenn keine passende Matrix gecacht ist.
  // v0.8.23: PAAR-CACHE – auch PARTIELLE Caches werden geladen (nur die
  // fehlenden Zellen sind null). Bisher: loadMatrix() verlangte die exakte
  // volle A×B-Liste; eine neue Adresse in Set B -> kein Restore (obwohl
  // 99 % der Zellen gecacht waren). Jetzt: Teil-Matrix zeigen (null =
  // "noch nicht berechnet"), statt gar nichts.
  ipcMain.handle('matrix:restore', (_e, aList, bList) => {
    try {
      const partial = matrix.loadMatrixPartial(service.db, aList, bList);
      if (partial.missing.length === aList.length * bList.length) return null; // komplett leer
      matrixData = { aList, bList, distances: partial.distances, times: partial.times };
      return { distances: partial.distances, times: partial.times, fromCache: true };
    } catch { return null; }
  });
  // Schließt das AUFRUFENDE Fenster (nur die Matrix, nie das Hauptfenster).
  ipcMain.handle('win:close', (e) => {
    const w = BrowserWindow.fromWebContents(e.sender);
    if (w && w !== win && !w.isDestroyed()) w.close();
  });

  // v0.8.19: Fenster-Buttons der eigenen (frameless) Titelleiste.
  // Minimieren/Maximieren/Schließen für das AUFRUFENDE Fenster.
  ipcMain.handle('win:minimize', (e) => {
    const w = BrowserWindow.fromWebContents(e.sender);
    if (w && !w.isDestroyed()) w.minimize();
  });
  ipcMain.handle('win:toggleMaximize', (e) => {
    const w = BrowserWindow.fromWebContents(e.sender);
    if (!w || w.isDestroyed()) return false;
    if (w.isMaximized()) w.unmaximize(); else w.maximize();
    return w.isMaximized();
  });
  ipcMain.handle('win:isMaximized', (e) => {
    const w = BrowserWindow.fromWebContents(e.sender);
    return !!(w && !w.isDestroyed() && w.isMaximized());
  });
  // Maximierungs-Zustand an den Renderer melden (Icon □/❐), z. B. bei
  // Doppelklick auf die Titelleiste oder Strg+Pfeiltasten.
  ipcMain.on('win:onMaximizedChange', (e, cb) => {
    const w = BrowserWindow.fromWebContents(e.sender);
    if (!w || w.isDestroyed()) return;
    const send = () => w.webContents.send('win:maximizedChange', w.isMaximized());
    w.on('maximize', send);
    w.on('unmaximize', send);
  });
  ipcMain.handle('win:closeAny', (e) => {
    const w = BrowserWindow.fromWebContents(e.sender);
    if (w && !w.isDestroyed()) w.close();
  });

  // Einstellungen & Status
  ipcMain.handle('settings:get', () => service.getSettings());
  ipcMain.handle('settings:set', (_e, partial) => service.setSettings(partial));
  // v0.8.18: „Standard wiederherstellen" (alle Einstellungen auf Defaults).
  ipcMain.handle('settings:reset', () => service.resetSettings());
  ipcMain.handle('status:data', () => service.dataStatus());
  ipcMain.handle('meta:bundeslaender', () => BUNDESLAENDER);

  // App-Version (für die Diagnose / Build-Identifikation)
  ipcMain.handle('app:version', () => app.getVersion());

  // Diagnose-Log: Renderer-Fehler landen in data/diag.log (neben der .exe),
  // damit der Nutzer sie bei Problemen einfach schicken kann.
  // v0.8.9: Auf max. 5 MB begrenzt (logutil.appendLog) – aktuellste Einträge
  // bleiben, älteste werden verworfen. Sonst wächst das Log unbegrenzt.
  ipcMain.handle('diag:log', (_e, entry) => {
    try {
      const p = path.join(path.dirname(process.execPath), 'data', 'diag.log');
      fs.mkdirSync(path.dirname(p), { recursive: true });
      logutil.appendLog(p, entry + '\n');
      return true;
    } catch (e) {
      return false;
    }
  });

  // Dialoge
  ipcMain.handle('dialog:openCsv', async () => {
    const { canceled, filePaths } = await dialog.showOpenDialog(win, {
      filters: [{ name: 'CSV', extensions: ['csv', 'txt'] }],
      properties: ['openFile'],
    });
    return canceled ? null : filePaths[0];
  });
  // v0.8.25: Backup/Restore (Punkt 4).
  // v0.8.32: „Speichern unter"-Dialog mit Datum im Dateinamen (Nutzer-Wunsch:
  // Speicherort direkt beim Anlegen wählen).
  ipcMain.handle('dialog:saveBackup', async () => {
    const d = new Date();
    const stamp = d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') +
      '-' + String(d.getDate()).padStart(2, '0');
    const { canceled, filePath } = await dialog.showSaveDialog(win, {
      title: 'Backup speichern unter…',
      defaultPath: 'aussendienst-backup-' + stamp + '.zip',
      filters: [{ name: 'Backup (Zip)', extensions: ['zip'] }],
    });
    return canceled ? null : filePath;
  });
  ipcMain.handle('dialog:openBackup', async () => {
    const { canceled, filePaths } = await dialog.showOpenDialog(win, {
      title: 'Backup auswählen',
      filters: [{ name: 'Backup (Zip)', extensions: ['zip'] }],
      properties: ['openFile'],
    });
    return canceled ? null : filePaths[0];
  });
  ipcMain.handle('backup:create', (_e, outPath, includeOsm) =>
    service.createBackup(outPath, !!includeOsm));
  ipcMain.handle('backup:inspect', (_e, zipPath) => service.inspectBackup(zipPath));
  // v0.8.32: Kompatibilitäts-Check (Backup-Version gegen App-Version) VOR dem
  // Restore – Defense-in-Depth (der Renderer blockiert bereits im Dialog,
  // hier wird es zusätzlich erzwungen).
  ipcMain.handle('backup:restore', async (_e, zipPath) => {
    const info = await service.inspectBackup(zipPath);
    const compat = info.compatibility;
    if (compat && !compat.compatible) {
      throw new Error('Inkompatibles Backup: ' + compat.reason);
    }
    return service.restoreBackup(zipPath);
  });
  ipcMain.handle('backup:status', () => service.backupStatus());
}

app.whenReady().then(async () => {
  // v0.8.10: Crash-Logging ALLE ERST installieren (noch vor initService),
  // damit auch Fehler bei der Initialisierung in data/crash.log landen.
  // Nutzer-Report 04.12.2026: >1-h-Geocoding-Lauf, Programm "einfach weg"
  // ohne jede Fehlermeldung – ohne diese Handler stirbt der Main-Prozess
  // bei OOM/nativen Crashes still.
  const p = resolvePaths();
  crashlog.init(p.dataDir);
  // v0.8.19: Die native Menü-Leiste (File/Edit/View) verschwindet mit dem
  // frameless-Fenster (frame: false). Das Default-Anwendungsmenü bleibt
  // aktiv (wir setzen es NICHT auf null), damit die Standard-Edit-Shortcuts
  // (Strg+C/V/X, Strg+Z, Strg+A) in den Textfeldern weiter funktionieren.
  await initService();
  registerIpc();
  createWindow();
  // v0.8.22: Routing-Service AUTOMATISCH starten (falls Graph vorhanden).
  // Der Nutzer muss den Service nie manuell starten – er läuft, wenn Routen
  // berechnet werden (ensureRoutingReady startet ihn bei Bedarf). Fehler
  // werden in geocode.log protokolliert (s. services._autoStartRouting).
  service._autoStartRouting();
  app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });
});

app.on('window-all-closed', () => {
  if (service) service.close();
  if (process.platform !== 'darwin') app.quit();
});
