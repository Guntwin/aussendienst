'use strict';
const test = require('node:test');
const assert = require('node:assert');
const os = require('os');
const fs = require('fs');
const path = require('path');
const { open } = require('../../src/core/db');
const addr = require('../../src/core/addresses');

function tmpDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'addr-'));
  return open(dir);
}

test('CSV-Parsing: Semikolon, mit Header', () => {
  const csv = 'ID;Straße;PLZ;Ort\nA1;Hauptstraße 1;12345;Beispiel\nA2;Musterweg 2;54321;Test';
  const { rows } = addr.parseCsv(csv);
  assert.strictEqual(rows.length, 2);
  assert.deepStrictEqual(rows[0], { ext_id: 'A1', street: 'Hauptstraße 1', plz: '12345', ort: 'Beispiel' });
});

test('CSV-Parsing: Komma in Anführungszeichen (Straße)', () => {
  const csv = 'ID;Straße;PLZ;Ort\nB1;"Musterweg 2, Hinterhof";54321;Test';
  const { rows } = addr.parseCsv(csv);
  assert.strictEqual(rows.length, 1);
  assert.strictEqual(rows[0].street, 'Musterweg 2, Hinterhof');
});

test('CSV-Parsing: ohne Header', () => {
  const csv = 'C1;Bahnhofstraße 3;99999;Ortstadt';
  const { rows } = addr.parseCsv(csv);
  assert.strictEqual(rows.length, 1);
  assert.strictEqual(rows[0].ext_id, 'C1');
});

test('Import + List + Update + Remove', () => {
  const db = tmpDb();
  const res = addr.importCsv(db, 'A', 'ID;Straße;PLZ;Ort\nA1;Hauptstraße 1;12345;Beispiel');
  assert.strictEqual(res.imported, 1);
  assert.strictEqual(res.skipped, 0);
  assert.strictEqual(res.overwritten, 0);
  let list = addr.list(db, 'A');
  assert.strictEqual(list.length, 1);
  assert.strictEqual(list[0].geocode_status, 'pending');

  const updated = addr.update(db, list[0].id, { street: 'Hauptstraße 2' });
  assert.strictEqual(updated.street, 'Hauptstraße 2');

  addr.remove(db, list[0].id);
  assert.strictEqual(addr.list(db, 'A').length, 0);
});

test('Sets A und B sind getrennt', () => {
  const db = tmpDb();
  addr.importCsv(db, 'A', 'ID;Straße;PLZ;Ort\nA1;Straße A;1;OrtA');
  addr.importCsv(db, 'B', 'ID;Straße;PLZ;Ort\nB1;Straße B;2;OrtB');
  assert.strictEqual(addr.list(db, 'A').length, 1);
  assert.strictEqual(addr.list(db, 'B').length, 1);
  assert.strictEqual(addr.list(db, 'A')[0].street, 'Straße A');
});

// v0.8.31: Komplettes Set leeren („Alles löschen").
test('removeSet: leert nur das angegebene Set (v0.8.31)', () => {
  const db = tmpDb();
  addr.importCsv(db, 'A', 'ID;Straße;PLZ;Ort\nA1;Straße A1;1;OrtA\nA2;Straße A2;1;OrtA');
  addr.importCsv(db, 'B', 'ID;Straße;PLZ;Ort\nB1;Straße B1;2;OrtB');
  assert.strictEqual(addr.list(db, 'A').length, 2);
  assert.strictEqual(addr.list(db, 'B').length, 1);

  const deletedA = addr.removeSet(db, 'A');
  assert.strictEqual(deletedA, 2, 'liefert Anzahl gelöschter Adressen');
  assert.strictEqual(addr.list(db, 'A').length, 0, 'Set A ist leer');
  assert.strictEqual(addr.list(db, 'B').length, 1, 'Set B bleibt unverändert');

  const deletedB = addr.removeSet(db, 'B');
  assert.strictEqual(deletedB, 1);
  assert.strictEqual(addr.list(db, 'B').length, 0, 'Set B ist leer');
});

test('removeSet: leeres Set liefert 0 (v0.8.31)', () => {
  const db = tmpDb();
  assert.strictEqual(addr.removeSet(db, 'A'), 0);
  assert.strictEqual(addr.list(db, 'A').length, 0);
});

test('removeSet: unbekanntes Set wirft (v0.8.31)', () => {
  const db = tmpDb();
  addr.importCsv(db, 'A', 'ID;Straße;PLZ;Ort\nA1;Straße A1;1;OrtA');
  assert.throws(() => addr.removeSet(db, 'C'), /unbekanntes Set/);
  // Nichts wurde gelöscht.
  assert.strictEqual(addr.list(db, 'A').length, 1);
});

test('manuelles Anlegen', () => {
  const db = tmpDb();
  const a = addr.create(db, 'B', { ext_id: 'B9', street: 'Neue Straße 9', plz: '11111', ort: 'Neustadt' });
  assert.strictEqual(a.street, 'Neue Straße 9');
  assert.strictEqual(a.set_name, 'B');
});

