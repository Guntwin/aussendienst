'use strict';
// Service-Layer: verbindet die Core-Module (db, addresses, geocoder, routing,
// osm, matrix) und stellt die Geschäftslogik für den Electron-Main-Prozess bereit.
// Reines Node.js (kein Electron) → headless testbar.
const path = require('path');
const fs = require('fs');
const os = require('os');
const dbmod = require('../core/db');
const addr = require('../core/addresses');
const geocoder = require('../core/geocoder');
const osm = require('../core/osm');
const gh = require('../core/routing/graphhopper');
const matrix = require('../core/matrix');
const backup = require('../core/backup');
const logutil = require('../core/logutil');
const crashlog = require('../core/crashlog');

// App-Version (für User-Agent etc.) – aus package.json, damit sie nie
// hartkodiert veraltet. Fallback, falls package.json nicht lesbar ist.
const APP_VERSION = (() => {
  try {
    return require('../../package.json').version;
  } catch { return '0.0.0'; }
})();

const DEFAULTS = {
  // OSM.de statt OSM.org: tile.openstreetmap.org blockt aggressiv (403,
  // "nicht für Produktivbetrieb") – je nach IP/Netzwerk. OSM.de ist der
  // deutsche OSM-Server (gleiche Daten), aber für (geringe) Produktivnutzung
  // gedacht. Der Nutzer kann die URL in den Einstellungen ändern.
  tileUrl: 'https://tile.openstreetmap.de/{z}/{x}/{y}.png',
  tileAttribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>-Mitwirkende',
  geofabrikUrl: osm.DEFAULT_GEOFABRIK,
  // v1.0.0-rc2 (Issue #1): HTTP-Proxy für den OSM-Download UND die
  // Kartenkacheln (v1.0.0-rc3, Issue #2). Leer = Direktverbindung
  // (Standard). Firewall-Port-Sperre: nur der Proxy-Port ist frei ->
  // Download + Kacheln laufen durch den Proxy (HTTPS = CONNECT-Tunnel,
  // HTTP = absolute-URI-Form). Format: http://host:port (optional
  // http://user:pass@host:port).
  proxyUrl: '',
  ghPort: gh.DEFAULT_PORT,
  // v0.8.20: 7 -> 30 Tage. OSM-Daten ändern sich selten (in 7 Tagen wird
  // keine Straße neu gebaut); 30 Tage sind ein sinnvolles Intervall.
  updateIntervalDays: 30,
  maxZoom: 18,
  minZoom: 6,
};

// Bundesland-Slugs (Geofabrik) für die Auswahl.
const BUNDESLAENDER = [
  { slug: 'baden-wuerttemberg', name: 'Baden-Württemberg' },
  { slug: 'bayern', name: 'Bayern' },
  { slug: 'berlin', name: 'Berlin' },
  { slug: 'brandenburg', name: 'Brandenburg' },
  { slug: 'bremen', name: 'Bremen' },
  { slug: 'hamburg', name: 'Hamburg' },
  { slug: 'hessen', name: 'Hessen' },
  { slug: 'mecklenburg-vorpommern', name: 'Mecklenburg-Vorpommern' },
  { slug: 'niedersachsen', name: 'Niedersachsen' },
  { slug: 'nordrhein-westfalen', name: 'Nordrhein-Westfalen' },
  { slug: 'rheinland-pfalz', name: 'Rheinland-Pfalz' },
  { slug: 'saarland', name: 'Saarland' },
  { slug: 'sachsen', name: 'Sachsen' },
  { slug: 'sachsen-anhalt', name: 'Sachsen-Anhalt' },
  { slug: 'schleswig-holstein', name: 'Schleswig-Holstein' },
  { slug: 'thueringen', name: 'Thüringen' },
];

class Service {
  constructor({ dataDir, jarPath, javaPath, osmiumPath, onLog, onPipeline, autoStartRouting = true }) {
    this.dataDir = dataDir;
    this.jarPath = jarPath;
    this.javaPath = javaPath;
    this.osmiumPath = osmiumPath;
    this.onLog = onLog || (() => {});
    // v0.8.34: Pipeline-Status an den Renderer melden (label oder null).
    // Der Renderer zeigt einen dauerhaften Indikator in der Statusleiste
    // (sichtbar in JEDEM Tab) – sonst sieht der Nutzer bei langen
    // Operationen (Graph-Import: Minuten) auf anderen Tabs nur
    // „Graph: –" + „Service: Stop" und denkt, die App wäre fertig/defekt
    // (Nutzer-Report: nach Restore-Neubau Matrix-Fehler, weil der Import
    // noch lief).
    this.onPipeline = onPipeline || (() => {});
    // v0.8.22: Routing-Service AUTOMATISCH starten (beim App-Start und bei
    // Bedarf, s. ensureRoutingReady). Nur für Tests abschaltbar.
    this.autoStartRouting = autoStartRouting;
    this._closed = false;
    fs.mkdirSync(dataDir, { recursive: true });
    this.osmDir = path.join(dataDir, 'osm');
    this.graphDir = path.join(dataDir, 'graph');
    this.configDir = path.join(dataDir, 'ghconfig');
    this.tileDir = path.join(dataDir, 'tiles');
    fs.mkdirSync(this.osmDir, { recursive: true });
    this.db = dbmod.open(dataDir);
    this.ghChild = null;
    // v0.8.15: Nur EINE lange Daten-Operation zur Zeit (Download + Master +
    // Index + Graph). Ein zweiter paralleler Lauf (z. B. „Daten aktualisieren"
    // während nach dem Nachladen der Graph importiert wird) würde in dieselben
    // Dateien schreiben und den Graph beschädigen – und zwei Java-Prozesse
    // (je 10 GB Heap) können die App per OOM crashen.
    this._pipelineBusy = null;
    this._pipelineDepth = 0;
    // v0.8.16: Zähler für verschachtelte Memory-Wächter (s. watch()).
    this._watchCount = 0;
    this._activeWatcher = null;
    // v0.8.8: Log-Datei (für den Nutzer teilbar). Geocoding-Diagnosen +
    // Index-Bau landen hier, damit bei "offen" ohne Dev-Console klar ist,
    // woran es scheitert. Pfad: <dataDir>/geocode.log (neben der .exe).
    this.logPath = path.join(dataDir, 'geocode.log');
    this._migrateSettings();
  }

  // Einmalige Migrations (bei jedem Start idempotent).
  _migrateSettings() {
    // tile.openstreetmap.org blockt viele Clients mit 403 (Usage-Policy,
    // "nicht für Produktivbetrieb"). Wer die (alte) Standard-URL noch hat,
    // bekommt automatisch OSM.de – die URL bleibt in den Einstellungen änderbar.
    const cur = dbmod.getSetting(this.db, 'tileUrl', DEFAULTS.tileUrl);
    if (cur && /tile\.openstreetmap\.org/.test(cur)) {
      const migrated = cur.replace(/tile\.openstreetmap\.org/, 'tile.openstreetmap.de');
      dbmod.setSetting(this.db, 'tileUrl', migrated);
      this.log('Kartenkacheln: tile.openstreetmap.org wird oft mit 403 blockiert – ' +
        'Standard auf ' + migrated + ' umgestellt (in den Einstellungen änderbar).');
    }
  }

  // v0.8.8: Log an ZWEI Stellen: (1) IPC -> Renderer (Dev-Console),
  // (2) Datei <dataDir>/geocode.log (für den Nutzer teilbar). Die Datei
  // ist die dauerhafte Quelle für Geocoding-Diagnosen – der IPC-Log
  // verschwindet mit dem Fenster. Fehler beim Schreiben dürfen den
  // Main-Prozess NICHT crashen lassen (try/catch).
  // v0.8.9: Die Datei wird auf max. 5 MB begrenzt (logutil.appendLog).
  // Bei Überschreitung bleiben die AKTUELLSTEN Einträge, die ältesten
  // werden verworfen – sonst wächst das Log unbegrenzt.
  log(msg) {
    this.onLog(msg);
    logutil.appendLog(this.logPath, '[' + logutil.localTs() + '] ' + msg + '\n');
  }

  // v0.8.10: Memory-Wächter für lange Operationen (crashlog.watchMemory).
  // Loggt alle 30 s den Speicher in data/crash.log – der Schlüssel zur
  // OOM-Diagnose (Nutzer-Report: >1-h-Lauf, Programm ohne Fehler weg).
  // Der Aufrufer ruft stop() im finally auf.
  //
  // v0.8.16: Verschachtelte Wächter deduplizieren. applyBundeslaender hält
  // einen äußeren Wächter ("Bundesländer laden"), der innere
  // _buildGeocodeIndexCore startet einen zweiten ("Geocoding-Index"). Beide
  // sind 30-s-Intervalle mit unterschiedlichen Startzeiten -> sie
  // ALTERNIEREN im Log (Nutzer-Frage: "warum wechselt es ständig zwischen
  // Bundesländer laden und Geocoding?"). Die Kartendaten werden dabei NUR
  // EINMAL geladen – das Alternieren war nur ein Logging-Artefakt. Jetzt
  // loggt nur der ÄUßERE Wächter; innere Wächter sind No-Op-Handles.
  watch(label) {
    this._watchCount++;
    if (this._watchCount === 1) {
      this._activeWatcher = crashlog.watchMemory(label);
    }
    // Äußerer UND verschachtelter Wächter liefern denselben Handle:
    // stop() zählt runter; erst bei 0 wird der eigentliche (äußere)
    // Wächter gestoppt. Ohne die Hülle würde der äußere stop() den
    // Zähler nicht abräumen (crashlog-Handle kennt ihn nicht).
    return { stop: () => this._stopWatch() };
  }

  _stopWatch() {
    if (this._watchCount > 0) this._watchCount--;
    if (this._watchCount === 0) {
      if (this._activeWatcher) {
        this._activeWatcher.stop();
        this._activeWatcher = null;
      }
    }
  }

  // v0.8.15: Sperre für lange Daten-Operationen. Liefert null, wenn die
  // Operation starten DARF, sonst eine Fehlermeldung.
  //
  // WICHTIG: Die Sperre gilt NUR für die TOP-LEVEL-Einträge (downloadBundes-
  // laender, applyBundeslaender, updateData und die manuellen Buttons
  // buildMasterPbf/buildGeocodeIndex/importGraph). Die internen Kern-Methoden
  // (_buildMasterPbfCore, _buildGeocodeIndexCore, _importGraphCore) werden
  // OHNE Sperre aufgerufen – updateData/applyBundeslaender halten sie bereits.
  // Ein zweiter paralleler UI-Klick (z. B. „Daten aktualisieren" während des
  // Nachladens) sieht die Sperre und wird abgelehnt.
  _acquirePipeline(label) {
    if (this._pipelineBusy) {
      return `Eine Daten-Operation läuft bereits („${this._pipelineBusy}"). ` +
        'Bitte warten, bis sie fertig ist – parallele Läufe würden den ' +
        'Routing-Graph beschädigen.';
    }
    this._pipelineBusy = label;
    this._notifyPipeline();
    return null;
  }

  _releasePipeline() {
    this._pipelineBusy = null;
    this._notifyPipeline();
  }

  // v0.8.34: Pipeline-Status an den Renderer melden (best-effort – ein
  // Fehler beim Senden darf die Daten-Operation NICHT stören).
  _notifyPipeline() {
    try {
      this.onPipeline(this._pipelineBusy);
    } catch { }
  }

