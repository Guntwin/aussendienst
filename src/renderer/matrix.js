'use strict';
// PUNKT 9: Standalone-Matrix-Fenster. Zeigt die A×B-Matrix in einem eigenen
// (maximierten) Fenster an, weil sie in die schmale Seitenleiste nicht passt.
// Die Daten kommen über IPC vom Main-Prozess (matrix:getData).
// v0.8.13: Sortierung (Klick auf Zeilen-/Spaltenkopf) + Sticky (Kopfzeile +
// erste Spalte bleiben beim Scrollen fixiert, s. styles in matrix.html).
const appApi = window.api;

let DATA = null;
// v0.8.13: Sortierung (null | { type: 'row'|'col', index, dir: 1|-1 }).
let sort = null;

function esc(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, (c) =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function render() {
  const { aList, bList, distances, times } = DATA;
  const km = (m) => (m == null ? '–' : (m / 1000).toFixed(1));
  const min = (s) => (s == null ? '–' : Math.round(s / 60));

  // Sortierung anwenden (Reihenfolge der Zeilen/Spalten).
  let rowOrder = aList.map((_, i) => i);
  let colOrder = bList.map((_, j) => j);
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

  let html = '<table><tr><th class="corner">A \\ B</th>';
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
      html += `<td title="${km(distances[i][j])} km · ${min(times[i][j])} min">` +
        `<span class="km">${km(distances[i][j])}</span><br>` +
        `<span class="min">${min(times[i][j])} min</span></td>`;
    }
    html += '</tr>';
  }
  html += '</table>';
  if (sort) {
    html += '<div class="sort-hint">Sortiert ' +
      (sort.type === 'row' ? 'Spalten nach Zeile ' + esc(aList[sort.index].ext_id || '#' + aList[sort.index].id)
                           : 'Zeilen nach Spalte ' + esc(bList[sort.index].ext_id || '#' + bList[sort.index].id)) +
      ' (km, ' + (sort.dir > 0 ? 'aufsteigend' : 'absteigend') + '). ' +
      '<button class="btn sort-reset">Zurücksetzen</button></div>';
  }
  document.getElementById('matrix-big').innerHTML = html;
  document.getElementById('matrix-meta').textContent =
    `${aList.length} × ${bList.length}`;

  // v0.8.13: Kopf-Klick = sortieren.
  document.querySelectorAll('#matrix-big th.colhead').forEach((th) => {
    th.addEventListener('click', () => toggleSort('col', parseInt(th.dataset.col, 10)));
  });
  document.querySelectorAll('#matrix-big th.rowhead').forEach((th) => {
    th.addEventListener('click', () => toggleSort('row', parseInt(th.dataset.row, 10)));
  });
  const resetBtn = document.querySelector('#matrix-big .sort-reset');
  if (resetBtn) resetBtn.addEventListener('click', () => { sort = null; render(); });
}

function toggleSort(type, index) {
  if (sort && sort.type === type && sort.index === index) {
    sort = { type, index, dir: -sort.dir };   // Richtung wechseln
  } else {
    sort = { type, index, dir: 1 };           // neu: aufsteigend
  }
  render();
}

async function init() {
  // v0.8.19: Eigene Titelleiste + Fenster-Buttons (frameless-Fenster).
  // Der Schließen-Button (winbtns) kommt von window-frame.js.
  if (typeof initWindowFrame === 'function') initWindowFrame();
  const data = await appApi.getMatrixData();
  if (!data || !data.aList || data.aList.length === 0) {
    document.getElementById('matrix-big').innerHTML =
      '<div class="hint">Keine Matrix vorhanden – zuerst im Hauptfenster „Matrix berechnen“.</div>';
    return;
  }
  DATA = data;
  render();
}

init();
