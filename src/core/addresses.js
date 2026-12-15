'use strict';
// Adressverwaltung: Sets A und B, CSV-Import, CRUD.
// Schema: ID (Freitext); Straße mit Hausnummer; PLZ; Ort
const dbmod = require('./db');

function parseCsvLine(line, delim) {
  // Einfacher CSV-Parser mit Anführungszeichen-Unterstützung.
  const out = [];
  let cur = '', inQ = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (inQ) {
      if (c === '"') {
        if (line[i + 1] === '"') { cur += '"'; i++; }
        else inQ = false;
      } else cur += c;
    } else if (c === '"') inQ = true;
    else if (c === delim) { out.push(cur); cur = ''; }
    else cur += c;
  }
  out.push(cur);
  return out.map(s => s.trim());
}

function detectDelimiter(line) {
  const counts = { ';': 0, ',': 0, '\t': 0 };
  for (const c of line) if (c in counts) counts[c]++;
  const best = Object.entries(counts).sort((a, b) => b[1] - a[1])[0];
  return best && best[1] > 0 ? best[0] : ';';
}

function parseCsv(text) {
  const lines = text.split(/\r?\n/).filter(l => l.trim().length > 0);
  if (lines.length === 0) return { rows: [], delimiter: ';' };
  const delimiter = detectDelimiter(lines[0]);
  const header = parseCsvLine(lines[0], delimiter).map(h => h.toLowerCase());
  const hasHeader = header.some(h =>
    ['id', 'straße', 'strasse', 'plz', 'ort', 'straße mit hausnummer'].includes(h));
  const rows = [];
  const start = hasHeader ? 1 : 0;
  for (let i = start; i < lines.length; i++) {
    const cols = parseCsvLine(lines[i], delimiter);
    if (cols.length < 4) continue;
    rows.push({
      ext_id: cols[0],
      street: cols[1],
      plz: cols[2],
      ort: cols[3],
    });
  }
  return { rows, delimiter, hasHeader };
}

// v0.8.25: CSV-Vorschau (Punkt 6). Zählt die importierbaren Zeilen und die
// Duplikate GEGENÜBER den vorhandenen Adressen des Sets (gleiche ext_id,
// nicht leer). Die UI zeigt daraus: „23 Zeilen · 2 Duplikate · 1 ohne PLZ"
// + Strategie-Auswahl, BEVOR irgendetwas in die DB kommt.
function previewCsv(db, setName, text) {
  const { rows } = parseCsv(text);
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
  return { rows: rows.length, duplicates, withoutPlz };
}

// v0.8.25: Duplikat-Strategie (Punkt 6). strategy:
//   'skip'       – Duplikate (gleiche ext_id im Set) werden übersprungen.
//   'overwrite'  – Duplikate werden aktualisiert (Straße/PLZ/Ort, Status
//                  zurück auf 'pending' – die neue CSV ist die Wahrheit).
//   'new'        – Duplikate werden zusätzlich angelegt (neue ID).
// -> { imported, skipped, overwritten }
function importCsv(db, setName, text, strategy = 'skip') {
  const { rows } = parseCsv(text);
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
  return { imported, skipped, overwritten };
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