  // --- Einstellungen -------------------------------------------------------
  getSettings() {
    const out = {};
    for (const [k, v] of Object.entries(DEFAULTS)) {
      const raw = dbmod.getSetting(this.db, k, v);
      out[k] = typeof v === 'number' ? parseInt(raw, 10) : raw;
    }
    out.bundeslaender = JSON.parse(dbmod.getSetting(this.db, 'bundeslaender', '[]'));
    return out;
  }
  setSettings(partial) {
    for (const [k, v] of Object.entries(partial)) {
      if (k === 'bundeslaender') {
        dbmod.setSetting(this.db, k, JSON.stringify(Array.isArray(v) ? v : []));
      } else if (k in DEFAULTS) {
        dbmod.setSetting(this.db, k, v);
      }
    }
  }
  // v0.8.18: „Standard wiederherstellen" – setzt ALLE nutzerseitig
  // anpassbaren Einstellungen auf die Standardwerte zurück:
  // Kartenkacheln-URL, Geofabrik-URL, Proxy, Routing-Port, Update-Intervall.
  // (bundeslaender/maxZoom/minZoom bleiben unberührt – die sind keine
  // „Einstellungen" im UI-Sinn.)
  resetSettings() {
    for (const k of ['tileUrl', 'geofabrikUrl', 'proxyUrl', 'ghPort', 'updateIntervalDays']) {
      dbmod.setSetting(this.db, k, DEFAULTS[k]);
    }
    return this.getSettings();
  }

  // --- Adressen ------------------------------------------------------------
  listAddresses(setName) { return addr.list(this.db, setName); }
  // v0.8.25: CSV-Vorschau (Punkt 6) – Zeilen/Duplikate/ohne-PLZ zählen,
  // BEVOR der Import in die UI-Dialog-Strategie mündet.
  previewCsv(setName, text) { return addr.previewCsv(this.db, setName, text); }
  // v0.8.25: strategy = 'skip' | 'overwrite' | 'new' (Duplikat-Strategie).
  importCsv(setName, text, strategy = 'skip') {
    return addr.importCsv(this.db, setName, text, strategy);
  }
  createAddress(setName, fields) { return addr.create(this.db, setName, fields); }
  updateAddress(id, fields) { return addr.update(this.db, id, fields); }
  deleteAddress(id) { addr.remove(this.db, id); }
  // v0.8.31: Komplettes Set leeren („Alles löschen"). Liefert die Anzahl
  // gelöschter Adressen (für Toast/Bestätigung).
  clearSet(setName) { return addr.removeSet(this.db, setName); }

  // --- Backup + Restore (v0.8.25, Punkt 4) ---------------------------------
  // app.db enthält den kompletten Kern-Datensatz (Adressen, Matrix-Cache,
  // Einstellungen, Geocoding-Index). OSM-PBFs sind optional (groß,
  // re-downloadbar) – includeOsm=true nimmt sie zusätzlich auf.
  async createBackup(outPath, includeOsm = false) {
    // db wird übergeben: WAL-Checkpoint, damit app.db KOMPLETT ist
    // (s. backup.createBackup – ohne Checkpoint wäre das Backup stumm leer).
    const res = await backup.createBackup({
      dataDir: this.dataDir, outPath, includeOsm, db: this.db,
    });
    this.log('Backup erstellt: ' + res.path + ' (' + (res.bytes / 1024 / 1024).toFixed(1) + ' MB)');
    return res;
  }
  // Inhalt eines Backup-Zips (Validierung + Vorschau in der UI).
  // v0.8.32: + compatibility (Prüfung der Backup-Version gegen die aktuelle
  // App-Version) – der Renderer zeigt sie im Restore-Dialog an.
  async inspectBackup(zipPath) {
    const res = await backup.listBackup(zipPath);
    res.compatibility = backup.checkCompatibility(res.info, APP_VERSION);
    return res;
  }
  // Stellt ein Backup wieder her. ABLAUF (Reihenfolge ist wichtig):
  //  1. Zip VALIDIEREN (app.db muss drin sein) – bevor irgendetwas angerührt
  //     wird.
  //  2. Routing stoppen (sonst hält der Java-Prozess die Graph-Dateien).
  //  3. DB schließen (sonst ist app.db gesperrt – Windows: EBUSY).
  //  4. Zip in ein STAGING-Verzeichnis entpacken (atomar: erst wenn das
  //     Zip KOMPLETT entpackt ist, werden die alten Daten ersetzt).
  //  5. app.db (+ WAL/SHM) und ggf. osm/*.osm.pbf durch die Backup-Versionen
  //     ersetzen (rename innerhalb desselben Dateisystems = atomar).
  //  6. DB NEU öffnen (Schema + Migrationen laufen automatisch, s. db.open).
  //  7. Routing neu starten, wenn es vorher lief (Graph/Config stammen aus
  //     dem Backup – der alte Prozess wäre veraltet).
  // -> { entries, routingRestarted }
  async restoreBackup(zipPath) {
    if (this._pipelineBusy) {
      throw new Error('Eine Daten-Operation läuft bereits („' + this._pipelineBusy +
        '"). Bitte warten, bis sie fertig ist.');
    }
    // 1. Validierung (lässt den Ist-Zustand unverändert).
    const info = await backup.listBackup(zipPath);
    if (!(info.entries || []).some((e) => e.name === 'app.db')) {
      throw new Error('Kein gültiges Backup: app.db fehlt im Zip.');
    }
    // v0.8.32: Kompatibilitäts-Check (Backup-Version gegen App-Version).
    // Ein Backup aus einer NEUEN Version wird abgelehnt (Schema könnte
    // inkompatibel sein) – der Nutzer soll die App erst aktualisieren.
    const compat = backup.checkCompatibility(info.info, APP_VERSION);
    if (!compat.compatible) {
      throw new Error('Inkompatibles Backup: ' + compat.reason);
    }
    const routingWasRunning = !!(this.ghChild && !this.ghChild.killed);
    // 2. + 3.
    this.stopRouting();
    let dbClosed = false;
    try { this.db.close(); dbClosed = true; } catch { }
    // 4.
    const staging = path.join(this.dataDir, '.restore-staging');
    fs.rmSync(staging, { recursive: true, force: true });
    try {
      const res = await backup.extractBackup(zipPath, staging);
      if (!fs.existsSync(path.join(staging, 'app.db'))) {
        throw new Error('Kein gültiges Backup: app.db fehlt im Zip.');
      }
      // 5.
      for (const f of ['app.db', 'app.db-wal', 'app.db-shm']) {
        fs.rmSync(path.join(this.dataDir, f), { force: true });
      }
      fs.renameSync(path.join(staging, 'app.db'), path.join(this.dataDir, 'app.db'));
      const osmStaging = path.join(staging, 'osm');
      if (fs.existsSync(osmStaging)) {
        const osmDir = path.join(this.dataDir, 'osm');
        fs.mkdirSync(osmDir, { recursive: true });
        for (const f of fs.readdirSync(osmStaging)) {
          fs.renameSync(path.join(osmStaging, f), path.join(osmDir, f));
        }
      }
      // 6.
      this.db = dbmod.open(this.dataDir);
      // 7.
      if (routingWasRunning) {
        try { await this.startRouting(); } catch (e) {
          // Routing-Start darf den Restore nicht scheitern lassen – der
          // Nutzer kann es über die Routen-Berechnung erneut anstoßen
          // (ensureRoutingReady startet den Service bei Bedarf).
          this.log('Routing-Start nach Restore fehlgeschlagen: ' + e.message);
        }
      }
      this.log('Restore abgeschlossen: ' + res.entries.length + ' Datei(en) aus ' + zipPath);
      return { entries: res.entries, routingRestarted: routingWasRunning };
    } catch (e) {
      // DB nur wieder öffnen, wenn sie geschlossen wurde (sonst wäre es
      // eine zweite, redundante Verbindung). App bleibt nutzbar.
      if (dbClosed) { try { this.db = dbmod.open(this.dataDir); } catch { } }
      throw e;
    } finally {
      fs.rmSync(staging, { recursive: true, force: true });
    }
  }

  // --- Geocoding -----------------------------------------------------------
  // Baut den Geocoding-Index aus der (gemergten) OSM-Datei.
  // Standard: master.osm.pbf (aus der Daten-Pipeline).
  // v0.8.15: Top-LEVEL-Eintrag (Button "2. Geocoding-Index") – gesichert.
  // Interne Aufrufe (updateData/applyBundeslaender) nutzen _buildGeocodeIndexCore.
  async buildGeocodeIndex(pbfPath) {
    const busy = this._acquirePipeline('Geocoding-Index bauen');
    if (busy) throw new Error(busy);
    try {
      return await this._buildGeocodeIndexCore(pbfPath);
    } finally {
      this._releasePipeline();
    }
  }

  // Kern ohne Sperre (wird von updateData/applyBundeslaender aufgerufen,
  // die die Sperre bereits halten).
  async _buildGeocodeIndexCore(pbfPath) {
    if (!pbfPath) pbfPath = path.join(this.osmDir, 'master.osm.pbf');
    if (!fs.existsSync(pbfPath)) throw new Error('OSM-Datei fehlt: ' + pbfPath);
    // v0.8.10: Memory-Wächter (crash.log) für den LANGEN Schritt. Zeigt im
    // Crash-Fall, ob der Speicher während des Index-Baus stieg (OOM-Verdacht)
    // oder stabil blieb (anderer Crash).
    const mem = this.watch('Geocoding-Index');
    const memStr = () => {
      const m = crashlog.memInfo();
      return `heap=${m.heapUsedMB}/${m.heapTotalMB}MB sysFree=${m.sysFreeMB}MB`;
    };
    try {
      const xmlPath = path.join(this.osmDir, 'addresses.osm');
      let t0 = Date.now();
      this.log(`Geocoding-Index: Extraktion startet (${memStr()})…`);
      await osm.extractAddressObjects(pbfPath, this.osmiumPath, xmlPath);
      this.log(`Geocoding-Index: Extraktion fertig (${Math.round((Date.now() - t0) / 1000)} s, ${memStr()}).`);
      // v0.8.5: Datei CHUNKWEISE lesen statt readFileSync. Die extrahierte XML
      // (mehrere Bundesländer) ist größer als V8s Max-String-Länge
      // (0x1fffffe8 ≈ 512 MiB) – readFileSync crash-te mit "Cannot create a
      // string longer than …". Der Streaming-Parser hält nie die ganze Datei.
      // v1.0.0-rc10: Phasen-Logs (pass1/pass2/polys/pass3) – bei einem
      // Absturz zeigt die letzte Zeile exakt, wo es stecken geblieben ist.
      // v0.8.23: DROP + CREATE statt DELETE FROM (s. db.resetGeoTables).
      // Bei großen Indizes (Hunderttausende Hausnummern) ist DELETE langsam
      // + fragmentiert; DROP + CREATE ist O(1) und liefert kompakte Tabellen.
      dbmod.resetGeoTables(this.db);
      // v1.0.0-rc12: Streamendes DB-Schreiben (createStreetWriter) – der
      // Parser liefert Batches à 5.000 Straßen, die sofort geschrieben
      // werden (Schlüssel→ID-Memo führt Segmente derselben Straße
      // zusammen). Kein Straßennetz im Heap mehr (Pass 3 wuchs in rc10
      // auf ~4 GB und stürzte ab).
      const writer = geocoder.createStreetWriter(this.db);
      let batchNo = 0;
      t0 = Date.now();
      this.log(`Geocoding-Index: Streaming-Parse + DB-Schreiben startet (${memStr()})…`);
      const n = await osm.parseAddressObjectsStream(xmlPath, {
        onPhase: (p) => this.log(`Geocoding-Index: Phase ${p} (${memStr()}).`),
        onFlush: (streets) => {
          batchNo++;
          writer.write(streets);
          this.log(`Geocoding-Index: Batch ${batchNo} (${streets.length} Straßen, ${memStr()}).`);
        },
      });
      this.log(`Geocoding-Index: Parse + DB-Schreiben fertig (${Math.round((Date.now() - t0) / 1000)} s, ` +
        `${n} Straßen, ${memStr()}).`);
      // v0.8.8: Index-Bau in die Log-Datei – zeigt, ob der Index gefüllt ist
      // und wie viele Straßen/Hausnummern es gibt (wichtig für die Diagnose).
      const hnCount = this.db.prepare('SELECT COUNT(*) c FROM geo_house_numbers').get().c;
      this.log('Geocoding-Index gebaut: ' + n + ' Straßen, ' + hnCount + ' Hausnummern');
      return n;
    } finally {
      mem.stop();
    }
  }

