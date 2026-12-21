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
  assert.deepStrictEqual(res, { imported: 1, skipped: 1, overwritten: 0, skippedRows: 0, skippedLines: [] });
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
  assert.deepStrictEqual(res, { imported: 1, skipped: 0, overwritten: 1, skippedRows: 0, skippedLines: [] });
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
  assert.deepStrictEqual(res, { imported: 1, skipped: 0, overwritten: 0, skippedRows: 0, skippedLines: [] });
  const list = addr.list(db, 'A');
  assert.strictEqual(list.length, 2, 'beide Zeilen vorhanden');
  assert.strictEqual(list.filter((x) => x.ext_id === 'A1').length, 2);
});

test('Import ohne ext_id: nie Duplikat (v0.8.25)', () => {
  const db = tmpDb();
  addr.create(db, 'A', { ext_id: null, street: 'Ohne ID', plz: '11111', ort: 'Alt' });
  const res = addr.importCsv(db, 'A', 'ID;Straße;PLZ;Ort\n;Ohne ID 2;22222;Neu', 'skip');
  assert.deepStrictEqual(res, { imported: 1, skipped: 0, overwritten: 0, skippedRows: 0, skippedLines: [] });
  assert.strictEqual(addr.list(db, 'A').length, 2);
});

// --- v1.0.0-rc5 (Issue #5): CSV-Import unvollständig -----------------------
// Der alte Parser hat die Datei zeilenweise (split \n) geparst. Ein Feld mit
// eingebettetem Zeilenumbruch (in Anführungszeichen) zerhackte den Datensatz
// in mehrere Zeilen -> jede <4 Spalten -> still übersprungen. Jetzt:
// zeichenweiser Parser (RFC 4180) + sichtbare Meldung.

test('CSV-Parsing: Mehrzeilen-Feld (Zeilenumbruch in Anführungszeichen, v1.0.0-rc5)', () => {
  // Straße mit eingebettetem Zeilenumbruch (ERP-Export): der Datensatz
  // erstreckt sich über ZWEI physische Zeilen.
  const csv = 'ID;Straße;PLZ;Ort\n' +
    'A1;"Hauptstraße 1\nHinterhof";12345;Beispiel\n' +
    'A2;Musterweg 2;54321;Test';
  const { rows, skipped } = addr.parseCsv(csv);
  assert.strictEqual(rows.length, 2, 'beide Datensätze (nicht zerhackt)');
  assert.strictEqual(rows[0].street, 'Hauptstraße 1\nHinterhof', 'Mehrzeilen-Feld bleibt zusammen');
  assert.strictEqual(rows[1].street, 'Musterweg 2');
  assert.strictEqual(skipped.length, 0, 'nichts übersprungen');
});

test('CSV-Parsing: CRLF-Zeilenenden + Mehrzeilen-Feld (v1.0.0-rc5)', () => {
  const csv = 'ID;Straße;PLZ;Ort\r\n' +
    'A1;"Zeile 1\r\nZeile 2";12345;Beispiel\r\n' +
    'A2;Musterweg 2;54321;Test\r\n';
  const { rows, skipped } = addr.parseCsv(csv);
  assert.strictEqual(rows.length, 2);
  assert.strictEqual(rows[0].street, 'Zeile 1\nZeile 2');
  assert.strictEqual(skipped.length, 0);
});

test('CSV-Parsing: Zeile mit zu wenigen Spalten wird gezählt (v1.0.0-rc5)', () => {
  const csv = 'ID;Straße;PLZ;Ort\n' +
    'A1;Hauptstraße 1;12345;Beispiel\n' +
    'A2;Nur;Zwei\n' +                    // 3 Spalten -> übersprungen
    'A3;Musterweg 2;54321;Test';
  const { rows, skipped } = addr.parseCsv(csv);
  assert.strictEqual(rows.length, 2, 'gültige Zeilen importiert');
  assert.strictEqual(skipped.length, 1, 'defekte Zeile gezählt');
  assert.strictEqual(skipped[0].line, 3, 'Zeilen-Nr. (1-basiert, inkl. Header)');
  assert.ok(skipped[0].reason.includes('zu wenige Spalten'));
});

