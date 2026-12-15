'use strict';
// A×B-Distanzmatrix: berechnet über GraphHopper, cached in SQLite,
// exportiert als CSV. Reines Node.js → headless testbar.
const fs = require('fs');
const gh = require('../routing/graphhopper');

// aList/bList: [{ id, lat, lon, ext_id, street, ort }]
// -> { distances: number[][], times: number[][] } (m, s), Zeile = A, Spalte = B
async function computeMatrix(port, aList, bList, profile = 'car') {
  if (aList.length === 0 || bList.length === 0) {
    return { distances: [], times: [] };
  }
  const from = aList.map((a) => ({ lat: a.lat, lon: a.lon }));
  const to = bList.map((b) => ({ lat: b.lat, lon: b.lon }));
  return gh.matrix(port, from, to, profile);
}

// Cache: speichert eine Matrix in matrix_cache.
function storeMatrix(db, aList, bList, { distances, times }) {
  const ins = db.prepare(
    'INSERT INTO matrix_cache (a_id, b_id, distance_m, time_s, computed_at) ' +
    "VALUES (?, ?, ?, ?, datetime('now')) " +
    'ON CONFLICT(a_id, b_id) DO UPDATE SET distance_m = excluded.distance_m, ' +
    'time_s = excluded.time_s, computed_at = excluded.computed_at'
  );
  const tx = db.transaction(() => {
    for (let i = 0; i < aList.length; i++) {
      for (let j = 0; j < bList.length; j++) {
        const d = distances[i] ? distances[i][j] : null;
        const t = times[i] ? times[i][j] : null;
        ins.run(aList[i].id, bList[j].id, d == null ? null : Math.round(d), t == null ? null : Math.round(t));
      }
    }
  });
  tx();
}

// Lädt eine Matrix aus dem Cache (falls vollständig vorhanden).
function loadMatrix(db, aList, bList) {
  const partial = loadMatrixPartial(db, aList, bList);
  return partial.complete ? { distances: partial.distances, times: partial.times } : null;
}

// v0.8.23: PARTIELLE Cache-Ladung. Lädt ALLE vorhandenen (a,b)-Paare aus dem
// Cache und liefert zusätzlich die Liste der FEHLENDEN Paare. Damit kann
// computeMatrix() nur die fehlenden Paare neu berechnen, statt die gesamte
// Matrix – relevant, wenn sich nur WENIGE Adressen geändert haben (z. B. eine
// Adresse in Set B hinzugekommen ist: nur deren Spalte ist neu, der Rest ist
// gecacht). Bisher: loadMatrix() verlangte die EXAKTE volle A×B-Liste; eine
// einzige neue Adresse -> kompletter Re-Compute (M×N Requests).
// -> { distances, times, missing: [{ i, j }], complete }
//    distances/times: Zeilen/Spalten wie aList/bList, fehlende Zellen = null.
function loadMatrixPartial(db, aList, bList) {
  const sel = db.prepare(
    'SELECT a_id, b_id, distance_m, time_s FROM matrix_cache WHERE a_id = ? AND b_id = ?'
  );
  const distances = [], times = [];
  const missing = [];
  for (let i = 0; i < aList.length; i++) {
    const dRow = new Array(bList.length).fill(null);
    const tRow = new Array(bList.length).fill(null);
    for (let j = 0; j < bList.length; j++) {
      const r = sel.get(aList[i].id, bList[j].id);
      if (r) { dRow[j] = r.distance_m; tRow[j] = r.time_s; }
      else missing.push({ i, j });
    }
    distances.push(dRow);
    times.push(tRow);
  }
  return { distances, times, missing, complete: missing.length === 0 };
}

// Leert den Matrix-Cache. WICHTIG nach einem Graph-Neubau (v0.8.17):
// Der Cache enthält die ALTEN Werte (z. B. n/a für Ziele im neuen
// Bundesland, die der alte Graph nicht kannte). Ohne das würde die UI
// die veralteten n/a-Werte aus dem Cache liefern, obwohl der neue Graph
// die Routen jetzt kann ("Matrix neu berechnen" mit useCache=true
// lieferte weiter den Cache).
function clearMatrix(db) {
  db.exec('DELETE FROM matrix_cache');
}

// CSV-Export: Zeilen = A, Spalten = B. Werte in km (2 Nachkommastellen) bzw. min.
function exportMatrixCsv(aList, bList, { distances, times }, outPath, { unit = 'km' } = {}) {
  const d2 = (m) => (m == null ? 'n/a' : (m / 1000).toFixed(2));
  const t2 = (s) => (s == null ? 'n/a' : Math.round(s / 60));
  const header = ['A-ID', 'A-Straße', 'A-Ort', ...bList.map((b) => `B:${b.ext_id || b.id}`)];
  const lines = [header.join(';')];
  for (let i = 0; i < aList.length; i++) {
    const a = aList[i];
    const row = [
      a.ext_id || String(a.id),
      csvEscape(a.street),
      csvEscape(a.ort || ''),
      ...bList.map((_, j) => d2(distances[i] ? distances[i][j] : null)),
    ];
    lines.push(row.join(';'));
  }
  // Zweiter Block: Fahrzeiten in Minuten.
  lines.push('');
  lines.push('# Fahrzeiten (Minuten)');
  lines.push(header.join(';'));
  for (let i = 0; i < aList.length; i++) {
    const a = aList[i];
    const row = [
      a.ext_id || String(a.id),
      csvEscape(a.street),
      csvEscape(a.ort || ''),
      ...bList.map((_, j) => t2(times[i] ? times[i][j] : null)),
    ];
    lines.push(row.join(';'));
  }
  fs.writeFileSync(outPath, lines.join('\n'), 'utf8');
  return outPath;
}

function csvEscape(s) {
  const v = String(s == null ? '' : s);
  return /[;"\n]/.test(v) ? '"' + v.replace(/"/g, '""') + '"' : v;
}

module.exports = { computeMatrix, storeMatrix, loadMatrix, loadMatrixPartial, clearMatrix, exportMatrixCsv };