  // Sucht eine Adresse. -> { status, results }
  searchAddress({ street, plz, ort }) {
    return geocoder.search(this.db, { street, plz, ort });
  }

  // v0.8.13: Manueller Pin (Backup, falls Geocoding nicht klappt). Der Nutzer
  // setzt die Koordinaten selbst auf der Karte. Status 'manual' ist ein
  // geocodeter Zustand (zählt in dataStatus als geocodet, geocodeSet
  // überspringt ihn) – aber klar als manuell markiert.
  manualPin(id, lat, lon) {
    this.db.prepare(
      "UPDATE addresses SET lat = ?, lon = ?, geocode_status = 'manual', " +
      "osm_way_id = NULL, osm_node_id = NULL, updated_at = datetime('now') WHERE id = ?"
    ).run(lat, lon, id);
    return addr.get(this.db, id);
  }

  // Bestätigt eine Adresse (setzt Koordinaten + Status).
  confirmAddress(id, result) {
    // v1.0.0-rc13: Nicht-endliche Koordinaten niemals speichern
    // (würden die Karte abstürzen lassen).
    if (!result || !Number.isFinite(result.lat) || !Number.isFinite(result.lon)) {
      throw new Error('Ungültige Koordinaten für Adresse ' + id);
    }
    this.db.prepare(
      "UPDATE addresses SET lat = ?, lon = ?, geocode_status = ?, osm_way_id = ?, osm_node_id = ?, " +
      "updated_at = datetime('now') WHERE id = ?"
    ).run(result.lat, result.lon, result.interpolated ? 'interpolated' : 'confirmed',
      result.osmWayId || null, result.osmNodeId || null, id);
    return addr.get(this.db, id);
  }

  // Geocodet alle Adressen eines Sets.
  // -> { done, pending, multiple: [{address, results}],
  //      failed: [{ address, reason }], geoStreets }
  // v0.8.3: failed enthält pro Adresse den Grund (street_not_found /
  // no_house_number) und geoStreets die Anzahl der Straßen im Index. Damit
  // kann die UI klar sagen, wenn der Index leer ist ("Index neu bauen") –
  // der neue Filter (Straßen ohne Adressdaten) wirkt erst beim Rebuild.
  // v0.8.8: Jede NICHT geocodete Adresse (pending + multiple) wird in die
  // Log-Datei (data/geocode.log) mit einer Diagnose geschrieben (Suchstufen,
  // Index-Statistik, ähnliche Straßen). Damit sieht der Nutzer bei "offen",
  // WORAN es scheitert – ohne Dev-Console.
  // v0.8.20: force=true -> ALLE Adressen neu geocodieren (bestehende
  // Kodierungen, inkl. manueller Pins, werden überschrieben). Wird vom
  // "Alle neu geocoden"-Pfad des Gesamt-Geocodings genutzt.
  // v0.8.23: PERFORMANCE + FEEDBACK. Bisher: (1) JEDE Adresse ein eigenes
  // UPDATE (Auto-Commit pro Zeile -> bei 1000 Adressen 1000 fsync-Cycles),
  // (2) JEDE Adresse holt die Hausnummern ihrer Straße aus der DB (500
  // Adressen auf 50 Straßen -> 500 statt 50 Abfragen), (3) kein Fortschritt
  // -> die UI friert bei großen Sets ohne Feedback ein. Jetzt:
  //   - EIN in-memory Straßen-Cache (hnCache): Hausnummern pro Straße 1× laden.
  //   - BATCHTE Transaktionen (Commit alle 200 Adressen statt pro Zeile).
  //   - YIELD zwischen den Batches (Event-Loop frei) + onProgress -> die UI
  //     zeigt "Geocoding: 450/1200" in Echtzeit, statt einzufrieren.
  // `opts.onProgress` ist optional (IPC-Callback, s. main.js).
  async geocodeSet(setName, force = false, opts = {}) {
    const onProgress = opts.onProgress || null;
    const list = addr.list(this.db, setName);
    const multiple = [];
    const failed = [];
    const geoStreets = this.db.prepare('SELECT COUNT(*) c FROM geo_streets').get().c;
    let done = 0, pending = 0;
    // v0.8.23: Straßen-Cache (street_id -> Hausnummern). Für den ganzen Lauf
    // gültig – die Adressen desselben Sets teilen sich überwiegend Straßen.
    const hnCache = new Map();
    const upd = this.db.prepare(
      "UPDATE addresses SET lat = ?, lon = ?, geocode_status = ?, osm_way_id = ?, osm_node_id = ?, " +
      "updated_at = datetime('now') WHERE id = ?"
    );
    // Nur Status zurücksetzen (Koordinaten/OSM-IDs bleiben, wie vorher).
    const resetUpd = this.db.prepare(
      "UPDATE addresses SET geocode_status = 'pending', updated_at = datetime('now') WHERE id = ?"
    );
    const total = list.length;
    const BATCH = 200;
    for (let start = 0; start < total; start += BATCH) {
      const end = Math.min(start + BATCH, total);
      const tx = this.db.transaction(() => {
        for (let i = start; i < end; i++) {
          const a = list[i];
          const hasCoords = a.lat != null && a.lon != null;
          // PUNKT 5: "confirmed"/"interpolated" OHNE Koordinaten ist ein
          // veralteter Zustand (z. B. aus einer älteren Version). Diese
          // Adresse wird NICHT übersprungen, sondern neu geocodet – sonst
          // bleibt sie "geocodet", hat aber keinen Pin und keine Route
          // (Weimar-Fall). v0.8.13: 'manual' wird NICHT überschrieben.
          // v0.8.20: force=true überspringt diese Regel (bewusstes Überschreiben).
          const isDone = (a.geocode_status === 'confirmed' || a.geocode_status === 'interpolated' || a.geocode_status === 'manual') && hasCoords;
          if (isDone && !force) { done++; continue; }
          if (!isDone && (a.geocode_status === 'confirmed' || a.geocode_status === 'interpolated')) {
            resetUpd.run(a.id);
          }
          const r = geocoder.search(this.db, { street: a.street, plz: a.plz, ort: a.ort }, { hnCache });
          if (r.status === 'exact' && r.results[0] &&
              Number.isFinite(r.results[0].lat) && Number.isFinite(r.results[0].lon)) {
            const res = r.results[0];
            upd.run(res.lat, res.lon, res.interpolated ? 'interpolated' : 'confirmed',
              res.osmWayId || null, res.osmNodeId || null, a.id);
            done++;
          } else if (r.status === 'multiple') {
            multiple.push({ address: a, results: r.results });
            this._logGeocodeDiagnosis(a, r);
          } else {
            pending++;
            failed.push({ address: a, reason: r.reason || 'not_found' });
            this._logGeocodeDiagnosis(a, r);
          }
        }
      });
      tx();
      // v0.8.23: Fortschritt + Event-Loop-Yield (UI-Feedback, kein Freeze).
      if (onProgress) onProgress({ set: setName, processed: end, total });
      await new Promise((r) => setImmediate(r));
    }
    return { done, pending, multiple, failed, geoStreets };
  }

  // v0.8.20: Geocodet EINZELNE Adresse (Zielscheiben-Klick in der
  // Adressliste). -> { status: 'exact'|'multiple'|'not_found',
  //                    results, address }. Bei 'exact' wird die Adresse
  // sofort bestätigt (Koordinaten + Status). Bei 'multiple' liefert sie
  // die Kandidaten (UI zeigt den Auswahl-Dialog). Bei 'not_found' bleibt
  // die Adresse offen (Diagnose wird geloggt).
  geocodeSingle(addressId) {
    const a = addr.get(this.db, addressId);
    if (!a) throw new Error('Adresse nicht gefunden: ' + addressId);
    const r = geocoder.search(this.db, { street: a.street, plz: a.plz, ort: a.ort });
    if (r.status === 'exact') {
      this.confirmAddress(a.id, r.results[0]);
      return { status: 'exact', results: r.results, address: addr.get(this.db, a.id) };
    }
    if (r.status === 'multiple') {
      this._logGeocodeDiagnosis(a, r);
      return { status: 'multiple', results: r.results, address: a };
    }
    // not_found
    this._logGeocodeDiagnosis(a, r);
    return { status: 'not_found', results: [], address: a, reason: r.reason || 'not_found' };
  }

  // v0.8.8: Schreibt die Diagnose einer nicht geocodeten Adresse in die
  // Log-Datei. `r` ist das search-Ergebnis (status not_found/multiple).
  // Die Diagnose (geocoder.diagnose) zeigt Suchstufen, Index-Statistik und
  // – falls die Straße fehlt – ähnliche Straßennamen.
  // v0.8.9: `title` für den manuellen Abruf („Warum offen?"), damit der
  // Header nicht fälschlich „Geocoding offen" lautet, wenn die Straße
  // im Index IST.
  _logGeocodeDiagnosis(a, r, title = 'Geocoding offen') {
    const label = (a.ext_id ? a.ext_id + ' · ' : '') + a.street +
      (a.plz ? ' · ' + a.plz : '') + (a.ort ? ' ' + a.ort : '');
    const status = r.status === 'multiple' ? 'mehrere Treffer' : (r.reason || 'not_found');
    const diag = geocoder.diagnose(this.db, { street: a.street, plz: a.plz, ort: a.ort });
    const lines = [
      '',
      '── ' + title + ': ' + label + ' ──',
      '   Status: ' + status,
      ...diag.lines,
    ];
    this.log(lines.join('\n'));
  }

  // v0.8.9: Diagnose EINER Adresse auf Abruf („Warum offen?"). Das Lauf-Log
  // (geocodeSet) erklärt nur Adressen, die im LETZTEN Lauf fehlgeschlagen
  // sind. Eine Adresse, die „offen" ist aber nicht im Log steht (z. B. weil
  // sie nach dem Lauf hinzukam oder in einem anderen Set liegt), war damit
  // unerklärbar. Diese Methode führt die Diagnose für genau eine Adresse aus
  // UND schreibt sie in die Log-Datei (persistent, teilbar).
  // -> { address, lines, found, reason } (reason: street_not_found /
  //     no_plz_assignment / no_house_number / null wenn gefunden)
  geocodeDiagnose(addressId) {
    const a = addr.get(this.db, addressId);
    if (!a) throw new Error('Adresse nicht gefunden: ' + addressId);
    const diag = geocoder.diagnose(this.db, { street: a.street, plz: a.plz, ort: a.ort });
    // In die Log-Datei schreiben (gleiche Form wie das Lauf-Log), damit die
    // Diagnose auch ohne geöffnetes Dialog-Fenster nachvollziehbar ist.
    const status = diag.found
      ? 'Straße im Index gefunden'
      : (diag.reason || 'street_not_found');
    this._logGeocodeDiagnosis(a, { status: 'manual', reason: status }, 'Diagnose (manuell)');
    return { address: a, lines: diag.lines, found: diag.found, reason: diag.reason || null };
  }