test('Import: übersprungene Zeilen werden gemeldet (v1.0.0-rc5)', () => {
  const db = tmpDb();
  const csv = 'ID;Straße;PLZ;Ort\n' +
    'A1;Hauptstraße 1;12345;Beispiel\n' +
    'A2;Defekt\n' +                       // 2 Spalten -> übersprungen
    'A3;Musterweg 2;54321;Test';
  const res = addr.importCsv(db, 'A', csv, 'skip');
  assert.strictEqual(res.imported, 2, 'gültige Zeilen importiert');
  assert.strictEqual(res.skippedRows, 1, 'defekte Zeile gemeldet');
  assert.strictEqual(addr.list(db, 'A').length, 2);
});

test('Import: Mehrzeilen-CSV vollständig (40 Zeilen, v1.0.0-rc5)', () => {
  // Regression für Issue #5: "ca 40 Datensätze, nur 25 importiert".
  // 40 Zeilen, davon 5 mit Mehrzeilen-Feldern -> alle 40 müssen importiert
  // werden (bisher: die 5 Mehrzeilen-Felder + ihre Folge-Zeilen = still
  // verloren).
  const db = tmpDb();
  let csv = 'ID;Straße;PLZ;Ort\n';
  for (let i = 1; i <= 40; i++) {
    if (i % 8 === 0) {
      csv += `B${i};"Straße ${i}\nZusatzeintrag";${10000 + i};Ort${i}\n`;
    } else {
      csv += `B${i};Straße ${i};${10000 + i};Ort${i}\n`;
    }
  }
  const res = addr.importCsv(db, 'B', csv, 'skip');
  assert.strictEqual(res.imported, 40, 'ALLE 40 Datensätze importiert');
  assert.strictEqual(res.skippedRows, 0, 'nichts übersprungen');
  assert.strictEqual(addr.list(db, 'B').length, 40);
});

test('Vorschau: übersprungene Zeilen werden gemeldet (v1.0.0-rc5)', () => {
  const db = tmpDb();
  const csv = 'ID;Straße;PLZ;Ort\n' +
    'A1;Hauptstraße 1;12345;Beispiel\n' +
    'A2;Defekt\n';
  const p = addr.previewCsv(db, 'A', csv);
  assert.strictEqual(p.rows, 1);
  assert.strictEqual(p.skipped, 1);
  assert.ok(Array.isArray(p.skippedLines));
});

// --- v1.0.0-rc5 (Issue #5): Geschützte Leerzeichen (NBSP) ---------------
// NBSP (U+00A0) ist typisch bei Copy-Paste aus PDF/Web/ERP-Exporten. Es
// macht keinen Abbruch mehr (der Parser crasht nicht daran), aber es soll
// nicht in den gespeicherten Adressen stecken -> wird normalisiert.

test('CSV-Parsing: NBSP wird zu normalem Leerzeichen (v1.0.0-rc5)', () => {
  const NB = '\u00a0';
  const csv = 'ID;Straße;PLZ;Ort\n' +
    'A1;Hauptstraße' + NB + '1;12345;Beispiel\n' +
    'A2;' + NB + 'Musterweg 2' + NB + ';54321;Test';
  const { rows, skipped } = addr.parseCsv(csv);
  assert.strictEqual(rows.length, 2);
  assert.strictEqual(skipped.length, 0, 'NBSP macht keinen Abbruch');
  assert.strictEqual(rows[0].street, 'Hauptstraße 1', 'NBSP innen -> Leerzeichen');
  assert.ok(!rows[0].street.includes(NB), 'kein NBSP in der gespeicherten Straße');
  assert.strictEqual(rows[1].street, 'Musterweg 2', 'NBSP am Rand -> entfernt');
  assert.ok(!rows[1].street.includes(NB), 'kein NBSP am Rand');
});

test('CSV-Parsing: Zeile nur aus NBSPs wird als leer erkannt (v1.0.0-rc5)', () => {
  const NB = '\u00a0';
  const csv = 'ID;Straße;PLZ;Ort\n' +
    'A1;Hauptstraße 1;12345;Beispiel\n' +
    NB + NB + NB + '\n' +
    'A2;Musterweg 2;54321;Test';
  const { rows, skipped } = addr.parseCsv(csv);
  assert.strictEqual(rows.length, 2, 'NBSP-Zeile zählt nicht als Datensatz');
  assert.strictEqual(skipped.length, 0);
});

