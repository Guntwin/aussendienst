'use strict';
// Adressverwaltung: Sets A und B, CSV-Import, CRUD.
// Schema: ID (Freitext); Straße mit Hausnummer; PLZ; Ort
const dbmod = require('./db');

// v1.0.0-rc5 (Issue #5): Bereinigt jedes Feld VOR dem Speichern. Die CSV war
// laut Nutzer "voll mit Steuerzeichen" + mit geschützten Leerzeichen — beides
// unsichtbar und typisch bei fehlerhaften ERP-/PDF-Exporten oder Copy-Paste.
// Ohne Bereinigung landen unsichtbare Zeichen in den gespeicherten Adressen
// (z. B. "Hauptstraße\u0000\u00a01") und stören Suche/Geocoding.
//   (1) Echte STEUERZEICHEN (C0 + C1) + BOM entfernen. \t, \n, \r bleiben:
//       Tab = möglicher Trenner, \n = Mehrzeilen-Feld, \r = Zeilenende
//       (diese drei werden vom Parser selbst behandelt).
//   (2) Unicode-LEERZEICHEN (v. a. NBSP, U+00A0) -> normales Leerzeichen.
//       Deckt NBSP + die üblichen Unicode-Whitespace-Zeichen ab (U+1680,
//       U+2000–U+200A, U+202F, U+205F, U+3000).
function cleanField(s) {
  return s
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\ufeff]/g, '')
    .replace(/[\u00a0\u1680\u2000-\u200a\u202f\u205f\u3000]/g, ' ')
    .trim();
}

function detectDelimiter(line) {
  const counts = { ';': 0, ',': 0, '\t': 0 };
  for (const c of line) if (c in counts) counts[c]++;
  const best = Object.entries(counts).sort((a, b) => b[1] - a[1])[0];
  return best && best[1] > 0 ? best[0] : ';';
}

// v1.0.0-rc5 (Issue #5): ZEIChENWEISER CSV-Parser (RFC 4180) statt
// zeilenweisem Split. Der alte Parser hat die Datei mit split(/\r?\n/) in
// Zeilen zerlegt und jede Zeile einzeln geparst. Das bricht, wenn ein Feld
// in Anführungszeichen ein ZEICHENWECHSEL enthält (z. B. eine Straße mit
// eingebettetem Zeilenumbruch, typisch bei ERP-Exporten): der Datensatz
// wird in mehrere physische Zeilen zerhackt, jede liefert <4 Spalten und
// wird STILLE übersprungen -> "Import unvollständig, keine Fehlermeldung"
// (Issue #5: 40 Datensätze, nur 25 importiert).
//
// Der neue Parser liest die Datei Zeichen für Zeichen und erkennt Zeilen
// erst am Zeilenende AUSSERHALB von Anführungszeichen. Mehrzeilen-Felder
// bleiben so zusammen. Leere Zeilen werden übersprungen.
// -> { records: [ [feld, ...], ... ], delimiter }
function parseCsvRecords(text, delimiter) {
  const records = [];
  let cur = '';
  let record = [];
  let inQ = false;
  let i = 0;
  const n = text.length;
  // v1.0.0-rc5 (Issue #5): cleanField statt trim (NBSP/Unicode-Leerzeichen
  // normalisieren, s. cleanField).
  const pushField = () => { record.push(cleanField(cur)); cur = ''; };
  const pushRecord = () => { pushField(); records.push(record); record = []; };
  while (i < n) {
    const c = text[i];
    if (inQ) {
      if (c === '"') {
        if (text[i + 1] === '"') { cur += '"'; i += 2; continue; } // "" = "
        inQ = false; i++; continue;
      }
      // Zeilenwechsel IN Anführungszeichen: Teil des Felds. CRLF wird auf
      // LF normalisiert (konsistent, unabhängig von den Datei-Zeilenenden).
      if (c === '\r' && text[i + 1] === '\n') { cur += '\n'; i += 2; continue; }
      cur += c; i++; continue;
    }
    if (c === '"') { inQ = true; i++; continue; }
    if (c === delimiter) { pushField(); i++; continue; }
    if (c === '\r') { if (text[i + 1] === '\n') i++; pushRecord(); i++; continue; }
    if (c === '\n') { pushRecord(); i++; continue; }
    cur += c; i++;
  }
  // Letztes Feld/Zeile (ohne abschließenden Zeilenwechsel).
  if (cur.length > 0 || record.length > 0) pushRecord();
  // Komplett leere Zeilen (nur Whitespace) rausfiltern.
  return records.filter(r => r.some(f => f.length > 0));
}

function parseCsv(text) {
  const lines = String(text || '').split(/\r?\n/).filter(l => l.trim().length > 0);
  if (lines.length === 0) return { rows: [], delimiter: ';', hasHeader: false, skipped: [] };
  const delimiter = detectDelimiter(lines[0]);
  const records = parseCsvRecords(text, delimiter);
  const header = records[0].map(h => h.toLowerCase());
  const hasHeader = header.some(h =>
    ['id', 'straße', 'strasse', 'plz', 'ort', 'straße mit hausnummer'].includes(h));
  const rows = [];
  const skipped = []; // v1.0.0-rc5: übersprungene Zeilen (Nr. + Grund) – sichtbar statt still.
  const start = hasHeader ? 1 : 0;
  for (let i = start; i < records.length; i++) {
    const cols = records[i];
    if (cols.length < 4) {
      skipped.push({ line: i + 1, reason: 'zu wenige Spalten (' + cols.length + ' statt 4)' });
      continue;
    }
    rows.push({
      ext_id: cols[0],
      street: cols[1],
      plz: cols[2],
      ort: cols[3],
    });
  }
  return { rows, delimiter, hasHeader, skipped };
}