  // --- OSM-Daten -----------------------------------------------------------
  // Lädt die gewählten Bundesländer und merkt sie.
  // v0.8.23 (Punkt 10): Bundesländer PARALLELL laden (2–3 Streams) statt
  // nacheinander + ETag/Last-Modified-Skip (unveränderte Dateien werden NICHT
  // neu geladen, s. osm.downloadFile). Gemeinsamer Kern für alle drei
  // Download-Pfade (downloadBundeslaender / applyBundeslaender / updateData).
  // `onProgress` (optional) bekommt das GESAMTE Bild über alle Dateien
  // (overallPct, doneCount/totalCount) -> die UI zeigt EINEN Balken, der über
  // alle Downloads zusammenläuft (statt pro-Datei-Zurücksetzen).
  // -> [{ slug, file, size, skipped }]
  async _downloadSlugs(slugs, { onProgress } = {}) {
    const s = this.getSettings();
    const base = (s.geofabrikUrl || osm.DEFAULT_GEOFABRIK).replace(/\/$/, '');
    const items = slugs.map((slug) => ({
      slug,
      url: `${base}/${slug}/${slug}-latest.osm.pbf`,
      outPath: path.join(this.osmDir, `${slug}.osm.pbf`),
    }));
    // v1.0.0-rc2 (Issue #1): Proxy aus den Einstellungen durchreichen
    // (leer = Direktverbindung). Firewall-Port-Sperre -> Download läuft
    // durch den Proxy.
    const proxyUrl = s.proxyUrl || '';
    try {
      const results = await osm.downloadMany(items, {
        concurrency: 3,
        onProgress: (p) => onProgress && onProgress(p),
        proxyUrl,
      });
      // ETag-Skip loggen (sichtbar, warum "Daten aktualisieren" schnell war).
      const skipped = results.filter((r) => r.skipped);
      if (skipped.length > 0) {
        this.log(`OSM-Download: ${skipped.length}/${results.length} Bundesländer unverändert (ETag) – übersprungen: ` +
          skipped.map((r) => r.slug).join(', '));
      }
      return results.map((r) => ({
        slug: r.slug,
        file: r.path,
        size: fs.existsSync(r.path) ? fs.statSync(r.path).size : 0,
        skipped: !!r.skipped,
      }));
    } catch (e) {
      // v1.0.0-rc2 (Issue #1): Fehlersammler. Der Download-Fehler (jetzt mit
      // anreicherter Diagnose: Code, Ziel-URL, Redirects, TLS, Proxy) wird
      // zusätzlich in geocode.log geschrieben – die dauerhafte, teilbare
      // Quelle. Ohne Proxy-Hinweis, wenn kein Proxy gesetzt ist.
      const proxyNote = proxyUrl ? ` | Proxy: ${proxyUrl}` : '';
      this.log(`OSM-Download FEHLER: ${e.message}${proxyNote}`);
      throw e;
    }
  }

  async downloadBundeslaender(slugs, { onProgress } = {}) {
    // v0.8.15: Sperre – kein paralleler Download/Update/Nachladen.
    const busy = this._acquirePipeline(`Bundesländer laden (${slugs.join(', ')})`);
    if (busy) throw new Error(busy);
    try {
      // v0.8.23: parallel + ETag-Skip (s. _downloadSlugs).
      const results = await this._downloadSlugs(slugs, { onProgress });
      dbmod.setSetting(this.db, 'bundeslaender', JSON.stringify(slugs));
      // v0.8.20: Erfolgreicher Download = Datenaktualisierung. Der Assistent
      // (und der Daten-Tab-Download) wird damit mit einem erfolgreichen
      // Update gleichgesetzt -> "Update fällig" erscheint nicht sofort nach
      // dem ersten Download (sondern erst nach updateIntervalDays).
      dbmod.setSetting(this.db, 'lastDataUpdate', new Date().toISOString());
      this.recomputeDataArea();
      return results;
    } finally {
      this._releasePipeline();
    }
  }

  // Merged-PBF aus allen geladenen Bundesländern.
  // v0.8.15: Top-LEVEL-Eintrag (Button "1. Master-Daten") – gesichert.
  // Interne Aufrufe (updateData/applyBundeslaender) nutzen _buildMasterPbfCore.
  async buildMasterPbf({ onProgress } = {}) {
    const busy = this._acquirePipeline('Master-Daten zusammenführen');
    if (busy) throw new Error(busy);
    try {
      return await this._buildMasterPbfCore({ onProgress });
    } finally {
      this._releasePipeline();
    }
  }

  // Kern ohne Sperre (wird von updateData/applyBundeslaender aufgerufen,
  // die die Sperre bereits halten).
  async _buildMasterPbfCore({ onProgress } = {}) {
    const out = path.join(this.osmDir, 'master.osm.pbf');
    // WICHTIG: die Ausgabe-Datei (master.osm.pbf) darf NICHT als Eingabe
    // mitgemergt werden – sonst enthält der 2. Build die alten Daten doppelt
    // (v0.8.6-Fix: zuvor wurde sie mit aufgenommen, weil sie auf .osm.pbf
    // endet -> duplizierte Geometrie im Master).
    const files = fs.readdirSync(this.osmDir)
      .filter((f) => f.endsWith('.osm.pbf') && f !== 'master.osm.pbf')
      .map((f) => path.join(this.osmDir, f));
    if (files.length === 0) throw new Error('Keine OSM-Dateien vorhanden');
    if (files.length === 1) {
      fs.copyFileSync(files[0], out);
    } else {
      await osm.mergePbfs(files, out, this.osmiumPath);
    }
    return out;
  }

  // --- Bundesland-Erkennung (v0.8.4, offline) ------------------------------
  // Adressen, die nicht geocodet wurden (pending/not_found), gruppiert nach Ort.
  missingAddresses() {
    return this.db.prepare(
      "SELECT * FROM addresses WHERE geocode_status IN ('pending','not_found') ORDER BY ort, id"
    ).all();
  }

  // plantBundeslaender: OFFLINE (PLZ-Vorsilben, src/core/plz.js) ermitteln,
  // welche Bundesländer für die nicht geocodeten Adressen fehlen.
  // -> { suggest: [{ slug, name, count, addrs: [street …] }],
  //      nohelp: [{ address, reason }] }
  //    suggest: Bundesländer, die NICHT geladen sind (nachladbar).
  //    nohelp:  Adressen, bei denen kein Bundesland erkannt werden konnte
  //             (keine/ungültige PLZ) – Nachladen hilft nicht.
  //    Bereits geladene Bundesländer werden NICHT vorgeschlagen (lean).
  planBundeslaender() {
    const plz = require('../core/plz');
    const bySlug = new Map(BUNDESLAENDER.map((b) => [b.slug, b.name]));
    const loaded = new Set(this.getSettings().bundeslaender || []);
    const missing = this.missingAddresses();

    const byCandidate = new Map(); // slug -> { count, addrs }
    const nohelp = [];
    for (const a of missing) {
      const slugs = plz.slugsForPlz(a.plz);
      if (slugs.length === 0) {
        nohelp.push({ address: a, reason: 'no_plz' });
        continue;
      }
      // Grenze-Vorsilben: alle Kandidaten zählen (der Nutzer wählt).
      for (const slug of slugs) {
        if (!byCandidate.has(slug)) byCandidate.set(slug, { count: 0, addrs: [] });
        const c = byCandidate.get(slug);
        c.count++;
        c.addrs.push((a.street || '').trim());
      }
    }

    // Nur NICHT geladene Bundesländer vorschlagen.
    const suggest = [];
    for (const [slug, c] of byCandidate) {
      if (loaded.has(slug)) continue;
      suggest.push({ slug, name: bySlug.get(slug) || slug, count: c.count, addrs: c.addrs });
    }
    return { suggest, nohelp };
  }

  // Lädt die gewählten Bundesländer (Geofabrik), baut Master + Geocoding-Index
  // neu und geocodet beide Sets erneut.
  // -> { loaded: [name], geocoded: n, stillMissing: n }
  //
  // v0.8.6: onProgress wird durchgereicht (Download-Fortschritt) und es gibt
  // Phase-Marker ({ phase: 'master' | 'geoindex' | 'geocode' | 'done' }), damit
  // die UI auch während der langwierigen Build-Schritte (Master-Merge,
  // Geocoding-Index) Feedback zeigt – sonst wirkt es, als wäre der Download
  // "stuck" (Nutzer: "ich weiß gar nicht, ob er es überhaupt zieht").
  async applyBundeslaender(slugs, { onProgress } = {}) {
    const bySlug = new Map(BUNDESLAENDER.map((b) => [b.slug, b.name]));
    const s = this.getSettings();
    const count = slugs.length;
    // v0.8.15: Sperre – kein paralleler Download/Update (z. B. „Daten
    // aktualisieren" während des Nachladens: würde in dieselben Dateien
    // schreiben und den Graph beschädigen).
    const busy = this._acquirePipeline(`Bundesländer nachladen (${slugs.join(', ')})`);
    if (busy) throw new Error(busy);
    // v0.8.10: Memory-Wächter (crash.log) für die gesamte lange Operation
    // (Download + Master-Merge + Index-Bau + Geocoding).
    const mem = this.watch('Bundesländer laden');
    try {
      // v0.8.23: parallel + ETag-Skip (s. _downloadSlugs).
      this.log(`Lade ${slugs.map((x) => bySlug.get(x) || x).join(', ')}…`);
      await this._downloadSlugs(slugs, { onProgress });
      // Gewählte Slugs an die bereits gespeicherten anhängen (dedupliziert).
      const merged = [...new Set([...(s.bundeslaender || []), ...slugs])];
      dbmod.setSetting(this.db, 'bundeslaender', JSON.stringify(merged));
      onProgress && onProgress({ phase: 'master' });
      await this._buildMasterPbfCore();
      onProgress && onProgress({ phase: 'geoindex' });
      const n = await this._buildGeocodeIndexCore();
      this.log(`Geocoding-Index neu gebaut: ${n} Straßen`);
      this.recomputeDataArea();
      onProgress && onProgress({ phase: 'geocode' });
      // Beide Sets erneut geocoden (bestätigte bleiben erhalten).
      // v0.8.23: geocodeSet ist jetzt async (Batch-Transaktionen + Yield).
      const ra = await this.geocodeSet('A');
      const rb = await this.geocodeSet('B');
      const missing = this.missingAddresses();
      // v0.8.12: Routing-Graph NEU bauen. Das neue Bundesland ist jetzt im
      // Geocoding-Index (Adressen haben Koordinaten), aber der GraphHopper-
      // Graph enthält es noch NICHT (er wurde vor dem Nachladen gebaut) ->
      // Routen ins neue Bundesland schlugen fehl (keine Linie, kein km, keine
      // Zeit, Matrix-Zelle "–"). Wie updateData: stoppen, importieren, neu
      // starten. Der Wizard-Pfad macht das bereits; hier fehlte es.
      // v0.8.16: Schlägt der Import FEHL, stoppen wir nicht einfach – der
      // Service wird mit dem (alten) Graph neu gestartet und der Nutzer
      // bekommt eine klare Warnung. Bisher blieb der Service gestoppt und
      // ALLE Routen schlugen fehl (und der Fehler war nur ein Toast).
      onProgress && onProgress({ phase: 'graph' });
      // v0.8.16: _importGraphCore stoppt Service + Orphans selbst (s. dort).
      // v0.8.23: Skip (Daten unverändert) -> Matrix-Cache NICHT leeren.
      let graphError = null;
      let graphSkipped = false;
      try {
        const res = await this._importGraphCore();
        graphSkipped = !!res.skipped;
      } catch (e) {
        graphError = e;
      }
      try {
        await this.startRouting();
      } catch (e2) {
        throw new Error((graphError
          ? 'Graph-Import fehlgeschlagen: ' + graphError.message + '. '
          : '') + 'Routing-Service konnte nicht gestartet werden: ' + e2.message);
      }
      if (graphError) {
        this.log('WARNUNG: Routing läuft auf dem ALTEN Graph (ohne die neuen ' +
          'Bundesländer) – bitte „Daten aktualisieren" erneut ausführen.');
        onProgress && onProgress({ phase: 'graphError' });
      } else if (!graphSkipped) {
        // v0.8.17: Graph wurde NEU importiert -> der Matrix-Cache enthält die
        // ALTEN Werte (n/a für das neue Bundesland). Cache leeren, damit die
        // UI die neuen Routen berechnet (sonst liefert "Matrix" weiter den
        // veralteten Cache mit n/a).
        this.clearMatrixCache();
      }
      onProgress && onProgress({ phase: 'done', geoStreets: n });
      return {
        loaded: slugs.map((slug) => bySlug.get(slug) || slug),
        geocoded: ra.done + rb.done,
        stillMissing: missing.length,
        graphError: graphError ? graphError.message : null,
      };
    } finally {
      mem.stop();
      this._releasePipeline();
    }
  }

