'use strict';
// Preload: sichere Brücke zwischen Renderer und Main (contextBridge).
const { contextBridge, ipcRenderer } = require('electron');

const invoke = (channel, ...args) => ipcRenderer.invoke(channel, ...args);

contextBridge.exposeInMainWorld('api', {
  // Adressen
  listAddresses: (setName) => invoke('addr:list', setName),
  importCsv: (setName, filePath, strategy) => invoke('addr:import', setName, filePath, strategy),
  importCsvText: (setName, text) => invoke('addr:importText', setName, text),
  // v0.8.25: CSV-Vorschau (Punkt 6) – Zeilen/Duplikate/ohne-PLZ vor dem Import.
  previewCsv: (setName, filePath) => invoke('addr:preview', setName, filePath),
  createAddress: (setName, fields) => invoke('addr:create', setName, fields),
  updateAddress: (id, fields) => invoke('addr:update', id, fields),
  deleteAddress: (id) => invoke('addr:delete', id),
  // v0.8.31: Komplettes Set leeren („Alles löschen"). Liefert die Anzahl
  // gelöschter Adressen zurück.
  clearSet: (setName) => invoke('addr:clearSet', setName),
  // v0.8.13: Manueller Pin (Backup, falls Geocoding nicht klappt).
  manualPin: (id, lat, lon) => invoke('addr:manualPin', id, lat, lon),
  openCsvDialog: () => invoke('dialog:openCsv'),

  // Geocoding
  buildGeocodeIndex: (pbfPath) => invoke('geo:buildIndex', pbfPath),
  searchAddress: (q) => invoke('geo:search', q),
  confirmAddress: (id, result) => invoke('geo:confirm', id, result),
  geocodeSet: (setName, force) => invoke('geo:geocodeSet', setName, force),
  // v0.8.23: Geocoding-Fortschritt (Batch-Transaktionen, s. main.js).
  onGeoProgress: (cb) => ipcRenderer.on('geo:progress', (_e, p) => cb(p)),
  // v0.8.20: Einzelne Adresse geocodieren (Zielscheiben-Klick).
  geocodeSingle: (id) => invoke('geo:geocodeSingle', id),
  // v0.8.9: Diagnose einer einzelnen Adresse auf Abruf („Warum offen?").
  geocodeDiagnose: (addressId) => invoke('geo:diagnose', addressId),

  // OSM-Daten
  downloadBundeslaender: (slugs) => invoke('osm:download', slugs),
  buildMaster: () => invoke('osm:buildMaster'),
  onOsmProgress: (cb) => ipcRenderer.on('osm:progress', (_e, p) => cb(p)),

  // Bundesland-Erkennung (v0.8.4, offline per PLZ-Vorsilbe)
  planBundeslaender: () => invoke('bl:plan'),
  applyBundeslaender: (slugs) => invoke('bl:apply', slugs),

  // Daten-Update
  dataUpdateInfo: () => invoke('data:updateInfo'),
  updateData: () => invoke('data:update'),
  // v0.8.33: Abgeleitete Daten neu bauen (Master → Index → Graph), OHNE
  // OSM-Download (wichtig nach einem Backup-Restore).
  rebuildDerived: () => invoke('data:rebuild'),

  // Kartenkacheln (Offline-Cache)
  getTile: (z, x, y) => invoke('tile:get', z, x, y),
  tileStats: () => invoke('tile:stats'),
  clearTiles: () => invoke('tile:clear'),

  // GraphHopper
  importGraph: () => invoke('gh:import'),
  startRouting: () => invoke('gh:start'),
  stopRouting: () => invoke('gh:stop'),
  routingStatus: () => invoke('gh:status'),

  // Routen & Matrix
  calcRoute: (from, to) => invoke('route:calc', from, to),
  calcRoutes: (from, toPoints, concurrency) => invoke('route:calcMany', from, toPoints, concurrency),
  calcMatrix: (aList, bList, useCache) => invoke('matrix:calc', aList, bList, useCache),
  // v0.8.14: Letzte Matrix aus dem Cache wiederherstellen (nach Neustart).
  restoreMatrix: (aList, bList) => invoke('matrix:restore', aList, bList),
  exportMatrix: (aList, bList, result) => invoke('matrix:export', aList, bList, result),

  // PUNKT 9: Matrix in eigenem maximierten Fenster (matrix.html).
  openMatrixWindow: (data) => invoke('win:openMatrix', data),
  getMatrixData: () => invoke('matrix:getData'),
  closeWindow: () => invoke('win:close'),
  // v0.8.19: Fenster-Buttons der eigenen (frameless) Titelleiste.
  minimizeWindow: () => invoke('win:minimize'),
  toggleMaximizeWindow: () => invoke('win:toggleMaximize'),
  isWindowMaximized: () => invoke('win:isMaximized'),
  closeAnyWindow: () => invoke('win:closeAny'),
  onMaximizedChange: (cb) => {
    ipcRenderer.send('win:onMaximizedChange');
    ipcRenderer.on('win:maximizedChange', (_e, max) => cb(max));
  },

  // Einstellungen & Status
  getSettings: () => invoke('settings:get'),
  setSettings: (partial) => invoke('settings:set', partial),
  // v0.8.18: „Standard wiederherstellen" (alle Einstellungen auf Defaults).
  resetSettings: () => invoke('settings:reset'),
  dataStatus: () => invoke('status:data'),
  bundeslaender: () => invoke('meta:bundeslaender'),

  // App-Version
  appVersion: () => invoke('app:version'),

  // v0.8.25: Backup + Restore (Punkt 4).
  saveBackupDialog: () => invoke('dialog:saveBackup'),
  openBackupDialog: () => invoke('dialog:openBackup'),
  createBackup: (outPath, includeOsm) => invoke('backup:create', outPath, includeOsm),
  inspectBackup: (zipPath) => invoke('backup:inspect', zipPath),
  restoreBackup: (zipPath) => invoke('backup:restore', zipPath),
  backupStatus: () => invoke('backup:status'),

  // Diagnose-Log (data/diag.log)
  diagLog: (entry) => invoke('diag:log', entry),

  // Logs
  onLog: (cb) => ipcRenderer.on('log', (_e, p) => cb(p)),
  // v0.8.34: Pipeline-Status (label oder null) -> Indikator in der
  // Statusleiste (sichtbar in jedem Tab).
  onPipelineStatus: (cb) => ipcRenderer.on('pipeline:status', (_e, p) => cb(p && p.label)),
});
