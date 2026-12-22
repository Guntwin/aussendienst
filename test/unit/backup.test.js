'use strict';
// v0.8.25: Backup + Restore (Punkt 4) – Core-Modul headless testen.
// createBackup/listBackup/extractBackup (archiver 7 + yauzl 3, streaming).
// v0.8.28: archiver 7 (CJS) statt 8 (ESM-only) – require() von ESM geht
// nicht auf Node 20 (Electron 33), nur auf Node 22+ (lokale Tests).
const test = require('node:test');
const assert = require('node:assert');
const os = require('os');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { open } = require('../../src/core/db');
const addr = require('../../src/core/addresses');
const backup = require('../../src/core/backup');

function tmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

// v0.8.28-Regression: archiver MUSS CommonJS sein. archiver 8 ist ein
// reines ES-Module ("type": "module") – require() von ESM geht auf Node 22+
// (deshalb liefen die Tests lokal grün), ABER NICHT auf Node 20 (Electron 33
// = Node 20.18). Das war der Start-Crash im packaged Windows-Release
// (ERR_REQUIRE_ESM). Dieser Test bricht, wenn jemand archiver auf 8+ upgradet.
test('archiver ist CommonJS (kein ESM-only, sonst bricht Electron 33)', () => {
  const pkg = require('archiver/package.json');
  assert.notStrictEqual(pkg.type, 'module',
    'archiver ist ESM-only ("type": "module") – require() scheitert auf Node 20 (Electron 33). ' +
    'Nutze archiver 7 (CJS) oder wechsle backup.js auf dynamic import().');
  // Und die Factory-API muss vorhanden sein (v7), nicht nur die Klasse (v8).
  const archiver = require('archiver');
  assert.strictEqual(typeof archiver, 'function', 'archiver 7: Factory-Funktion');
  assert.strictEqual(typeof archiver.registerFormat, 'function');
});

// Füllt ein Datenverzeichnis mit app.db (Adressen + Einstellungen) + OSM-Datei.
function seedDataDir(dir) {
  const db = open(dir);
  addr.importCsv(db, 'A', 'ID;Straße;PLZ;Ort\nA1;Hauptstraße 1;12345;Beispiel');
  addr.importCsv(db, 'B', 'ID;Straße;PLZ;Ort\nB1;Musterweg 2;54321;Test');
  db.prepare("INSERT INTO settings (key, value) VALUES ('ghPort', '9123')").run();
  db.close();
  fs.mkdirSync(path.join(dir, 'osm'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'osm', 'bayern.osm.pbf'), Buffer.from('PBF-DATEN-BAYERN'));
  fs.writeFileSync(path.join(dir, 'osm', 'notiz.txt'), 'kein PBF – wird ignoriert');
}

test('createBackup: app.db immer, OSM optional (v0.8.25)', async () => {
  const dataDir = tmpDir('bk-src-');
  const out = path.join(dataDir, '..', 'bk-out.zip');
  seedDataDir(dataDir);

  // Ohne OSM: nur app.db + backup-info.json.
  const r1 = await backup.createBackup({ dataDir, outPath: out, includeOsm: false });
  assert.ok(r1.bytes > 0);
  assert.deepStrictEqual(r1.entries.sort(), ['app.db', 'backup-info.json']);

  // Mit OSM: zusätzlich osm/*.osm.pbf (nicht notiz.txt).
  const r2 = await backup.createBackup({ dataDir, outPath: out, includeOsm: true });
  assert.deepStrictEqual(r2.entries.sort(), ['app.db', 'backup-info.json', 'osm/bayern.osm.pbf']);

  // listBackup: Einträge + Info (Version aus package.json).
  const info = await backup.listBackup(out);
  assert.ok(info.entries.some((e) => e.name === 'app.db'));
  assert.ok(info.entries.some((e) => e.name === 'osm/bayern.osm.pbf'));
  assert.strictEqual(info.info.app, 'aussendienst');
  assert.ok(info.info.version, 'Version gesetzt');
  assert.ok(info.info.created, 'Zeitstempel gesetzt');
  assert.strictEqual(info.info.includeOsm, true);

  fs.rmSync(out, { force: true });
  fs.rmSync(dataDir, { recursive: true, force: true });
});

test('extractBackup: Roundtrip (Daten überleben Backup + Restore) (v0.8.25)', async () => {
  const src = tmpDir('bk-src-');
  const dst = tmpDir('bk-dst-');
  const out = path.join(src, 'backup.zip');
  seedDataDir(src);
  await backup.createBackup({ dataDir: src, outPath: out, includeOsm: true });

  const res = await backup.extractBackup(out, dst);
  assert.ok(res.entries.includes('app.db'));
  assert.ok(res.entries.includes('osm/bayern.osm.pbf'));

  // DB im Ziel ist lesbar und enthält die Adressen + Einstellungen.
  const db = open(dst);
  const a = addr.list(db, 'A');
  const b = addr.list(db, 'B');
  assert.strictEqual(a.length, 1);
  assert.strictEqual(a[0].ext_id, 'A1');
  assert.strictEqual(b.length, 1);
  assert.strictEqual(db.prepare("SELECT value FROM settings WHERE key = 'ghPort'").get().value, '9123');
  db.close();
  // OSM-Datei identisch.
  assert.strictEqual(
    fs.readFileSync(path.join(dst, 'osm', 'bayern.osm.pbf'), 'utf8'),
    'PBF-DATEN-BAYERN'
  );

  fs.rmSync(src, { recursive: true, force: true });
  fs.rmSync(dst, { recursive: true, force: true });
});