  // --- GraphHopper ---------------------------------------------------------
  ghConfig() {
    const s = this.getSettings();
    const master = path.join(this.osmDir, 'master.osm.pbf');
    gh.writeConfig(this.configDir, {
      osmFile: master,
      graphLocation: this.graphDir,
      port: parseInt(s.ghPort, 10),
      adminPort: parseInt(s.ghPort, 10) + 1,
    });
    return path.join(this.configDir, 'config.yml');
  }

  // v0.8.17: Löscht das graph/-Verzeichnis (GraphHopper überspringt den
  // Import, wenn es existiert – s. _importGraphCore). Windows kann die
  // Dateien kurz halten (Service gerade gestoppt) -> bis zu 10 s retryen.
  // Wirft, wenn nach dem Retry das Verzeichnis noch da ist.
  async _clearGraphDir() {
    let removed = false;
    for (let i = 0; i < 20 && !removed; i++) {
      try {
        fs.rmSync(this.graphDir, { recursive: true, force: true });
        removed = !fs.existsSync(this.graphDir);
      } catch {
        removed = false;
      }
      if (!removed) await new Promise((r) => setTimeout(r, 500));
    }
    if (!removed) {
      throw new Error('graph/-Verzeichnis konnte nicht gelöscht werden ' +
        '(Dateien gesperrt?). Bitte die App neu starten und erneut versuchen.');
    }
  }

  // v0.8.15: Top-LEVEL-Eintrag (Button "3. Routing-Graph") – gesichert.
  // Interne Aufrufe (updateData/applyBundeslaender) nutzen _importGraphCore.
  // v0.8.23: force=true überspringt den Hash-Skip (bewusster Re-Import).
  async importGraph({ onProgress, force = false } = {}) {
    const busy = this._acquirePipeline('Routing-Graph importieren');
    if (busy) throw new Error(busy);
    try {
      return await this._importGraphCore({ onProgress, force });
    } finally {
      this._releasePipeline();
    }
  }

  // v0.8.23: SHA-256 einer Datei, CHUNKWEISE per Stream (master.osm.pbf ist
  // mehrere Hundert MB – readFileSync würde den V8-Heap sprengen).
  // Async (Event-Loop bleibt frei). -> Hex-String.
  _sha256File(file) {
    const crypto = require('crypto');
    return new Promise((resolve, reject) => {
      const hash = crypto.createHash('sha256');
      const stream = fs.createReadStream(file, { highWaterMark: 1048576 });
      stream.on('data', (c) => hash.update(c));
      stream.on('end', () => resolve(hash.digest('hex')));
      stream.on('error', reject);
    });
  }

  // Kern ohne Sperre (wird von updateData/applyBundeslaender aufgerufen,
  // die die Sperre bereits halten).
  // v0.8.23: force=true überspringt den Hash-Skip (bewusster Re-Import,
  // z. B. Wizard-Schritt 5 nach einem manuellen Graph-Löschvorgang).
  async _importGraphCore({ onProgress, force = false } = {}) {
    const master = path.join(this.osmDir, 'master.osm.pbf');
    if (!fs.existsSync(master)) throw new Error('master.osm.pbf fehlt – zuerst Daten laden');
    // v0.8.23: IMPORT ÜBERSPRINGEN, wenn sich die Daten nicht geändert haben.
    // Bisher: jedes "Daten aktualisieren" (30-Tage-Intervall) löste einen
    // Vollen Graph-Import aus (Minuten, 10 GB Heap) – auch wenn der Download
    // identische Daten geliefert hat (OSM-Extrakt unverändert). Jetzt:
    // SHA-256 von master.osm.pbf mit dem gespeicherten Wert vergleichen.
    // Identisch + Graph vorhanden -> Import + Service-Neustart überspringen.
    // (Der Hash wird NACH einem erfolgreichen Import gespeichert -> ein
    // fehlgeschlagener Import wird beim nächsten Lauf wiederholt.)
    const masterHash = await this._sha256File(master);
    const lastHash = dbmod.getSetting(this.db, 'graphMasterHash', null);
    if (!force && this.dataStatus().hasGraph && lastHash && lastHash === masterHash) {
      this.log('Routing-Graph-Import übersprungen: master.osm.pbf unverändert ' +
        '(SHA-256 identisch) – der vorhandene Graph ist aktuell.');
      onProgress && onProgress({ phase: 'graphSkipped' });
      return { ok: true, skipped: true, log: 'Import übersprungen (Daten unverändert)' };
    }
    // v0.8.16: Vor dem Import den Routing-Service stoppen (eigenes Kind) und
    // ORPHANS beenden. Ein laufender Server HÄLT die graph/-Dateien (Windows)
    // – dann schlägt der Import fehl und der neue Graph wird nie geladen
    // ("keine Routen ins Nachbar-BL"). Idempotent: updateData/applyBundes-
    // laender haben bereits gestoppt; der WIZARD-Pfad (importGraph ->
    // startRouting) nicht – ohne das schlug der Import nach einem
    // Neustart fehl, weil der Server (oder ein Orphan) lief.
    this.stopRouting();
    await this._killOrphanRouting(parseInt(this.getSettings().ghPort, 10));
    // v0.8.17: WICHTIGSTER FIX. GraphHopper 11.x überspringt den Import, wenn
    // das graph/-Verzeichnis existiert ("Graph already imported", Exit 0) –
    // er prüft NUR das Import-Datum in properties.txt, NICHT die OSM-Datei.
    // Nach dem Nachladen eines Bundeslands (master.osm.pbf enthält jetzt
    // MEHR Daten) wurde der Import deshalb SILENT übersprungen: der Graph
    // enthielt weiter NUR die alten Bundesländer -> keine Routen ins neue
    // Bundesland (Bad Kösen = n/a). Der Import "erfolgte" (Exit 0, 3 s),
    // deshalb war der Fehler unsichtbar. Fix: graph/-Verzeichnis VOR dem
    // Import löschen -> GraphHopper importiert garantiert die aktuellen
    // Daten. (Kosten: voller Import statt inkrementell – bei mehreren
    // Bundesländern Minuten, aber korrekt.)
    if (fs.existsSync(this.graphDir)) {
      this.log('Routing-Graph wird NEU importiert (graph/-Verzeichnis gelöscht, ' +
        'sonst würde GraphHopper den Import überspringen: "Graph already imported").');
      await this._clearGraphDir();
    }
    this.ghConfig();
    // v0.8.16: Import-Start + Dauer + Fehler in geocode.log (persistent).
    // Bisher war ein fehlgeschlagener Import nur ein transienter Toast –
    // der Nutzer verband ihn nicht mit „keine Routen ins neue Bundesland".
    // Aus dem crash.log: zwischen „Geocoding-Index (fertig)" und
    // „Bundesländer laden (fertig)" lagen nur ~13 s – zu kurz für einen
    // echten Import (dauert bei mehreren Bundesländern Minuten). Der Import
    // war also schnell FEHLGESCHLAGEN, aber unsichtbar. Jetzt steht der
    // Fehler in der Log-Datei (für Support teilbar).
    const sizeMB = Math.round(fs.statSync(master).size / 1048576);
    // v1.0.0-rc8 (Issue #7, Folge): Heap an den Systemspeicher anpassen
    // (statt hartcodiert 10g – sonst OOM-Kill des Hauptprozesses auf
    // Maschinen mit wenig RAM, "Programm ist einfach weg").
    const heap = gh.safeHeap(10, 0.5);
    this.log(`Routing-Graph-Import startet (master.osm.pbf, ${sizeMB} MB, Heap ${heap}) – das dauert am längsten…`);
    const t0 = Date.now();
    try {
      const res = await gh.importGraph({ jarPath: this.jarPath, javaPath: this.javaPath, configDir: this.configDir, heap });
      // v0.8.23: Hash der importierten Daten speichern (für den Skip beim
      // nächsten Lauf). NUR nach Erfolg – ein fehlgeschlagener Import wird
      // beim nächsten Lauf wiederholt (alter Hash bleibt erhalten).
      dbmod.setSetting(this.db, 'graphMasterHash', masterHash);
      this.log(`Routing-Graph-Import fertig (${Math.round((Date.now() - t0) / 1000)} s).`);
      return res;
    } catch (e) {
      this.log(`Routing-Graph-Import FEHLGESCHLAGEN nach ${Math.round((Date.now() - t0) / 1000)} s: ${e.message}`);
      throw e;
    }
  }

  // v0.8.15: ORPHAN-Erkennung. Läuft auf dem Port ein Prozess, der NICHT
  // unser Kind-Prozess ist (z. B. ein GraphHopper-Prozess aus einer
  // früheren App-Session nach Crash/Neustart), wird er beendet. Ohne das
  // würde der ALTE Server weiterlaufen und den ALTEN Graph servieren
  // (ohne neu nachgeladene Bundesländer) – und stopRouting() könnte ihn
  // nicht stoppen (ghChild=null), weil startServer() ihn als
  // "bereits laufend" akzeptiert hätte.
  //
  // v0.8.16: Wird AUCH vor dem Graph-Import aufgerufen (s. applyBundes-
  // laender/updateData). Ein laufender Orphan HÄLT die graph/-Dateien auf
  // Windows – dann schlägt der Import fehl (Dateien gesperrt) und der neue
  // Graph wird nie geladen. Genau das "keine Routen ins Nachbar-BL".
  async _killOrphanRouting(port) {
    if (await gh.portInUse(port) && !this.ghChild) {
      const k = gh.killPort(port);
      this.log(`Fremden Routing-Prozess auf Port ${port} beendet ` +
        `(${k.detail}) – vermutlich Rest aus einer früheren Session. ` +
        `Ohne das würde der alte Graph (ohne neue Bundesländer) weiterlaufen.`);
      // Kurz warten, bis der Port frei ist.
      for (let i = 0; i < 20 && await gh.portInUse(port); i++) {
        await new Promise((r) => setTimeout(r, 500));
      }
    }
  }

