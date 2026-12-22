'use strict';
// Renderer – Matrix-Panel (A×B-Distanzmatrix in der Seitenleiste).
// Lade-Reihenfolge (index.html): diag.js → leaflet.js → … → app-matrix.js → app.js.
// Hinweis: Das eigenständige Matrix-Fenster ist matrix.js (matrix.html) –
// hier geht es nur um das Panel im Hauptfenster.

function initMatrixPanel() {
  // v0.8.14: Als Pfeil-Funktion wrappen – sonst landet das Click-Event als
  // erstes Argument in onCalcMatrix(force) und force wäre truthy.
  document.getElementById('btn-matrix-calc').addEventListener('click', () => onCalcMatrix(false));
  // v0.8.14: Cache ignorieren und neu berechnen (s. Button-Titel).
  document.getElementById('btn-matrix-recalc').addEventListener('click', () => onCalcMatrix(true));
  document.getElementById('btn-matrix-export').addEventListener('click', onExportMatrix);
  // PUNKT 9: Matrix in eigenem maximierten Fenster (passt hier nicht rein).
  document.getElementById('btn-matrix-big').addEventListener('click', onOpenMatrixWindow);
  // v0.8.18: PERFORMANCE – Event-Delegation (EIN Listener, einmalig hier
  // registriert, NICHT pro Re-Render). Bisher bekam jede Zelle (td) und
  // jeder Kopf (th) bei jedem renderMatrix() eigene Click-Listener:
  // z. B. 20×20 = 400 Zellen + 40 Köpfe = hunderte kurzlebige Listener
  // pro Re-Render -> GC-Pausen/Layout-Thrash, die die UI ruckeln ließen.
  // Jetzt: Ziel per closest() bestimmen, Daten aus state.lastMatrix lesen.
  document.getElementById('matrix-wrap').addEventListener('click', (e) => {
    const resetBtn = e.target.closest('.matrix-sort-reset');
    if (resetBtn) { state.matrixSort = null; renderMatrix(); return; }
    const th = e.target.closest('th.colhead, th.rowhead');
    if (th) {
      if (th.classList.contains('colhead')) toggleMatrixSort('col', parseInt(th.dataset.col, 10));
      else toggleMatrixSort('row', parseInt(th.dataset.row, 10));
      return;
    }
    const td = e.target.closest('td[data-i]');
    if (td) {
      const wrap = document.getElementById('matrix-wrap');
      wrap.querySelectorAll('td.sel').forEach((t) => t.classList.remove('sel'));
      td.classList.add('sel');
      const m = state.lastMatrix;
      if (!m) return;
      const i = parseInt(td.dataset.i, 10), j = parseInt(td.dataset.j, 10);
      showSingleRoute(m.aList[i], m.bList[j]);
    }
  });
}

async function onCalcMatrix(force = false) {
  const aList = state.addresses.A.filter((a) => a.lat != null);
  const bList = state.addresses.B.filter((a) => a.lat != null);
  if (aList.length === 0 || bList.length === 0) {
    toast('Es müssen geocodete A- und B-Adressen vorhanden sein', 'err'); return;
  }
  toast(`Berechne Matrix ${aList.length}×${bList.length}… (kann dauern)`, 'ok');
  try {
    // v0.8.14: force=true -> Cache ignorieren (useCache=false).
    state.lastMatrix = await appApi.calcMatrix(aList, bList, !force);
    state.lastMatrix.aList = aList;
    state.lastMatrix.bList = bList;
    // v0.8.13: Neue Matrix -> Sortierung zurücksetzen.
    state.matrixSort = null;
    renderMatrix();
    toast('Matrix fertig' + (state.lastMatrix.fromCache ? ' (Cache)' : ''), 'ok');
  } catch (e) { toast('Fehler: ' + e.message, 'err'); }
}

// v0.8.14: Letzte Matrix aus dem Cache wiederherstellen (nach Neustart).
// Die Matrix-Daten liegen in der DB (matrix_cache) – nur die ANZEIGE lag
// im Speicher und war nach dem Neustart weg. Wenn eine vollständige
// Matrix für die aktuellen geocodeten Adressen gecacht ist, zeigen wir
// sie an (ohne erneute Berechnung).
async function restoreMatrix() {
  if (state.lastMatrix) return; // bereits vorhanden
  const aList = state.addresses.A.filter((a) => a.lat != null);
  const bList = state.addresses.B.filter((a) => a.lat != null);
  if (aList.length === 0 || bList.length === 0) return;
  try {
    const cached = await appApi.restoreMatrix(aList, bList);
    if (cached) {
      state.lastMatrix = cached;
      state.lastMatrix.aList = aList;
      state.lastMatrix.bList = bList;
      renderMatrix();
    }
  } catch { /* Cache-Laden ist optional – kein Crash. */ }
}

function onExportMatrix() {
  if (!state.lastMatrix) { toast('Zuerst Matrix berechnen', 'err'); return; }
  appApi.exportMatrix(state.lastMatrix.aList, state.lastMatrix.bList, state.lastMatrix)
    .then((f) => toast(f ? 'Exportiert: ' + f : 'abgebrochen', f ? 'ok' : ''));
}