// Baut eine ROHE Zip-Datei (ohne archiver), damit ein bösartiger
// "../evil.txt"-Eintrag NICHT normalisiert wird (archiver würde ihn
// selbst bereinigen). Nur für den Zip-Slip-Test.
function buildRawZipWithSlip(zipPath) {
  const files = [
    { name: 'app.db', data: Buffer.from('FAKE-DB') },
    { name: '../evil.txt', data: Buffer.from('BOESARTIG') },
  ];
  const chunks = [];
  const central = [];
  let offset = 0;
  for (const f of files) {
    const nameBuf = Buffer.from(f.name);
    const crc = zlib.crc32 ? zlib.crc32(f.data) : 0;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);   // Local file header signature
    local.writeUInt16LE(20, 4);            // version needed
    local.writeUInt16LE(0, 6);             // flags
    local.writeUInt16LE(0, 8);             // method: stored
    local.writeUInt16LE(0, 10);            // mod time
    local.writeUInt16LE(0, 12);            // mod date
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(f.data.length, 18); // compressed size
    local.writeUInt32LE(f.data.length, 22); // uncompressed size
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);            // extra len
    chunks.push(local, nameBuf, f.data);

    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0);       // Central dir file header
    cd.writeUInt16LE(20, 4);               // version made by
    cd.writeUInt16LE(20, 6);               // version needed
    cd.writeUInt16LE(0, 8);                // flags
    cd.writeUInt16LE(0, 10);               // method
    cd.writeUInt16LE(0, 12);               // time
    cd.writeUInt16LE(0, 14);               // date
    cd.writeUInt32LE(crc, 16);
    cd.writeUInt32LE(f.data.length, 20);
    cd.writeUInt32LE(f.data.length, 24);
    cd.writeUInt16LE(nameBuf.length, 28);
    cd.writeUInt32LE(offset, 42);          // local header offset
    central.push(cd, nameBuf);
    offset += local.length + nameBuf.length + f.data.length;
  }
  const cdBuf = Buffer.concat(central);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);       // EOCD
  eocd.writeUInt16LE(files.length, 8);
  eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  fs.writeFileSync(zipPath, Buffer.concat([...chunks, cdBuf, eocd]));
}

test('extractBackup: Zip-Slip-Schutz (../-Pfad wird abgelehnt) (v0.8.25)', async () => {
  const dir = tmpDir('bk-slip-');
  const zipPath = path.join(dir, 'slip.zip');
  buildRawZipWithSlip(zipPath);
  // extractBackup lehnt "../"-Pfade deterministisch ab (Zwei-Schicht-Schutz:
  // yauzl + eigener Pfad-Check). Wichtig: KEINE Datei außerhalb von destDir.
  await assert.rejects(() => backup.extractBackup(zipPath, dir));
  assert.ok(!fs.existsSync(path.join(dir, '..', 'evil.txt')), 'keine Datei außerhalb von destDir');
  assert.ok(!fs.existsSync(path.join(dir, 'evil.txt')));
  fs.rmSync(dir, { recursive: true, force: true });
});

test('listBackup: ungültiges Zip wirft Fehler (v0.8.25)', async () => {
  const dir = tmpDir('bk-bad-');
  const bad = path.join(dir, 'bad.zip');
  fs.writeFileSync(bad, 'das ist kein zip');
  await assert.rejects(() => backup.listBackup(bad));
  fs.rmSync(dir, { recursive: true, force: true });
});

// --- v0.8.32: Kompatibilitätsprüfung (Backup-Version vs. App-Version) -------

test('compareVersions: numerisch pro Segment (v0.8.32)', () => {
  assert.strictEqual(backup.compareVersions('0.8.32', '0.8.32'), 0);
  assert.strictEqual(backup.compareVersions('0.8.31', '0.8.32'), -1);
  assert.strictEqual(backup.compareVersions('0.8.33', '0.8.32'), 1);
  // Mehrstellig: 0.9.0 > 0.8.99 (nicht lexikografisch).
  assert.strictEqual(backup.compareVersions('0.9.0', '0.8.99'), 1);
  assert.strictEqual(backup.compareVersions('1.0.0', '0.99.99'), 1);
  // Fehlt ein Segment, zählt es als 0.
  assert.strictEqual(backup.compareVersions('0.8', '0.8.0'), 0);
  assert.strictEqual(backup.compareVersions('0.8.1', '0.8'), 1);
});

test('checkCompatibility: Versionen identisch -> ok (v0.8.32)', () => {
  const r = backup.checkCompatibility({ version: '0.8.32' }, '0.8.32');
  assert.strictEqual(r.compatible, true);
  assert.strictEqual(r.level, 'ok');
  assert.strictEqual(r.backupVersion, '0.8.32');
});

test('checkCompatibility: älteres Backup -> kompatibel (Migration) (v0.8.32)', () => {
  const r = backup.checkCompatibility({ version: '0.8.25' }, '0.8.32');
  assert.strictEqual(r.compatible, true);
  assert.strictEqual(r.level, 'older');
  assert.match(r.reason, /migriert/i);
});

test('checkCompatibility: Backup aus NEUER Version -> blockiert (v0.8.32)', () => {
  const r = backup.checkCompatibility({ version: '9.9.9' }, '0.8.32');
  assert.strictEqual(r.compatible, false);
  assert.strictEqual(r.level, 'newer');
  assert.match(r.reason, /NEUEN Version/i);
  assert.match(r.reason, /aktualisieren/i);
});

test('checkCompatibility: keine Versionsinfo -> unknown, aber kompatibel (v0.8.32)', () => {
  // info = null (sehr altes Backup ohne backup-info.json).
  const r = backup.checkCompatibility(null, '0.8.32');
  assert.strictEqual(r.compatible, true);
  assert.strictEqual(r.level, 'unknown');
  assert.strictEqual(r.backupVersion, null);
});