  async startRouting() {
    const s = this.getSettings();
    const port = parseInt(s.ghPort, 10);
    // v1.0.0-rc4 (Issue #4): SELF-HEALING der GraphHopper-Config. Die
    // config.yml enthält ABSOLUTE Pfade (datareader.file, graph.location),
    // die bei jedem Import (ghConfig in _importGraphCore) neu geschrieben
    // werden. Aber der Import wird übersprungen, wenn sich die Daten nicht
    // geändert haben (SHA-256 identisch + Graph vorhanden) – dann wird
    // ghConfig() NICHT aufgerufen. Nach dem VERSCHIEBEN des Programm-Ordners
    // (portable App) zeigte die Config deshalb noch auf den ALTEN Ort ->
    // GraphHopper: "Your specified OSM file does not exist: C:\[alt]\…" ->
    // Routing-Service startete nie (Issue #4). Fix: die Config wird hier,
    // direkt vor dem Server-Start, immer auf die aktuellen Pfade gesetzt
    // (osmDir/graphDir werden beim App-Start aus dataDir neu aufgelöst).
    // Damit ist der Routing-Start verschiebungsunabhängig.
    this.ghConfig();
    // v0.8.15: ORPHAN-Erkennung vor dem Start (s. _killOrphanRouting).
    await this._killOrphanRouting(port);
    // v1.0.0-rc8 (Issue #7, Folge): Heap an den Systemspeicher anpassen
    // (statt hartcodiert 6g – sonst OOM-Kill des Hauptprozesses).
    const heap = gh.safeHeap(6, 0.4);
    const res = await gh.startServer({
      jarPath: this.jarPath, javaPath: this.javaPath,
      configDir: this.configDir, port, heap,
    });
    this.ghChild = res.child || null;
    // v0.8.14: Start im Log machen (Nutzer-Frage: „Warum muss ich den
    // Routing-Service beim Neustart neu starten?"). Der Service startet
    // automatisch – der Eintrag zeigt, dass es geklappt hat.
    this.log(res.alreadyRunning
      ? `Routing-Service läuft bereits (Port ${port}).`
      : `Routing-Service gestartet (Port ${port}, Heap ${heap}).`);
    return { port, alreadyRunning: res.alreadyRunning };
  }

  stopRouting() {
    if (this.ghChild) {
      try { this.ghChild.kill(); } catch { }
      this.ghChild = null;
      this.log('Routing-Service gestoppt.');
    }
  }

  routingStatus() {
    const s = this.getSettings();
    const port = parseInt(s.ghPort, 10);
    return new Promise((resolve) => {
      gh.waitReady(port, 2000)
        .then(() => resolve({ running: true, port }))
        .catch(() => resolve({ running: false, port }));
    });
  }

  // --- Routen & Matrix -----------------------------------------------------
  // v0.8.14: Schnelle Prüfung, ob der Routing-Service erreichbar ist.
  // Ohne sie wartet jeder /route-Request 30 s auf Timeout – bei einer
  // 6×5-Matrix sind das ~90 s "Einfrieren" OHNE CPU (Nutzer-Report:
  // "Programm sehr langsam, kein gesteigerter CPU-Verbrauch"). Das passiert,
  // wenn der Service während des Graph-Neubaus (Daten-Update / Nachladen)
  // gestoppt ist und noch nicht wieder läuft. Statt des Hangs kommt sofort
  // eine klare Meldung.
  // v0.8.22: Routing-Service AUTOMATISCH starten (falls Graph vorhanden und
  // der Service nicht läuft). Wird bei Bedarf aufgerufen (ensureRoutingReady,
  // s. u.) und beim App-Start (main.js). Der Nutzer muss den Service nie
  // mehr manuell starten – er läuft, wenn Routen berechnet werden.
  //
  // Idempotent + konkurrenz-sicher: _routingAutoStart stellt sicher, dass
  // nur EIN Start gleichzeitig läuft (parallele Aufrufe – z. B. App-Start +
  // erster Routen-Klick – teilen sich denselben Promise). Läuft der Service
  // schon, ist es ein No-op (startRouting erkennt "läuft bereits").
  _autoStartRouting() {
    // _pipelineBusy: Eine Daten-Operation läuft (z. B. „Daten aktualisieren“
    // baut gerade den Graph neu). DAZWISCHEN keinen zweiten Java-Prozess
    // starten (2× Heap = OOM) – die Operation startet den Service selbst.
    if (this._closed || !this.autoStartRouting || this._pipelineBusy) {
      return Promise.resolve(false);
    }
    if (this._routingAutoStart) return this._routingAutoStart;
    this._routingAutoStart = (async () => {
      try {
        const d = this.dataStatus();
        if (!d.hasGraph) return false;   // ohne Graph: nichts zu starten
        const s = this.getSettings();
        const port = parseInt(s.ghPort, 10);
        try {
          await gh.waitReady(port, 1500);   // läuft schon? -> No-op
          return false;
        } catch { /* nicht erreichbar -> starten */ }
        await this.startRouting();
        return true;
      } catch (e) {
        // Kein Crash (AGENTS.md): der Fehler wird beim nächsten
        // ensureRoutingReady sauber gemeldet.
        this.log('Routing-Service konnte nicht automatisch gestartet ' +
          'werden: ' + e.message);
        return false;
      } finally {
        this._routingAutoStart = null;
      }
    })();
    return this._routingAutoStart;
  }

  async ensureRoutingReady() {
    const s = this.getSettings();
    const port = parseInt(s.ghPort, 10);
    try {
      await gh.waitReady(port, 2500);
      return;
    } catch { /* nicht erreichbar */ }
    // v0.8.22: Service nicht erreichbar. Klare Meldung je nach Ursache –
    // der Nutzer muss den Service nie manuell starten.
    if (this._pipelineBusy) {
      throw new Error('Routing-Service läuft nicht: eine Daten-Operation ' +
        'läuft gerade („' + this._pipelineBusy + '"). Bitte warten, bis sie ' +
        'fertig ist (Statusleiste oben: „⏳ … läuft") – der Service startet ' +
        'danach automatisch.');
    }
    if (!this.dataStatus().hasGraph) {
      throw new Error('Routing-Service läuft nicht: Routing-Graph fehlt. ' +
        'Bitte zuerst Daten laden („Daten aktualisieren“).');
    }
    // Graph vorhanden -> Service AUTOMATISCH starten und auf Ready warten
    // (Java-Start kann dauern).
    await this._autoStartRouting();
    try {
      await gh.waitReady(port, 90000);
      return;
    } catch {
      throw new Error('Routing-Service läuft nicht und konnte nicht ' +
        'automatisch gestartet werden (Details in geocode.log).');
    }
  }

  async route(from, to) {
    // v0.8.22: Service bei Bedarf automatisch starten (s. ensureRoutingReady).
    await this.ensureRoutingReady();
    const s = this.getSettings();
    return gh.route(parseInt(s.ghPort, 10), from, to, 'car');
  }

  // Eine Quelle → viele Ziele, parallel (Batches à 10).
  // -> [{ distance, time, points } | null][] in Ziel-Reihenfolge.
  async routesFrom(from, toPoints, { concurrency = 10 } = {}) {
    // v0.8.14: Vor dem Fan-out prüfen, dass der Service läuft (s. o.).
    await this.ensureRoutingReady();
    const s = this.getSettings();
    return gh.routesFrom(parseInt(s.ghPort, 10), from, toPoints, 'car', { concurrency });
  }

  // Matrix für ein A (oder alle A) zu allen B.
  // aList: [address], bList: [address] (nur geocodete)
  async computeMatrix(aList, bList, { useCache = true } = {}) {
    const s = this.getSettings();
    const port = parseInt(s.ghPort, 10);
    if (useCache) {
      const cached = matrix.loadMatrix(this.db, aList, bList);
      if (cached) return { ...cached, fromCache: true };
    }
    // v0.8.14: Vor der (teuren) Berechnung prüfen, dass der Service läuft –
    // sonst ~90 s Timeout-Hang bei gestopptem Service (s. ensureRoutingReady).
    await this.ensureRoutingReady();
    // v0.8.23: PAAR-CACHE. Nur die FEHLENDEN (a,b)-Paare neu berechnen, statt
    // die ganze Matrix. Bisher: loadMatrix() verlangte die exakte volle
    // A×B-Liste – eine einzige neue Adresse in Set B -> kompletter Re-Compute
    // (M×N Requests). Jetzt: nur die fehlenden Zellen (hier: meist eine
    // Spalte/Zeile). useCache=false -> Cache komplett ignorieren (voller Lauf).
    const partial = useCache
      ? matrix.loadMatrixPartial(this.db, aList, bList)
      : { distances: aList.map(() => new Array(bList.length).fill(null)),
          times: aList.map(() => new Array(bList.length).fill(null)),
          missing: aList.flatMap((_, i) => bList.map((_, j) => ({ i, j }))),
          complete: false };
    if (partial.complete) {
      return { distances: partial.distances, times: partial.times, fromCache: true };
    }
    // Fehlende Paare nach Ursprung gruppieren (i -> [j, …]).
    const rows = new Map();
    for (const m of partial.missing) {
      if (!rows.has(m.i)) rows.set(m.i, []);
      rows.get(m.i).push(m.j);
    }
    // Pro Ursprung: 1×k-Matrix (k fehlende Ziele), parallel über die Ziele.
    let k = 0;
    for (const [i, js] of rows) {
      const from = [{ lat: aList[i].lat, lon: aList[i].lon }];
      const to = js.map((j) => ({ lat: bList[j].lat, lon: bList[j].lon }));
      const res = await matrix.computeMatrix(port, from, to, 'car');
      for (let c = 0; c < js.length; c++) {
        partial.distances[i][js[c]] = res.distances[0][c];
        partial.times[i][js[c]] = res.times[0][c];
      }
      k += js.length;
    }
    matrix.storeMatrix(this.db, aList, bList, { distances: partial.distances, times: partial.times });
    return { distances: partial.distances, times: partial.times, fromCache: false, computed: k };
  }

  exportMatrixCsv(aList, bList, { distances, times }, outPath) {
    return matrix.exportMatrixCsv(aList, bList, { distances, times }, outPath);
  }

  // v0.8.17: Matrix-Cache leeren (nach einem Graph-Neubau). Der Cache
  // enthält die ALTEN Werte (n/a für das neue Bundesland) – ohne das
  // liefert die UI weiter die veralteten Werte aus dem Cache.
  clearMatrixCache() {
    matrix.clearMatrix(this.db);
    this.log('Matrix-Cache geleert (Graph wurde neu importiert).');
  }

