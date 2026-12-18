'use strict';
// Backup + Restore der Daten (app.db, optional OSM).
// Reines Node.js (kein Electron) → headless testbar.
//
// v0.8.25: Das Tool ist ein Planungs-Werkzeug – die Adressen, der
// Matrix-Cache, die Einstellungen und der Geocoding-Index liegen ALLE in
// einer einzigen Datei (data/app.db). Bei einem Laptop-Crash/Defekt wäre das
// weg. createBackup() zippt app.db (immer) + optional die OSM-PBFs (groß,
// aber re-downloadbar). extractBackup() entpackt sicher (Zip-Slip-Schutz).
//
// Streaming: OSM-PBFs sind 100–300 MB. archiver/yauzl streamen (keine
// komplette Datei im V8-Heap, anders als adm-zip).
//
// WICHTIG (v0.8.28): archiver ist hier Version 7 (CommonJS), NICHT 8.
// archiver 8 ist ein reines ES-Module ("type": "module") – require() von
// ESM funktioniert auf Node 22+ (lokale Tests), ABER NICHT auf Node 20
// (Electron 33 = Node 20.18). Das war der Start-Crash im packaged
// Windows-Release (ERR_REQUIRE_ESM). archiver 7 ist CJS und hat die
// Factory-API archiver('zip', {...}) statt der Klasse new ZipArchive().
const fs = require('fs');
const path = require('path');
const archiver = require('archiver');
const yauzl = require('yauzl');

// App-Version (für backup-info.json) – aus package.json.
function appVersion() {
  try { return require('../../package.json').version; } catch { return '0.0.0'; }
}