// --- v0.8.25: CSV-Vorschau + Duplikat-Strategie (Punkt 6) -------------------

test('Vorschau: Zeilen, Duplikate, ohne PLZ (v0.8.25)', () => {
  const db = tmpDb();
  // Bestehende Adresse A1 (geocodet) + eine ohne ext_id (zählt nicht als Dup).
  addr.create(db, 'A', { ext_id: 'A1', street: 'Alt 1', plz: '11111', ort: 'Alt' });
  addr.create(db, 'A', { ext_id: null, street: 'Ohne ID 1', plz: '22222', ort: 'Ohne' });
  const csv = 'ID;Straße;PLZ;Ort\n' +
    'A1;Neu 1;33333;Neu\n' +        // Duplikat (A1 existiert)
    'A2;Neu 2;44444;Neu\n' +        // neu
    'A3;Neu 3;;Neu\n';              // neu, ohne PLZ
  const p = addr.previewCsv(db, 'A', csv);
  assert.strictEqual(p.rows, 3);
  assert.strictEqual(p.duplicates, 1);
  assert.strictEqual(p.withoutPlz, 1);
});

test('Import-Strategie skip: Duplikat bleibt unverändert (v0.8.25)', () => {
  const db = tmpDb();
  const a1 = addr.create(db, 'A', { ext_id: 'A1', street: 'Alt 1', plz: '11111', ort: 'Alt' });
  // Geocodet markieren (überschreiben-Verhalten prüfen: skip darf es NICHT anfassen).
  db.prepare("UPDATE addresses SET geocode_status = 'confirmed', lat = 51, lon = 10 WHERE id = ?").run(a1.id);
  const res = addr.importCsv(db, 'A', 'ID;Straße;PLZ;Ort\nA1;Neu 1;33333;Neu\nA2;Neu 2;44444;Neu', 'skip');
  assert.deepStrictEqual(res, { imported: 1, skipped: 1, overwritten: 0 });
  const list = addr.list(db, 'A');
  assert.strictEqual(list.length, 2);
  const a1now = list.find((x) => x.ext_id === 'A1');
  assert.strictEqual(a1now.street, 'Alt 1', 'Straße unverändert');
  assert.strictEqual(a1now.geocode_status, 'confirmed', 'Status unverändert');
});

test('Import-Strategie overwrite: Duplikat aktualisiert, Status zurück (v0.8.25)', () => {
  const db = tmpDb();
  const a1 = addr.create(db, 'A', { ext_id: 'A1', street: 'Alt 1', plz: '11111', ort: 'Alt' });
  db.prepare("UPDATE addresses SET geocode_status = 'confirmed', lat = 51, lon = 10 WHERE id = ?").run(a1.id);
  const res = addr.importCsv(db, 'A', 'ID;Straße;PLZ;Ort\nA1;Neu 1;33333;Neu\nA2;Neu 2;44444;Neu', 'overwrite');
  assert.deepStrictEqual(res, { imported: 1, skipped: 0, overwritten: 1 });
  const list = addr.list(db, 'A');
  assert.strictEqual(list.length, 2, 'keine neue Zeile');
  const a1now = list.find((x) => x.ext_id === 'A1');
  assert.strictEqual(a1now.street, 'Neu 1');
  assert.strictEqual(a1now.plz, '33333');
  assert.strictEqual(a1now.geocode_status, 'pending', 'Status zurück auf offen');
  assert.strictEqual(a1now.lat, null, 'veraltete Koordinaten zurückgesetzt');
});

test('Import-Strategie new: Duplikat zusätzlich anlegen (v0.8.25)', () => {
  const db = tmpDb();
  addr.create(db, 'A', { ext_id: 'A1', street: 'Alt 1', plz: '11111', ort: 'Alt' });
  const res = addr.importCsv(db, 'A', 'ID;Straße;PLZ;Ort\nA1;Neu 1;33333;Neu', 'new');
  assert.deepStrictEqual(res, { imported: 1, skipped: 0, overwritten: 0 });
  const list = addr.list(db, 'A');
  assert.strictEqual(list.length, 2, 'beide Zeilen vorhanden');
  assert.strictEqual(list.filter((x) => x.ext_id === 'A1').length, 2);
});

test('Import ohne ext_id: nie Duplikat (v0.8.25)', () => {
  const db = tmpDb();
  addr.create(db, 'A', { ext_id: null, street: 'Ohne ID', plz: '11111', ort: 'Alt' });
  const res = addr.importCsv(db, 'A', 'ID;Straße;PLZ;Ort\n;Ohne ID 2;22222;Neu', 'skip');
  assert.deepStrictEqual(res, { imported: 1, skipped: 0, overwritten: 0 });
  assert.strictEqual(addr.list(db, 'A').length, 2);
});