  // v0.8.33: Abgeleitete Daten NEU bauen, OHNE OSM-Download (entspricht
  // Wizard-Schritt 3–6: Master → Geocoding-Index → Graph → Routing).
  // WICHTIG (Nutzer-Report): Nach einem Backup-Restore ist app.db (inkl.
  // Geocoding-Index, Matrix-Cache, Settings) aus dem Backup, aber der
  // lokale Routing-Graph (graph/) stammt aus den ALTEN OSM-Daten – die
  // Matrix/Routen schlagen dann fehl. Mit rebuildDerived() baut der Nutzer
  // Master + Index + Graph aus den VORHANDENEN OSM-PBFs neu (kein Download).
  // -> { ...dataStatus(), graphError }
  async rebuildDerived({ onProgress } = {}) {
    const busy = this._acquirePipeline('Neubau abgeleiteter Daten');
    if (busy) throw new Error(busy);
    const mem = this.watch('Neubau abgeleiteter Daten');
    try {
      onProgress && onProgress({ phase: 'master' });
      this.log('Master-Daten werden zusammengeführt…');
      await this._buildMasterPbfCore({ onProgress });
      onProgress && onProgress({ phase: 'geoindex' });
      // v1.0.0-rc10: Routing-Server vor dem Index-Bau stoppen – sein Heap
      // (bis 6g) ist während der speicherkritischen Parse-Phase frei.
      // _importGraphCore stoppt ihn ohnehin erneut (idempotent); nach dem
      // Import startet startRouting() ihn wieder.
      this.stopRouting();
      this.log('Geocoding-Index wird gebaut…');
      const n = await this._buildGeocodeIndexCore();
      this.log(`Geocoding-Index neu gebaut: ${n} Straßen`);
      this.recomputeDataArea();
      onProgress && onProgress({ phase: 'graph' });
      this.log('Routing-Graph wird geprüft/importiert (das dauert am längsten)…');
      // v0.8.16: _importGraphCore stoppt Service + Orphans selbst.
      let graphError = null;
      let graphSkipped = false;
      try {
        const res = await this._importGraphCore();
        graphSkipped = !!res.skipped;
      } catch (e) {
        graphError = e;
      }
      try {
        await this.startRouting();
      } catch (e2) {
        throw new Error((graphError
          ? 'Graph-Import fehlgeschlagen: ' + graphError.message + '. '
          : '') + 'Routing-Service konnte nicht gestartet werden: ' + e2.message);
      }
      if (graphError) {
        this.log('WARNUNG: Routing läuft auf dem ALTEN Graph.');
        onProgress && onProgress({ phase: 'graphError' });
      } else if (!graphSkipped) {
        // Graph neu importiert -> Matrix-Cache leeren (alte Werte).
        this.clearMatrixCache();
      }
      onProgress && onProgress({ phase: 'done' });
      this.log('Neubau abgeleiteter Daten fertig.');
      const status = this.dataStatus();
      return { ...status, graphError: graphError ? graphError.message : null };
    } finally {
      mem.stop();
      this._releasePipeline();
    }
  }

  // --- Daten-Update (manuell + Intervall) ----------------------------------
  // Zeitpunkt des letzten Daten-Updates (ISO) + Intervall-Info.
  dataUpdateInfo() {
    const s = this.getSettings();
    const last = dbmod.getSetting(this.db, 'lastDataUpdate', null);
    const intervalDays = parseInt(s.updateIntervalDays, 10) || 30;
    const due = last == null
      || (Date.now() - new Date(last).getTime()) > intervalDays * 86400000;
    return { last, intervalDays, due };
  }

  // Vollständiges Daten-Update: gespeicherte Bundesländer neu laden,
  // Master + Geocoding-Index + Graph (inkrementell) neu bauen,
  // Routing neu starten, offene Adressen erneut geocoden.
  //
  // v0.8.14: Phasen-Marker ({ phase: … }) an die UI durchreichen, damit der
  // Fortschrittsbalken über ALLE Schritte sichtbar bleibt (Nutzer-Report:
  // „Fenster schließt sich, Programm sehr langsam, kein Feedback"). Ohne
  // Phasen-Marker blendet die UI den Balken nach dem Download aus – der
  // Graph-Bau (die LANGSTE Phase, Minuten) lief dann unsichtbar.
  async updateData({ onProgress } = {}) {
    const s = this.getSettings();
    const slugs = s.bundeslaender;
    if (!slugs || slugs.length === 0) throw new Error('Keine Bundesländer gespeichert');
    // v0.8.15: Sperre – kein paralleles Nachladen/Download während des
    // Updates (z. B. Nachladen lieferte gerade den Graph, dann „Daten
    // aktualisieren": zwei Importe in dasselbe graph/-Verzeichnis =
    // beschädigter Graph + 2×10 GB Heap = OOM-Crash).
    const busy = this._acquirePipeline('Daten-Update');
    if (busy) throw new Error(busy);
    // v0.8.10: Memory-Wächter (crash.log) für die gesamte lange Operation.
    const mem = this.watch('Daten-Update');
    try {
      // v0.8.23: parallel + ETag-Skip (s. _downloadSlugs). Unveränderte
      // Bundesländer (gleicher ETag) werden NICHT neu geladen -> der Master-
      // Build (und ggf. der Graph-Import) kann übersprungen werden (Punkt 4).
      this.log(`Lade ${slugs.length} Bundesländer neu…`);
      const dlResults = await this._downloadSlugs(slugs, { onProgress });
      dbmod.setSetting(this.db, 'lastDataUpdate', new Date().toISOString());
      // v1.0.0-rc12 ("Delta-lite"): Sind ALLE Bundesländer unverändert
      // (ETag-Skip), sind Master + Index + Graph bereits aktuell – der
      // komplette Neubau (Stunden) wird übersprungen. Nur der
      // Routing-Service wird (idempotent) neu gestartet und offene
      // Adressen erneut geocodet.
      const allUnchanged = dlResults.length > 0 && dlResults.every((r) => r.skipped);
      if (allUnchanged) {
        this.log('Daten-Update: Alle Bundesländer unverändert (ETag) – ' +
          'Master, Geocoding-Index und Graph sind aktuell, Neubau übersprungen.');
        onProgress && onProgress({ phase: 'graph' });
        await this.startRouting();
        onProgress && onProgress({ phase: 'geocode' });
        this.log('Offene Adressen werden erneut geocodet…');
        await this.geocodeSet('A');
        await this.geocodeSet('B');
        onProgress && onProgress({ phase: 'done' });
        this.log('Daten-Update fertig (keine Änderungen).');
        return { ...this.dataStatus(), graphError: null };
      }
      onProgress && onProgress({ phase: 'master' });
      this.log('Master-Daten werden zusammengeführt…');
      await this._buildMasterPbfCore();
      onProgress && onProgress({ phase: 'geoindex' });
      this.log('Geocoding-Index wird gebaut…');
      const n = await this._buildGeocodeIndexCore();
      this.log(`Geocoding-Index neu gebaut: ${n} Straßen`);
      this.recomputeDataArea();
      onProgress && onProgress({ phase: 'graph' });
      this.log('Routing-Graph wird geprüft/importiert (das dauert am längsten)…');
      // v0.8.16: _importGraphCore stoppt Service + Orphans selbst (s. dort).
      // Schlägt der Import FEHL, stoppen wir nicht einfach – der Service
      // wird mit dem (alten) Graph neu gestartet und der Nutzer bekommt
      // eine klare Warnung (s. applyBundeslaender).
      // v0.8.23: Skip (Daten unverändert) -> Graph ist aktuell: Service
      // (idempotent) neu starten, Matrix-Cache NICHT leeren (immer noch gültig).
      let graphError = null;
      let graphSkipped = false;
      try {
        const res = await this._importGraphCore();
        graphSkipped = !!res.skipped;
      } catch (e) {
        graphError = e;
      }
      try {
        await this.startRouting();
      } catch (e2) {
        throw new Error((graphError
          ? 'Graph-Import fehlgeschlagen: ' + graphError.message + '. '
          : '') + 'Routing-Service konnte nicht gestartet werden: ' + e2.message);
      }
      if (graphError) {
        this.log('WARNUNG: Routing läuft auf dem ALTEN Graph – bitte „Daten ' +
          'aktualisieren" erneut ausführen.');
        onProgress && onProgress({ phase: 'graphError' });
      } else if (!graphSkipped) {
        // v0.8.17: Graph neu importiert -> Matrix-Cache leeren (s. o.).
        this.clearMatrixCache();
      }
      onProgress && onProgress({ phase: 'geocode' });
      this.log('Offene Adressen werden erneut geocodet…');
      // v0.8.23: geocodeSet ist jetzt async (Batch-Transaktionen + Yield).
      await this.geocodeSet('A');
      await this.geocodeSet('B');
      onProgress && onProgress({ phase: 'done' });
      this.log('Daten-Update fertig.');
      const status = this.dataStatus();
      // v0.8.16: graphError durchreichen, damit die UI eine klare Warnung
      // zeigen kann (Routing läuft auf dem alten Graph).
      return { ...status, graphError: graphError ? graphError.message : null };
    } finally {
      mem.stop();
      this._releasePipeline();
    }
  }