// v0.8.25: CSV-Vorschau (Punkt 6). Zählt die importierbaren Zeilen und die
// Duplikate GEGENÜBER den vorhandenen Adressen des Sets (gleiche ext_id,
// nicht leer). Die UI zeigt daraus: „23 Zeilen · 2 Duplikate · 1 ohne PLZ"
// + Strategie-Auswahl, BEVOR irgendetwas in die DB kommt.
function previewCsv(db, setName, text) {
  const { rows, skipped } = parseCsv(text);
  const existing = new Set(
    list(db, setName)
      .map((a) => a.ext_id)
      .filter((id) => id != null && String(id).trim() !== '')
  );
  let duplicates = 0;
  let withoutPlz = 0;
  for (const r of rows) {
    if (r.ext_id != null && existing.has(r.ext_id)) duplicates++;
    if (r.plz == null || String(r.plz).trim() === '') withoutPlz++;
  }
  // v1.0.0-rc5 (Issue #5): übersprungene Zeilen sichtbar melden (bisher:
  // stille -> "Import unvollständig, keine Fehlermeldung").
  return { rows: rows.length, duplicates, withoutPlz, skipped: skipped.length, skippedLines: skipped };
}

// v0.8.25: Duplikat-Strategie (Punkt 6). strategy:
//   'skip'       – Duplikate (gleiche ext_id im Set) werden übersprungen.
//   'overwrite'  – Duplikate werden aktualisiert (Straße/PLZ/Ort, Status
//                  zurück auf 'pending' – die neue CSV ist die Wahrheit).
//   'new'        – Duplikate werden zusätzlich angelegt (neue ID).
// -> { imported, skipped, overwritten }
function importCsv(db, setName, text, strategy = 'skip') {
  const { rows, skipped: skippedLines } = parseCsv(text);
  const existing = new Map(
    list(db, setName)
      .filter((a) => a.ext_id != null && String(a.ext_id).trim() !== '')
      .map((a) => [a.ext_id, a])
  );
  const ins = db.prepare(
    'INSERT INTO addresses (set_name, ext_id, street, plz, ort, geocode_status) ' +
    "VALUES (?, ?, ?, ?, ?, 'pending')"
  );
  const upd = db.prepare(
    "UPDATE addresses SET street = ?, plz = ?, ort = ?, lat = NULL, lon = NULL, " +
    "geocode_status = 'pending', updated_at = datetime('now') WHERE id = ?"
  );
  let imported = 0, skipped = 0, overwritten = 0;
  const tx = db.transaction(() => {
    for (const r of rows) {
      const dup = (r.ext_id != null) ? existing.get(r.ext_id) : undefined;
      if (dup) {
        if (strategy === 'skip') { skipped++; continue; }
        if (strategy === 'overwrite') {
          upd.run(r.street, r.plz, r.ort, dup.id);
          overwritten++;
          continue;
        }
        // 'new': durchläuft den normalen INSERT (zusätzliche Zeile).
      }
      ins.run(setName, r.ext_id, r.street, r.plz, r.ort);
      imported++;
    }
  });
  tx();
  // v1.0.0-rc5 (Issue #5): skippedRows = übersprungene CSV-ZEILEN (zu wenige
  // Spalten) – nicht zu verwechseln mit skipped (Duplikate, Strategie skip).
  return { imported, skipped, overwritten, skippedRows: skippedLines.length, skippedLines };
}

function list(db, setName) {
  return db.prepare('SELECT * FROM addresses WHERE set_name = ? ORDER BY id').all(setName);
}

function get(db, id) {
  return db.prepare('SELECT * FROM addresses WHERE id = ?').get(id);
}

function create(db, setName, { ext_id, street, plz, ort }) {
  const info = db.prepare(
    'INSERT INTO addresses (set_name, ext_id, street, plz, ort, geocode_status) ' +
    "VALUES (?, ?, ?, ?, ?, 'pending')"
  ).run(setName, ext_id || null, street, plz || null, ort || null);
  return get(db, info.lastInsertRowid);
}

function update(db, id, fields) {
  const allowed = ['ext_id', 'street', 'plz', 'ort', 'note'];
  const sets = [];
  const vals = [];
  for (const k of allowed) {
    if (k in fields) { sets.push(`${k} = ?`); vals.push(fields[k]); }
  }
  if (sets.length === 0) return get(db, id);
  sets.push("updated_at = datetime('now')");
  vals.push(id);
  db.prepare(`UPDATE addresses SET ${sets.join(', ')} WHERE id = ?`).run(...vals);
  return get(db, id);
}

function remove(db, id) {
  db.prepare('DELETE FROM addresses WHERE id = ?').run(id);
}

// v0.8.31: Komplettes Set leeren (Button „Alles löschen"). setName wird
// validiert (CHECK-Constraint erlaubt nur A/B) – der Wert kommt aus dem
// Renderer und darf blind in keinen SQL-String.
function removeSet(db, setName) {
  if (setName !== 'A' && setName !== 'B') {
    throw new Error('removeSet: unbekanntes Set: ' + setName);
  }
  const info = db.prepare('DELETE FROM addresses WHERE set_name = ?').run(setName);
  return info.changes;
}

module.exports = { parseCsv, previewCsv, importCsv, list, get, create, update, remove, removeSet };
