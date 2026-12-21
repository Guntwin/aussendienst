'use strict';
// SQLite-Schicht: Öffnen der DB + Schema-Migration.
// Reines Node.js (better-sqlite3), kein Electron → headless testbar.
const path = require('path');
const fs = require('fs');
const Database = require('better-sqlite3');

// v0.8.23: Geocoding-Index-Schema (eigenes Fragment, damit resetGeoTables()
// dieselben DDLs nutzt wie SCHEMA -> keine Schema-Drift beim Rebuild).
const GEO_SCHEMA = `
-- Geocoding-Index: Straßen (aus OSM). name/plz/ort sind normalisiert (für Suche),
-- display_name ist der Originalname (für Anzeige).
CREATE TABLE IF NOT EXISTS geo_streets (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  display_name TEXT NOT NULL,
  plz TEXT,
  display_plz TEXT,
  ort TEXT,
  display_ort TEXT,
  ort2 TEXT,
  display_ort2 TEXT,
  min_lat REAL, max_lat REAL, min_lon REAL, max_lon REAL,
  centroid_lat REAL, centroid_lon REAL,
  way_ids TEXT
);
CREATE INDEX IF NOT EXISTS idx_geo_street ON geo_streets(name, plz, ort);

-- Geocoding-Index: Hausnummern (aus OSM, exakt oder interpoliert).
-- number ist normalisiert (v0.8.23) -> Exakt-Suche ohne normalize() pro Zeile.
CREATE TABLE IF NOT EXISTS geo_house_numbers (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  street_id INTEGER NOT NULL REFERENCES geo_streets(id) ON DELETE CASCADE,
  number TEXT NOT NULL,
  lat REAL, lon REAL,
  osm_node_id INTEGER,
  interpolated INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_geo_hn ON geo_house_numbers(street_id, number);
`;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS addresses (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  set_name TEXT NOT NULL CHECK(set_name IN ('A','B')),
  ext_id TEXT,
  street TEXT NOT NULL,
  plz TEXT,
  ort TEXT,
  lat REAL,
  lon REAL,
  geocode_status TEXT NOT NULL DEFAULT 'pending',
  osm_way_id INTEGER,
  osm_node_id INTEGER,
  note TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_addr_set ON addresses(set_name);
CREATE INDEX IF NOT EXISTS idx_addr_street ON addresses(street, plz, ort);

${GEO_SCHEMA}
-- Kartenkacheln-Cache
CREATE TABLE IF NOT EXISTS tile_index (
  z INTEGER, x INTEGER, y INTEGER,
  file TEXT,
  bytes INTEGER,
  updated_at TEXT,
  PRIMARY KEY(z, x, y)
);

-- Distanzmatrix-Cache
CREATE TABLE IF NOT EXISTS matrix_cache (
  a_id INTEGER NOT NULL,
  b_id INTEGER NOT NULL,
  distance_m INTEGER,
  time_s INTEGER,
  computed_at TEXT,
  PRIMARY KEY(a_id, b_id)
);

-- Einstellungen
CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT
);
`;

// Migrationen für bestehende DBs (CREATE TABLE IF NOT EXISTS ändert keine
// vorhandene Tabelle). Jede Migration ist idempotent (prüft die Spalte).
const MIGRATIONS = [
  // v0.7.0: addr:suburb/district als zweite Orts-Option (z. B. Bad Kösen ist
  // in OSM city="Naumburg (Saale)" + suburb="Bad Kösen").
  (db) => {
    const cols = db.prepare('PRAGMA table_info(geo_streets)').all().map((c) => c.name);
    if (!cols.includes('ort2')) db.exec('ALTER TABLE geo_streets ADD COLUMN ort2 TEXT');
    if (!cols.includes('display_ort2')) db.exec('ALTER TABLE geo_streets ADD COLUMN display_ort2 TEXT');
  },
  // v0.8.3: Straßen-Centroid (Mittelpunkt der Straßenlinie). Damit kann der
  // Geocoder auch Straßen OHNE Hausnummern-Daten lokalisieren (z. B. kleine
  // Straßen, bei denen in OSM keine Gebäude mit addr:housenumber stehen).
  // Ohne Centroid lief die Suche auf "no_house_number" -> "nicht gefunden",
  // obwohl die Straße im Index war.
  (db) => {
    const cols = db.prepare('PRAGMA table_info(geo_streets)').all().map((c) => c.name);
    if (!cols.includes('centroid_lat')) db.exec('ALTER TABLE geo_streets ADD COLUMN centroid_lat REAL');
    if (!cols.includes('centroid_lon')) db.exec('ALTER TABLE geo_streets ADD COLUMN centroid_lon REAL');
  },
  // v0.8.12: matrix_cache.time_s von ms auf s migrieren. Vor v0.8.12 lieferte
  // GraphHoppers `time` Millisekunden, die der Code (fälschlich) als Sekunden
  // behandelte und so in den Cache schrieb. Bestehende Zeilen enthalten daher
  // ms-Werte (z. B. 2246580 statt 2247). Heuristik: kein PKW-Weg dauert länger
  // als einen Tag (86400 s) -> alles darüber ist ein ms-Restwert. Nach dem
  // ersten Lauf sind alle Werte <= 86400, der WHERE-Treffer ist leer => die
  // Migration ist von Natur aus idempotent (läuft bei jedem Start, no-op).
  (db) => {
    db.exec(
      'UPDATE matrix_cache SET time_s = CAST(time_s / 1000 AS INTEGER) ' +
      'WHERE time_s IS NOT NULL AND time_s > 86400'
    );
  },
  // v0.8.18: tile_index.bytes — Kachel-Größe in Bytes. tileStats() machte
  // bisher bei JEDEM dataStatus()-Aufruf einen synchronen FS-Walk über den
  // gesamten Kachel-Cache (readdirSync + statSync pro Datei). Der Cache
  // wächst mit jeder Kartenbewegung, und dataStatus() wird pro Aktion
  // mehrfach aufgerufen -> der Main-Event-Loop (bedient alle IPC->UI) wurde
  // in immer längeren Bursts blockiert -> UI ruckelt, CPU/RAM unauffällig.
  // Jetzt: Größe in der DB, tileStats() = eine SUM(bytes)-Abfrage.
  // Backfill: bestehende Zeilen (bytes NULL) einmalig von der Platte lesen.
  (db, dataDir) => {
    const cols = db.prepare('PRAGMA table_info(tile_index)').all().map((c) => c.name);
    if (!cols.includes('bytes')) db.exec('ALTER TABLE tile_index ADD COLUMN bytes INTEGER');
    const rows = db.prepare('SELECT file FROM tile_index WHERE bytes IS NULL').all();
    if (rows.length > 0) {
      const upd = db.prepare('UPDATE tile_index SET bytes = ? WHERE file = ?');
      for (const r of rows) {
        let size = null;
        try { size = fs.statSync(path.join(dataDir, r.file)).size; } catch { size = null; }
        upd.run(size, r.file);
      }
    }
  },
];

function open(dataDir) {
  fs.mkdirSync(dataDir, { recursive: true });
  const file = path.join(dataDir, 'app.db');
  const db = new Database(file);
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  // v0.8.23: PERFORMANCE-PRAGMAs. synchronous=NORMAL ist mit WAL sicher
  // (kein Datenverlust bei App-Absturz, nur bei Stromausfall) und macht
  // Writes deutlich schneller (kein fsync pro Commit). cache_size/temp_store
  // beschleunigen Bulk-Operationen (Geocoding-Index-Bau, Matrix-Cache).
  db.pragma('synchronous = NORMAL');
  db.pragma('cache_size = -64000');   // 64 MB Page-Cache
  db.pragma('temp_store = MEMORY');
  db.exec(SCHEMA);
  for (const migrate of MIGRATIONS) migrate(db, dataDir);
  return db;
}

// v0.8.23: Geocoding-Index-Tabellen NEU anlegen (DROP + CREATE) statt
// DELETE FROM. Bei großen Indizes (mehrere Bundesländer, Hunderttausende
// Hausnummern) ist DELETE langsam (jede Zeile wird gelöscht + WAL-Overhead)
// und hinterlässt fragmentierte Seiten. DROP + CREATE ist O(1) und liefert
// eine kompakte, unfragmentierte Tabelle. Die DDL kommt aus GEO_SCHEMA (die
// gleiche, die SCHEMA nutzt) -> keine Schema-Drift.
function resetGeoTables(db) {
  db.exec('DROP TABLE IF EXISTS geo_house_numbers');
  db.exec('DROP TABLE IF EXISTS geo_streets');
  db.exec(GEO_SCHEMA);
}

function getSetting(db, key, def = null) {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key);
  return row ? row.value : def;
}

function setSetting(db, key, value) {
  db.prepare(
    'INSERT INTO settings (key, value) VALUES (?, ?) ' +
    'ON CONFLICT(key) DO UPDATE SET value = excluded.value'
  ).run(key, String(value));
}

module.exports = { open, getSetting, setSetting, resetGeoTables };