  // --- Kartenkacheln (Offline-Cache) ----------------------------------------
  // Liefert eine Kachel als Data-URL (base64). Cache-Treffer: lokal.
  // Cache-Miss: von der konfigurierten Tile-URL laden, speichern, zurückgeben.
  // -> { dataUrl, fromCache } | null (nicht verfügbar)
  //
  // PERFORMANCE: Der tile_index-DB-Write passiert NUR beim Cache-Miss (neue
  // Kachel). Beim Cache-Treffer wäre der upsert reiner Overhead (gleiche
  // Werte, nur updated_at) – bei vielen Kacheln pro Kartenansicht summiert
  // sich das spürbar (v0.8.0: "Kacheln laden sehr langsam").
  //
  // v1.0.0-rc3 (Issue #2): Kacheln laufen durch denselben Proxy wie der
  // OSM-Download (s.proxyUrl) – auf Firewall-Systemen blockiert die Firewall
  // die DIREKTE Verbindung zum Tile-Server (tile.openstreetmap.de) -> leere
  // Karte ohne jede Diagnose. Fehler werden erfasst (_logTileError, rate-
  // limitiert) mit den relevanten Faktoren (Code, Ziel-URL, Proxy).
  async getTile(z, x, y) {
    const file = path.join(this.tileDir, String(z), `${x}_${y}.png`);
    if (fs.existsSync(file)) {
      const buf = fs.readFileSync(file);
      // v0.8.18: bytes sicherstellen (ältere Zeilen ohne Größe).
      this._ensureTileBytes(z, x, y, path.relative(this.dataDir, file), buf.length);
      return { dataUrl: 'data:image/png;base64,' + buf.toString('base64'), fromCache: true };
    }
    const s = this.getSettings();
    const url = s.tileUrl
      .replace('{z}', String(z)).replace('{x}', String(x)).replace('{y}', String(y));
    let buf;
    try {
      buf = await this._httpGetBuffer(url, 15000, s.proxyUrl || '');
    } catch (e) {
      // v1.0.0-rc3 (Issue #2): Kachel-Fehler erfassen (bisher: stille null
      // -> leere Karte, keine Diagnose). Rate-limitiert, s. _logTileError.
      this._logTileError(url, e, s.proxyUrl || '');
      return null;
    }
    if (!buf || buf.length === 0) return null;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, buf);
    // v0.8.18: bytes mitspeichern (tileStats() liest SUM(bytes) aus der DB,
    // statt den Cache-Ordner synchron zu walken – das blockierte den
    // Main-Event-Loop und machte die UI mit wachsendem Cache immer langsamer).
    this.db.prepare(
      'INSERT INTO tile_index (z, x, y, file, bytes, updated_at) VALUES (?, ?, ?, ?, ?, datetime(\'now\')) ' +
      'ON CONFLICT(z, x, y) DO UPDATE SET file = excluded.file, bytes = excluded.bytes, updated_at = excluded.updated_at'
    ).run(z, x, y, path.relative(this.dataDir, file), buf.length);
    return { dataUrl: 'data:image/png;base64,' + buf.toString('base64'), fromCache: false };
  }

  // v0.8.18: Stellt sicher, dass die tile_index-Zeile die Größe (bytes)
  // kennt. Nur bei Cache-Treffer nötig (Download schreibt bytes selbst).
  // Zeile ohne bytes -> bytes setzen; Zeile fehlt -> anlegen.
  _ensureTileBytes(z, x, y, relFile, size) {
    const row = this.db
      .prepare('SELECT bytes FROM tile_index WHERE z = ? AND x = ? AND y = ?')
      .get(z, x, y);
    if (!row) {
      this.db.prepare(
        'INSERT INTO tile_index (z, x, y, file, bytes, updated_at) ' +
        'VALUES (?, ?, ?, ?, ?, datetime(\'now\'))'
      ).run(z, x, y, relFile, size);
    } else if (row.bytes == null) {
      this.db.prepare('UPDATE tile_index SET bytes = ? WHERE z = ? AND x = ? AND y = ?')
        .run(size, z, x, y);
    }
  }

  // HTTP-GET -> Buffer (http/https).
  // Sendet einen User-Agent: OSM-Tile-Server verweigern Requests ohne
  // identifizierbaren Client (403, Usage-Policy).
  // v1.0.0-rc3 (Issue #2): Proxy-Unterstützung (proxyUrl, leer = Direkt-
  // verbindung). Kacheln laufen durch denselben Proxy wie der OSM-Download:
  // auf Firewall-Systemen blockiert die Firewall die DIREKTE Verbindung zum
  // Tile-Server -> leere Karte. HTTPS = CONNECT-Tunnel, HTTP = absolute-URI-
  // Form (s. osm.parseProxy/connectViaProxy).
  _httpGetBuffer(url, timeoutMs, proxyUrl = '') {
    return new Promise((resolve, reject) => {
      const isHttps = url.startsWith('https');
      const mod = isHttps ? require('https') : require('http');
      const opts = {
        timeout: timeoutMs,
        headers: { 'User-Agent': `AussendienstRoutenplaner/${APP_VERSION} (offline tile cache)` },
      };
      // Proxy-Optionen (nur wenn proxyUrl gesetzt ist).
      if (proxyUrl && proxyUrl.trim()) {
        let proxy;
        try { proxy = osm.parseProxy(proxyUrl.trim()); }
        catch (e) { return reject(new Error('Ungültige Proxy-URL: ' + proxyUrl + ' (' + e.message + ')')); }
        if (isHttps) {
          const tu = new URL(url);
          const target = { host: tu.hostname, port: tu.port ? parseInt(tu.port, 10) : 443 };
          opts.createConnection = (o, cb) => osm.connectViaProxy(proxy, cb, target);
        } else {
          opts.host = proxy.host;
          opts.port = proxy.port;
          opts.path = url; // absolute-URI-Form: der Proxy holt die Datei.
        }
      }
      const req = mod.get(url, opts, (res) => {
        if (res.statusCode !== 200) {
          res.resume();
          reject(new Error('HTTP ' + res.statusCode));
          return;
        }
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => resolve(Buffer.concat(chunks)));
      });
      req.on('timeout', () => req.destroy(new Error('timeout')));
      req.on('error', reject);
    });
  }

  // v1.0.0-rc3 (Issue #2): Kachel-Fehler erfassen (Fehlersammler). Bisher
  // gab getTile bei einem Fehler STILLE null zurück -> leere Karte, keine
  // Diagnose ("Karte wird nicht angezeigt", diag/crash-log unauffällig).
  // Jetzt: die relevanten Faktoren (Fehler-Code, Ziel-URL, Proxy) werden
  // erfasst und in geocode.log geschrieben.
  //
  // RATE-LIMIT: Eine Kartenansicht lädt DUSZENDE Kacheln; wenn die Firewall
  // blockiert, fehlschlägen alle -> ohne Limit würde das Log mit hunderten
  // identischen Zeilen fluten. Pro Fehler-Code wird die ERSTE Meldung
  // komplett geloggt (mit Beispiel-URL), danach nur noch ein Zähler. Nach
  // 30 s (neues Fenster) wird der nächste Fehler wieder komplett geloggt.
  _logTileError(url, e, proxyUrl) {
    const code = (e && e.code) || (e && e.message ? e.message : 'unbekannt');
    const now = Date.now();
    if (!this._tileErr) this._tileErr = {};
    const rec = this._tileErr[code];
    if (rec && now - rec.last < 30000) {
      rec.count++;
      rec.last = now;
      // Alle 50 weiteren Fehler: kurze Zusammenfassung (statt jeder Zeile).
      if (rec.count % 50 === 0) {
        this.log(`Kachel-Download: ${rec.count}× "${code}" (letzte: ${url})`);
      }
      return;
    }
    this._tileErr[code] = { count: 1, last: now };
    // Erste Meldung: komplette Diagnose (Code, Ziel-URL, Proxy).
    const proxyNote = proxyUrl ? ` | Proxy: ${proxyUrl}` : ' | Proxy: keiner (Direktverbindung)';
    const hint = code === 'ECONNREFUSED' || code === 'ECONNRESET' || code === 'ETIMEDOUT' || code === 'EAI_AGAIN'
      ? ' – Netzwerk-/Firewall-Problem. Falls nur der Proxy-Port frei ist: Proxy in den Einstellungen setzen (betrifft OSM-Download UND Kacheln).'
      : '';
    this.log(`Kachel-Download FEHLER: ${code} | Ziel: ${url}${proxyNote}${hint}`);
  }

  // Statistik: Anzahl + Größe des Kachel-Caches.
  // v0.8.18: NUR noch eine DB-Abfrage (SUM(bytes)). Bisher: synchroner
  // FS-Walk (readdirSync + statSync pro Datei) über den gesamten Cache bei
  // JEDEM Aufruf. Der Cache wächst mit jeder Kartenbewegung und dataStatus()
  // wird pro Aktion mehrfach aufgerufen -> Main-Event-Loop (IPC->UI) wurde
  // in immer längeren Bursts blockiert -> UI ruckelte, CPU/RAM unauffällig.
  // Die Größe kommt jetzt aus tile_index.bytes (wird bei Download/Caching
  // geschrieben, bei alten Zeilen per Migration/Backfill nachgereicht).
  tileStats() {
    const row = this.db
      .prepare('SELECT COUNT(*) c, COALESCE(SUM(bytes), 0) b FROM tile_index')
      .get();
    return { count: row.c, bytes: row.b };
  }

  // Kachel-Cache leeren (Dateien + Index).
  clearTiles() {
    if (fs.existsSync(this.tileDir)) {
      for (const e of fs.readdirSync(this.tileDir, { withFileTypes: true })) {
        if (e.isDirectory()) fs.rmSync(path.join(this.tileDir, e.name), { recursive: true, force: true });
      }
    }
    this.db.prepare('DELETE FROM tile_index').run();
    return this.tileStats();
  }

  // --- Status --------------------------------------------------------------
  // Bounding-Box aller geladenen OSM-Daten (Bundesländer).
  // Wird in einer Setting gecacht und nur bei Datenänderung neu berechnet
  // (osmium fileinfo pro PBF ist langsam -> nicht bei jedem dataStatus).
  // -> { south, west, north, east } | null (keine Daten).
  recomputeDataArea() {
    let files = [];
    try {
      files = fs.readdirSync(this.osmDir)
        .filter((f) => f.endsWith('.osm.pbf') && f !== 'master.osm.pbf')
        .map((f) => path.join(this.osmDir, f));
    } catch { return null; }
    if (files.length === 0) {
      dbmod.setSetting(this.db, 'dataArea', 'null');
      return null;
    }
    let s = Infinity, w = Infinity, n = -Infinity, e = -Infinity;
    for (const f of files) {
      const bb = osm.pbfBoundingBox(f, this.osmiumPath);
      if (!bb) continue;
      if (bb.south < s) s = bb.south;
      if (bb.west < w) w = bb.west;
      if (bb.north > n) n = bb.north;
      if (bb.east > e) e = bb.east;
    }
    if (!Number.isFinite(s) || !Number.isFinite(w)) {
      dbmod.setSetting(this.db, 'dataArea', 'null');
      return null;
    }
    const area = { south: s, west: w, north: n, east: e };
    dbmod.setSetting(this.db, 'dataArea', JSON.stringify(area));
    return area;
  }

  // Gecachte Daten-Fläche (schnell, kein osmium).
  cachedDataArea() {
    try {
      const raw = dbmod.getSetting(this.db, 'dataArea', null);
      return raw ? JSON.parse(raw) : null;
    } catch { return null; }
  }

  dataStatus() {
    const s = this.getSettings();
    const slugs = Array.isArray(s.bundeslaender) ? s.bundeslaender : [];
    const master = path.join(this.osmDir, 'master.osm.pbf');
    // v0.8.13: GraphHopper 11.x erzeugt KEINE graph.info-Datei mehr, sondern
    // properties.txt (datareader.import.date, profiles=car|…) + properties.
    // Der alte Check (graph.info) lief deshalb immer auf "fehlt", obwohl der
    // Import erfolgreich war. properties.txt ist der zuverlässige Marker.
    const graphFile = path.join(this.graphDir, 'properties.txt');
    const graphFileFallback = path.join(this.graphDir, 'properties');
    const streets = this.db.prepare('SELECT COUNT(*) c FROM geo_streets').get().c;
    const hn = this.db.prepare('SELECT COUNT(*) c FROM geo_house_numbers').get().c;
    const a = this.db.prepare("SELECT COUNT(*) c FROM addresses WHERE set_name='A'").get().c;
    const b = this.db.prepare("SELECT COUNT(*) c FROM addresses WHERE set_name='B'").get().c;
    // v0.8.13: 'manual' (manuell gesetzter Pin) zählt wie geocodet.
    const aGeo = this.db.prepare("SELECT COUNT(*) c FROM addresses WHERE set_name='A' AND geocode_status IN ('confirmed','interpolated','manual')").get().c;
    const bGeo = this.db.prepare("SELECT COUNT(*) c FROM addresses WHERE set_name='B' AND geocode_status IN ('confirmed','interpolated','manual')").get().c;
    return {
      bundeslaender: slugs,
      area: this.cachedDataArea(),
      hasMaster: fs.existsSync(master),
      masterSize: fs.existsSync(master) ? fs.statSync(master).size : 0,
      hasGraph: fs.existsSync(graphFile) || fs.existsSync(graphFileFallback),
      geoStreets: streets,
      geoHouseNumbers: hn,
      // v0.8.8: Pfad der Geocoding-Log-Datei (für den Nutzer teilbar).
      logPath: this.logPath,
      tiles: this.tileStats(),
      counts: { a, b, aGeo, bGeo },
    };
  }

  // v0.8.25: Backup-Status für die UI (Daten-Tab): Größe von app.db (der
  // Kern-Datensatz) + Anzahl/Größe der OSM-PBFs (optional im Backup).
  backupStatus() {
    const dbFile = path.join(this.dataDir, 'app.db');
    const dbBytes = fs.existsSync(dbFile) ? fs.statSync(dbFile).size : 0;
    const osmDir = path.join(this.dataDir, 'osm');
    let osmCount = 0, osmBytes = 0;
    if (fs.existsSync(osmDir)) {
      for (const f of fs.readdirSync(osmDir)) {
        if (f.endsWith('.osm.pbf')) {
          osmCount++;
          try { osmBytes += fs.statSync(path.join(osmDir, f)).size; } catch { }
        }
      }
    }
    return { dbBytes, osmCount, osmBytes };
  }

  close() {
    this._closed = true;
    this.stopRouting();
    try { this.db.close(); } catch { }
  }
}

module.exports = { Service, BUNDESLAENDER, DEFAULTS };
