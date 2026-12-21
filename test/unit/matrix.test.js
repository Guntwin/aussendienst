'use strict';
const test = require('node:test');
const assert = require('node:assert');
const os = require('os');
const fs = require('fs');
const path = require('path');
const { open } = require('../../src/core/db');
const matrix = require('../../src/core/matrix');

function tmpDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mtx-'));
  return open(dir);
}

const A = [
  { id: 1, ext_id: 'A1', street: 'Hauptstraße 1', ort: 'Beispiel', lat: 50.0, lon: 8.0 },
  { id: 2, ext_id: 'A2', street: 'Musterweg 2', ort: 'Test', lat: 52.0, lon: 10.0 },
];
const B = [
  { id: 10, ext_id: 'B1', street: 'Kundenweg 1', ort: 'Kundendorf', lat: 50.1, lon: 8.1 },
  { id: 11, ext_id: 'B2', street: 'Kundenweg 2', ort: 'Kundendorf', lat: 52.1, lon: 10.1 },
];

test('storeMatrix + loadMatrix (SQLite-Cache)', () => {
  const db = tmpDb();
  const res = {
    distances: [[1000, 2000], [3000, 4000]],
    times: [[600, 1200], [1800, 2400]],
  };
  matrix.storeMatrix(db, A, B, res);
  const loaded = matrix.loadMatrix(db, A, B);
  assert.ok(loaded);
  assert.deepStrictEqual(loaded.distances, [[1000, 2000], [3000, 4000]]);
  assert.deepStrictEqual(loaded.times, [[600, 1200], [1800, 2400]]);
});

test('loadMatrix liefert null, wenn unvollständig', () => {
  const db = tmpDb();
  // Nur einen Eintrag cachen.
  matrix.storeMatrix(db, [A[0]], [B[0]], { distances: [[1000]], times: [[600]] });
  const loaded = matrix.loadMatrix(db, A, B);
  assert.strictEqual(loaded, null);
});

// v0.8.23: loadMatrixPartial liefert die gecachten Zellen + die Liste der
// fehlenden Paare (statt null bei unvollständig). Damit kann computeMatrix
// nur die fehlenden Paare neu berechnen.
test('loadMatrixPartial: gecachte Zellen + fehlende Paare (v0.8.23)', () => {
  const db = tmpDb();
  // 3×3-Matrix, aber nur 4 Paare cachen.
  const B3 = [...B, { id: 12, ext_id: 'B3', street: 'Kundenweg 3', ort: 'Kundendorf', lat: 53.0, lon: 11.0 }];
  matrix.storeMatrix(db, [A[0], A[1]], [B[0], B[1]], {
    distances: [[1000, 2000], [3000, 4000]],
    times: [[600, 700], [800, 900]],
  });
  const p = matrix.loadMatrixPartial(db, [A[0], A[1]], B3);
  assert.strictEqual(p.complete, false, 'unvollständig (Spalte B3 fehlt)');
  assert.deepStrictEqual(p.distances[0], [1000, 2000, null], 'Zeile A1: 2 gecacht, 1 null');
  assert.deepStrictEqual(p.distances[1], [3000, 4000, null], 'Zeile A2: 2 gecacht, 1 null');
  assert.deepStrictEqual(p.missing, [{ i: 0, j: 2 }, { i: 1, j: 2 }], 'fehlende Paare = Spalte B3');
  // Vollständig -> complete=true, keine fehlenden.
  const p2 = matrix.loadMatrixPartial(db, [A[0], A[1]], [B[0], B[1]]);
  assert.strictEqual(p2.complete, true);
  assert.strictEqual(p2.missing.length, 0);
});

test('CSV-Export: Distanzen in km, Fahrzeiten in Minuten', () => {
  const out = path.join(os.tmpdir(), `mtx-${Date.now()}.csv`);
  const res = {
    distances: [[1000, 2500], [3000, 4000]],
    times: [[600, 1200], [1800, 2400]],
  };
  matrix.exportMatrixCsv(A, B, res, out);
  const text = fs.readFileSync(out, 'utf8');
  fs.rmSync(out);
  const lines = text.split('\n');
  // Header
  assert.ok(lines[0].startsWith('A-ID;A-Straße;A-Ort;B:B1;B:B2'));
  // A1-Zeile: 1.00 km, 2.50 km
  assert.ok(lines[1].includes('1.00') && lines[1].includes('2.50'));
  // Fahrzeit-Block
  assert.ok(text.includes('# Fahrzeiten (Minuten)'));
  assert.ok(text.includes('10;20')); // A1: 600s=10min, 1200s=20min
});

test('CSV-Export: n/a für nicht erreichebare Ziele', () => {
  const out = path.join(os.tmpdir(), `mtx-${Date.now()}.csv`);
  const res = {
    distances: [[1000, null]],
    times: [[600, null]],
  };
  matrix.exportMatrixCsv([A[0]], B, res, out);
  const text = fs.readFileSync(out, 'utf8');
  fs.rmSync(out);
  assert.ok(text.includes('n/a'));
});