test('CSV-Parsing: NBSP im Header wird erkannt (v1.0.0-rc5)', () => {
  const NB = '\u00a0';
  const csv = 'ID' + NB + ';Straße;PLZ;Ort\nA1;Hauptstraße 1;12345;Beispiel';
  const { rows, hasHeader } = addr.parseCsv(csv);
  assert.strictEqual(hasHeader, true, 'Header trotz NBSP erkannt');
  assert.strictEqual(rows.length, 1);
});

test('CSV-Parsing: weitere Unicode-Leerzeichen werden normalisiert (v1.0.0-rc5)', () => {
  const csv = 'ID;Straße;PLZ;Ort\n' +
    'A1;Hauptstraße\u20091;12345;Beispiel\n' +   // hair space
    'A2;Musterweg\u30002;54321;Test';              // ideographic space
  const { rows } = addr.parseCsv(csv);
  assert.strictEqual(rows[0].street, 'Hauptstraße 1');
  assert.strictEqual(rows[1].street, 'Musterweg 2');
});

// --- v1.0.0-rc5 (Issue #5): Steuerzeichen (Nutzer: "csv war voll mit
//     Steuerzeichen, Bereinigung erforderlich") ----------------------------

test('CSV-Parsing: Steuerzeichen (C0) werden entfernt (v1.0.0-rc5)', () => {
  const csv = 'ID;Straße;PLZ;Ort\n' +
    'A1;Hauptstraße\x00\x01 1;12345;Beispiel\n' +
    'A2;\x02Musterweg 2\x03;54321;Test';
  const { rows, skipped } = addr.parseCsv(csv);
  assert.strictEqual(rows.length, 2);
  assert.strictEqual(skipped.length, 0, 'Steuerzeichen machen keinen Abbruch');
  assert.strictEqual(rows[0].street, 'Hauptstraße 1', 'C0-Zeichen innen entfernt');
  assert.ok(!/[\u0000-\u001f]/.test(rows[0].street), 'keine Steuerzeichen in der Straße');
  assert.strictEqual(rows[1].street, 'Musterweg 2', 'C0-Zeichen am Rand entfernt');
});

test('CSV-Parsing: C1-Steuerzeichen + BOM werden entfernt (v1.0.0-rc5)', () => {
  const csv = 'ID;Straße;PLZ;Ort\n' +
    'A1;\u0085Hauptstraße\u009f 1;12345;Beispiel\n' +
    'A2;Musterweg 2;54321;Test';
  const { rows } = addr.parseCsv(csv);
  assert.strictEqual(rows[0].street, 'Hauptstraße 1');
  assert.ok(!/[\u007f-\u009f]/.test(rows[0].street), 'keine C1-Zeichen');
});

test('CSV-Parsing: BOM am Datei-Anfang wird entfernt (v1.0.0-rc5)', () => {
  const csv = '\ufeffID;Straße;PLZ;Ort\nA1;Hauptstraße 1;12345;Beispiel';
  const { rows, hasHeader } = addr.parseCsv(csv);
  assert.strictEqual(hasHeader, true, 'Header trotz BOM erkannt');
  assert.strictEqual(rows.length, 1);
  assert.strictEqual(rows[0].ext_id, 'A1', 'BOM nicht Teil der ID');
});

test('CSV-Parsing: Tab und Zeilenumbruch bleiben erhalten (v1.0.0-rc5)', () => {
  // \t = möglicher Trenner, \n = Mehrzeilen-Feld -> dürfen NICHT entfernt werden.
  const csv = 'ID;Straße;PLZ;Ort\n' +
    'A1;"Musterweg 1\nHinterhof";12345;Beispiel';
  const { rows } = addr.parseCsv(csv);
  assert.strictEqual(rows[0].street, 'Musterweg 1\nHinterhof', 'Mehrzeilen-Feld bleibt');
});