// Erzeugt ein Backup-Zip.
// opts: { dataDir, outPath, includeOsm, db }
//   - app.db wird IMMER aufgenommen (Adressen, Matrix-Cache, Einstellungen,
//     Geocoding-Index) – das ist das Kern-Datensatz.
//   - includeOsm=true nimmt zusätzlich osm/*.osm.pbf auf (groß, re-downloadbar).
//   - db (optional, besser-sqlite3-Handle): die DB läuft im WAL-Modus –
//     frische Daten liegen in app.db-wal, NICHT in app.db. Ohne Checkpoint
//     wäre das Backup STUMM LEER (nur der letzte Checkpoint-Stand). Mit
//     db wird vor dem Lesen ein TRUNCATE-Checkpoint gefahren.
// -> { path, bytes, entries: [names] }
function createBackup({ dataDir, outPath, includeOsm = false, db = null }) {
  return new Promise((resolve, reject) => {
    // WAL in die Haupt-DB einbauen (sonst fehlen die letzten Writes).
    if (db) {
      try { db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').run(); } catch { }
    }
    const info = {
      app: 'aussendienst',
      version: appVersion(),
      created: new Date().toISOString(),
      includeOsm,
    };
    const entries = [];
    const out = fs.createWriteStream(outPath);
    const a = archiver('zip', { zlib: { level: 6 } });
    let settled = false;
    const fail = (e) => { if (!settled) { settled = true; try { out.destroy(); } catch { } reject(e); } };
    out.on('close', () => {
      if (settled) return;
      settled = true;
      resolve({ path: outPath, bytes: out.bytesWritten, entries });
    });
    a.on('error', fail);
    out.on('error', fail);
    a.pipe(out);
    // app.db (Kern-Daten, immer).
    const dbFile = path.join(dataDir, 'app.db');
    if (fs.existsSync(dbFile)) {
      a.append(fs.createReadStream(dbFile), { name: 'app.db' });
      entries.push('app.db');
    }
    // OSM-PBFs (optional, groß).
    if (includeOsm) {
      const osmDir = path.join(dataDir, 'osm');
      if (fs.existsSync(osmDir)) {
        for (const f of fs.readdirSync(osmDir).sort()) {
          if (f.endsWith('.osm.pbf')) {
            a.append(fs.createReadStream(path.join(osmDir, f)), { name: 'osm/' + f });
            entries.push('osm/' + f);
          }
        }
      }
    }
    // Info (klein, zuletzt).
    a.append(JSON.stringify(info, null, 2), { name: 'backup-info.json' });
    entries.push('backup-info.json');
    a.finalize();
  });
}

// Listet den Inhalt eines Backup-Zips (für die UI-Vorschau + Validierung).
// -> { entries: [{ name, size }], info }
function listBackup(zipPath) {
  return new Promise((resolve, reject) => {
    yauzl.open(zipPath, { lazyEntries: true }, (err, zip) => {
      if (err) return reject(err);
      const entries = [];
      let info = null;
      let infoPending = false;
      zip.readEntry();
      zip.on('entry', (e) => {
        entries.push({ name: e.fileName, size: e.size });
        if (e.fileName === 'backup-info.json') {
          infoPending = true;
          zip.openReadStream(e, (err2, stream) => {
            if (err2) { infoPending = false; return; }
            let data = '';
            stream.on('data', (c) => { data += c; });
            stream.on('end', () => {
              infoPending = false;
              try { info = JSON.parse(data); } catch { info = null; }
            });
          });
        }
        zip.readEntry();
      });
      zip.on('end', () => {
        // info-Stream kann noch laufen (klein, aber asynchron).
        const wait = (n) => {
          if (!infoPending || n > 50) return resolve({ entries, info });
          setTimeout(() => wait(n + 1), 10);
        };
        wait(0);
      });
      zip.on('error', reject);
    });
  });
}

// Entpackt ein Backup-Zip nach destDir (sicher: Zip-Slip-Schutz).
// -> { entries: [names] }
// Deterministisch: resolve erst wenn yauzl SAUBER fertig ist ('end' – bei
// einem Fehler emittiert yauzl KEIN 'end') UND alle Datei-Streams fertig
// sind. Ohne die 'end'-Bedingung würde ein schneller Datei-Stream (kleine
// app.db) das Promise auflösen, BEVOR ein späterer yauzl-Fehler (z. B.
// Zip-Slip) eintrifft -> Race.
function extractBackup(zipPath, destDir) {
  return new Promise((resolve, reject) => {
    fs.mkdirSync(destDir, { recursive: true });
    const root = path.resolve(destDir);
    const extracted = [];
    let settled = false;
    let ended = false;
    let pending = 0;
    let zipRef = null;
    const fail = (e) => {
      if (settled) return;
      settled = true;
      if (zipRef) { try { zipRef.close(); } catch { } }
      reject(e);
    };
    const finish = () => {
      if (settled || !ended || pending > 0) return;
      settled = true;
      resolve({ entries: extracted });
    };
    yauzl.open(zipPath, { lazyEntries: true }, (err, zip) => {
      if (err) return fail(err);
      zip.readEntry();
      zip.on('entry', (e) => {
        if (e.fileName.endsWith('/')) { zip.readEntry(); return; } // Verzeichnis
        // Zip-Slip-Schutz: Ziel muss unterhalb von destDir liegen.
        const dest = path.resolve(root, e.fileName);
        if (dest !== root && !dest.startsWith(root + path.sep)) {
          return fail(new Error('Ungültiger Pfad im Backup (Zip-Slip): ' + e.fileName));
        }
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        pending++;
        zip.openReadStream(e, (err2, stream) => {
          if (err2) { pending--; return fail(err2); }
          const ws = fs.createWriteStream(dest);
          stream.pipe(ws);
          ws.on('finish', () => { extracted.push(e.fileName); pending--; finish(); });
          ws.on('error', (e3) => { pending--; fail(e3); });
        });
        zip.readEntry();
      });
      zip.on('end', () => { ended = true; finish(); });
      zip.on('error', fail);
    });
  });
}

// v0.8.32: Versions-Vergleich (semver-artig, numerisch pro Segment).
// -> -1 (a < b), 0 (gleich), 1 (a > b). Fehlt ein Segment, zählt es als 0.
function compareVersions(a, b) {
  const pa = String(a || '').split('.').map((x) => parseInt(x, 10) || 0);
  const pb = String(b || '').split('.').map((x) => parseInt(x, 10) || 0);
  const n = Math.max(pa.length, pb.length);
  for (let i = 0; i < n; i++) {
    const x = pa[i] || 0, y = pb[i] || 0;
    if (x !== y) return x < y ? -1 : 1;
  }
  return 0;
}

// v0.8.32: Kompatibilitätsprüfung eines Backups gegen die aktuelle App-Version.
// info = Inhalt von backup-info.json (oder null, wenn das Backup keine
// Info-Datei hat – sehr alte Backups). currentVersion = App-Version.
// -> { compatible, backupVersion, currentVersion, level, reason }
//   level: 'ok'      – Versionen identisch.
//          'older'   – Backup älter (Schema-Migration läuft beim Restore).
//          'newer'   – Backup NEUER als die App -> NICHT kompatibel (blockiert).
//          'unknown' – keine Versionsinfo -> Restore möglich, aber ungeprüft.
function checkCompatibility(info, currentVersion) {
  const backupVersion = (info && info.version) || null;
  if (!backupVersion) {
    return {
      compatible: true, backupVersion: null, currentVersion, level: 'unknown',
      reason: 'Keine Versionsinfo im Backup (älteres Backup) – Restore möglich, ' +
        'Kompatibilität konnte nicht geprüft werden.',
    };
  }
  const cmp = compareVersions(backupVersion, currentVersion);
  if (cmp === 0) {
    return { compatible: true, backupVersion, currentVersion, level: 'ok', reason: 'Versionen identisch.' };
  }
  if (cmp < 0) {
    return {
      compatible: true, backupVersion, currentVersion, level: 'older',
      reason: 'Backup stammt von einer älteren Version (v' + backupVersion +
        '). Das Daten-Schema wird beim Restore automatisch migriert.',
    };
  }
  return {
    compatible: false, backupVersion, currentVersion, level: 'newer',
    reason: 'Backup stammt von einer NEUEN Version (v' + backupVersion +
      ') als die aktuelle App (v' + currentVersion + '). Bitte zuerst die App ' +
      'auf v' + backupVersion + ' oder neuer aktualisieren, dann Restore.',
  };
}

module.exports = { createBackup, listBackup, extractBackup, appVersion, compareVersions, checkCompatibility };