// PUNKT 9: Öffnet die Matrix in einem eigenen, maximierten Fenster.
// Die Daten gehen über IPC an den Main-Prozess (matrix.html lädt sie dort).
function onOpenMatrixWindow() {
  if (!state.lastMatrix) { toast('Zuerst Matrix berechnen', 'err'); return; }
  const { aList, bList, distances, times } = state.lastMatrix;
  appApi.openMatrixWindow({ aList, bList, distances, times })
    .then(() => toast('Matrix-Fenster geöffnet', 'ok'))
    .catch((e) => toast('Fehler: ' + e.message, 'err'));
}

// v0.8.13: Sortierung + Sticky. state.matrixSort = null | { type: 'row'|'col',
// index, dir: 1|-1 }. Klick auf einen A-Eintrag (Zeilenkopf) sortiert die
// B-Spalten nach der km-Entfernung in dieser Zeile; Klick auf einen B-Eintrag
// (Spaltenkopf) sortiert die A-Zeilen nach der km-Entfernung in dieser Spalte.
// Erneuter Klick auf denselben Kopf: aufsteigend/absteigend umschalten.
// Nicht erreichbare Zellen (null) kommen immer ans Ende.
function renderMatrix() {
  const wrap = document.getElementById('matrix-wrap');
  if (!state.lastMatrix) { wrap.innerHTML = '<div class="hint">Noch keine Matrix berechnet.</div>'; return; }
  const { aList, bList, distances, times } = state.lastMatrix;
  const km = (m) => (m == null ? '–' : (m / 1000).toFixed(1));
  const min = (s) => (s == null ? '–' : Math.round(s / 60));

  // Sortierung anwenden: Reihenfolge der Zeilen (rowOrder) und Spalten (colOrder).
  let rowOrder = aList.map((_, i) => i);
  let colOrder = bList.map((_, j) => j);
  const sort = state.matrixSort;
  if (sort) {
    const cmp = (x, y) => {
      const dx = sort.type === 'row' ? distances[sort.index][x] : distances[x][sort.index];
      const dy = sort.type === 'row' ? distances[sort.index][y] : distances[y][sort.index];
      if (dx == null && dy == null) return 0;
      if (dx == null) return 1;   // nicht erreichbar -> ans Ende
      if (dy == null) return -1;
      return (dx - dy) * sort.dir;
    };
    if (sort.type === 'row') colOrder = colOrder.slice().sort((x, y) => cmp(x, y));
    else rowOrder = rowOrder.slice().sort((x, y) => cmp(x, y));
  }

  let html = '<table class="matrix-table"><tr><th class="corner">A \\ B</th>';
  for (const j of colOrder) {
    const b = bList[j];
    const active = sort && sort.type === 'col' && sort.index === j;
    html += `<th class="colhead${active ? ' sorted' : ''}" data-col="${j}" title="${esc(b.street)}${active ? ' · sortiert (Klick: Richtung wechseln)' : ' · Klick: Zeilen nach km sortieren'}">${esc(b.ext_id || '#' + b.id)}${active ? (sort.dir > 0 ? ' ↑' : ' ↓') : ''}</th>`;
  }
  html += '</tr>';
  for (const i of rowOrder) {
    const a = aList[i];
    const active = sort && sort.type === 'row' && sort.index === i;
    html += `<tr><th class="rowhead${active ? ' sorted' : ''}" data-row="${i}" title="${esc(a.street)}${active ? ' · sortiert (Klick: Richtung wechseln)' : ' · Klick: Spalten nach km sortieren'}">${esc(a.ext_id || '#' + a.id)}${active ? (sort.dir > 0 ? ' ↑' : ' ↓') : ''}</th>`;
    for (const j of colOrder) {
      html += `<td data-i="${i}" data-j="${j}" title="${km(distances[i][j])} km · ${min(times[i][j])} min">${km(distances[i][j])}</td>`;
    }
    html += '</tr>';
  }
  html += '</table>';
  if (sort) {
    html += '<div class="hint matrix-sort-hint">Sortiert ' +
      (sort.type === 'row' ? 'Spalten nach Zeile ' + esc(aList[sort.index].ext_id || '#' + aList[sort.index].id)
                           : 'Zeilen nach Spalte ' + esc(bList[sort.index].ext_id || '#' + bList[sort.index].id)) +
      ' (km, ' + (sort.dir > 0 ? 'aufsteigend' : 'absteigend') + '). ' +
      '<button class="btn matrix-sort-reset">Zurücksetzen</button></div>';
  }
  wrap.innerHTML = html;
  // v0.8.18: KEINE pro-Zelle-Listener mehr – der zentrale Delegations-
  // Listener (initMatrixPanel) behandelt td/th/Reset-Klicks.
}

function toggleMatrixSort(type, index) {
  const s = state.matrixSort;
  if (s && s.type === type && s.index === index) {
    state.matrixSort = { type, index, dir: -s.dir };   // Richtung wechseln
  } else {
    state.matrixSort = { type, index, dir: 1 };        // neu: aufsteigend
  }
  renderMatrix();
}
