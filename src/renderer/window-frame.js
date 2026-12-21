'use strict';
// Renderer – eigene Titelleiste für frameless-Fenster (v0.8.19).
//
// Die Fenster sind frameless (frame: false im Main-Prozess): der helle
// Windows-Fensterrahmen und die native Menü-Leiste (File/Edit/View) sind
// weg. Dieses Modul stellt die fehlende Fensterverwaltung wieder her:
//   1. Ziehbare Titelleiste (die bestehende Topbar, app-region: drag).
//   2. Fenster-Buttons rechts (Minimieren / Maximieren / Schließen).
//   3. Resize-Zonen an den Fensterrändern (frameless hat keinen nativen
//      Resize-Rand mehr).
//
// Wird in BEIDEN Fenstern geladen: index.html (Hauptfenster) und
// matrix.html (Matrix-Fenster). Defensive: keine uncaught Exceptions,
// funktioniert auch ohne window.api (UI-Tests / Plain-Browser).

function initWindowFrame() {
  const topbar = document.querySelector('.topbar');
  if (!topbar) return;

  // 1) Titelleiste ziehbar machen. Interaktive Elemente (Buttons) bleiben
  //    no-drag, damit man sie klicken kann, ohne das Fenster zu bewegen.
  topbar.style.setProperty('app-region', 'drag');

  // 2) Fenster-Buttons (Minimieren / Maximieren / Schließen) rechts.
  const old = topbar.querySelector('.winbtns');
  if (old) old.remove();
  const btns = document.createElement('div');
  btns.className = 'winbtns';
  btns.style.setProperty('app-region', 'no-drag');
  btns.innerHTML =
    '<button class="winbtn" id="win-min" title="Minimieren">–</button>' +
    '<button class="winbtn" id="win-max" title="Maximieren">□</button>' +
    '<button class="winbtn winbtn-close" id="win-close" title="Schließen">✕</button>';
  topbar.appendChild(btns);
  btns.querySelectorAll('.winbtn').forEach((b) => b.style.setProperty('app-region', 'no-drag'));

  const api = window.api;
  const setMaxIcon = (max) => {
    const b = document.getElementById('win-max');
    if (b) {
      b.textContent = max ? '❐' : '□';
      b.title = max ? 'Rücksetzen' : 'Maximieren';
    }
  };

  const on = (id, fn) => {
    const el = document.getElementById(id);
    if (el) el.addEventListener('click', fn);
  };
  on('win-min', () => { if (api && api.minimizeWindow) api.minimizeWindow().catch(() => {}); });
  on('win-max', () => {
    if (api && api.toggleMaximizeWindow) api.toggleMaximizeWindow().then(setMaxIcon).catch(() => {});
  });
  on('win-close', () => { if (api && api.closeAnyWindow) api.closeAnyWindow().catch(() => {}); });

  // Maximierungs-Zustand: initial setzen + Icon bei Änderungen (Doppelklick
  // auf die Titelleiste, Strg+Pfeil, …) synchron halten.
  if (api && api.isWindowMaximized) api.isWindowMaximized().then(setMaxIcon).catch(() => {});
  if (api && api.onMaximizedChange) api.onMaximizedChange(setMaxIcon);

  // 3) Resize-Zonen (frameless hat keinen nativen Resize-Rand). Schmale
  //    Streifen an den 4 Kanten + 4 Ecken; der Rest bleibt interaktiv.
  if (!document.querySelector('.win-resize-zones')) {
    const zones = document.createElement('div');
    zones.className = 'win-resize-zones';
    zones.innerHTML =
      '<div class="rz rz-top"></div>' +
      '<div class="rz rz-bottom"></div>' +
      '<div class="rz rz-left"></div>' +
      '<div class="rz rz-right"></div>' +
      '<div class="rz rz-tl"></div>' +
      '<div class="rz rz-tr"></div>' +
      '<div class="rz rz-bl"></div>' +
      '<div class="rz rz-br"></div>';
    document.body.appendChild(zones);
  }
}
