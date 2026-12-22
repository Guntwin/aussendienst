'use strict';
// Sichtbare Fehlerdiagnose – wird VOR app.js geladen und ist davon unabhängig.
//
// Zweck: In der echten Electron-App konnte die UI „tot" aussehen (statisches
// HTML rendert, Hover via CSS geht, aber keine Klicks), weil app.js nicht
// (vollständig) lief. Das war aus der App heraus nicht erkennbar. Dieses
// Skript fängt genau das:
//   - JS-Parse-/Laufzeitfehler (auch in app.js selbst, via window.onerror)
//   - Unbehandelte Promise-Rejections
//   - Fehlendes window.api (Preload-Fehler)
//   - Fehlendes Leaflet (L)
//   - app.js, das nicht bis zum Ende gelangt (kein "OK"-Flag)
//
// Es blendet bei Problemen eine Diagnose-Box ein und zeigt einen kleinen
// "Diagnose"-Button (unten rechts), über den man den Status immer öffnen kann.
// Läuft komplett ohne app.js und ohne window.api.
(function () {
  const errors = [];
  const state = { appJs: 'lädt…', api: '–', leaflet: '–', version: '–' };

  function el(tag, cls, text) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  }

  function valClass(v) {
    if (v === 'OK') return 'ok';
    if (v === 'FEHLT' || v === 'Fehler') return 'err';
    return '';
  }

  function render() {
    let box = document.getElementById('diag-box');
    if (!box) return; // DOM noch nicht da
    box.innerHTML = '';
    // Fester Header (scrollt nicht mit): Titel + Schließen-Button.
    // Der ✕-Button ist IMMER sichtbar – damit lässt sich die Box zu,
    // auch wenn sie den kleinen Toggle-Button unten rechts bedeckt.
    const header = el('div', 'diag-header');
    header.appendChild(el('span', 'diag-title', '⚠️ Diagnose'));
    const close = el('button', 'diag-close', '✕');
    close.title = 'Diagnose ausblenden';
    close.addEventListener('click', () => {
      const b = document.getElementById('diag-box');
      if (b) b.classList.add('diag-hidden');
    });
    header.appendChild(close);
    box.appendChild(header);
    // Scrollbarer Körper.
    const body = el('div', 'diag-body');
    const rows = [
      ['Version', state.version],
      ['app.js geladen', state.appJs],
      ['window.api (Preload)', state.api],
      ['Leaflet (Karte)', state.leaflet],
    ];
    for (const [k, v] of rows) {
      const r = el('div', 'diag-row');
      r.appendChild(el('span', 'diag-key', k));
      r.appendChild(el('span', 'diag-val ' + valClass(v), v));
      body.appendChild(r);
    }
    if (errors.length) {
      body.appendChild(el('div', 'diag-err-h', 'Fehler:'));
      for (const e of errors.slice(0, 6)) body.appendChild(el('div', 'diag-err', e));
    } else {
      body.appendChild(el('div', 'diag-ok', 'Keine Fehler erfasst.'));
    }
    const copy = el('button', 'btn diag-copy', '📋 Diagnose kopieren');
    copy.addEventListener('click', async () => {
      const text = diagText();
      let ok = false;
      try { await navigator.clipboard.writeText(text); ok = true; } catch (e) { /* Fallback unten */ }
      if (!ok) {
        const ta = document.createElement('textarea');
        ta.value = text;
        document.body.appendChild(ta);
        ta.select();
        try { ok = document.execCommand('copy'); } catch (e) { /* egal */ }
        ta.remove();
      }
      copy.textContent = ok ? '✅ Kopiert' : '⚠️ Kopieren fehlgeschlagen';
      setTimeout(() => { copy.textContent = '📋 Diagnose kopieren'; }, 2000);
    });
    body.appendChild(copy);
    box.appendChild(body);
  }

  function ensureDom() {
    if (document.getElementById('diag-box')) return true;
    if (!document.body) return false;
    const box = el('div', 'diag-box diag-hidden');
    box.id = 'diag-box';
    document.body.appendChild(box);
    const btn = el('button', 'diag-btn', '🔍 Diagnose');
    btn.id = 'diag-btn';
    btn.title = 'Fehlerdiagnose anzeigen/verbergen';
    btn.addEventListener('click', () => {
      box.classList.toggle('diag-hidden');
      render();
    });
    // In die untere rechte Ecke (links neben dem Offline-Schalter), falls
    // vorhanden – sonst direkt am Body (Fallback).
    const corner = document.getElementById('corner-controls');
    (corner || document.body).appendChild(btn);
    return true;
  }

  function showError(msg) {
    if (errors.indexOf(msg) !== -1) return;
    errors.push(msg);
    logLine('FEHLER: ' + msg);
    if (ensureDom()) {
      document.getElementById('diag-box').classList.remove('diag-hidden');
      render();
    }
  }

  // Schreibt eine Zeile in die Log-Datei (data/diag.log), falls window.api da ist.
  // Läuft auch ohne window.api (dann nur in-memory).
  const logLines = [];
  // v1.0.0-rc12: Lokaler Zeitstempel (statt UTC, sonst 1 h hinter Realzeit).
  function localTs(d = new Date()) {
    const p = (n, l = 2) => String(n).padStart(l, '0');
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T` +
      `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}.${p(d.getMilliseconds(), 3)}`;
  }
  function logLine(msg) {
    const ts = localTs();
    logLines.push('[' + ts + '] ' + msg);
    // v0.8.18: Cap – das Array wuchs sonst unbeschränkt (jede Log-Zeile
    // blieb im Speicher). 500 Zeilen reichen für die Diagnose.
    if (logLines.length > 500) logLines.shift();
    if (window.api && typeof window.api.diagLog === 'function') {
      try { window.api.diagLog('[' + ts + '] ' + msg); } catch (e) { /* egal */ }
    }
  }

  // Vollständiger Diagnose-Text (für die Log-Datei / zum Kopieren).
  function diagText() {
    const lines = [
      '=== Außendienst Routenplaner – Diagnose ===',
      'Zeitpunkt: ' + localTs(),
      'Version: ' + state.version,
      'app.js geladen: ' + state.appJs,
      'window.api (Preload): ' + state.api,
      'Leaflet (Karte): ' + state.leaflet,
      'User-Agent: ' + navigator.userAgent,
      '',
    ];
    if (errors.length) {
      lines.push('Fehler:');
      for (const e of errors) lines.push('  - ' + e);
    } else {
      lines.push('Keine Fehler erfasst.');
    }
    return lines.join('\n');
  }

  window.onerror = (msg, src, line) => {
    showError('JS-Fehler: ' + msg + (line ? ' (Zeile ' + line + ')' : ''));
  };
  window.addEventListener('unhandledrejection', (e) => {
    const r = e.reason;
    showError('Unbehandeltes Promise: ' + (r && (r.message || r) || r));
  });
  // CSP-Verletzungen (z. B. "Refused to load the script … violates CSP") –
  // das würde erklären, warum app.js/leaflet.js nicht laden.
  document.addEventListener('securitypolicyviolation', (e) => {
    const d = e.violatedDirective || '';
    const u = (e.blockedURI || '').split('/').pop();
    showError('CSP blockiert: ' + (u || 'Ressource') + (d ? ' (Richtlinie: ' + d + ')' : ''));
  });
  // Fehlgeschlagene Ressourcen (Script/CSS 404, z. B. app.js fehlt im asar).
  // Capture-Phase, damit auch Fehler von <script>-Tags gefangen werden.
  window.addEventListener('error', (e) => {
    const t = e.target;
    if (t && (t.tagName === 'SCRIPT' || t.tagName === 'LINK')) {
      const name = (t.src || t.href || '').split('/').pop() || 'Ressource';
      showError('Ressource nicht geladen: ' + name);
    }
  }, true);

  // Öffentliche API für app.js (markiert Erfolg) und für Tests.
  window.__diag = {
    mark: (key, val) => { state[key] = val; if (ensureDom()) render(); },
    show: () => { if (ensureDom()) { document.getElementById('diag-box').classList.remove('diag-hidden'); render(); } },
    hide: () => { const b = document.getElementById('diag-box'); if (b) b.classList.add('diag-hidden'); },
    errors: () => errors.slice(),
    state: () => Object.assign({}, state),
    text: () => diagText(),
  };

  function evaluate() {
    state.api = (window.api && typeof window.api.getSettings === 'function') ? 'OK' : 'FEHLT';
    state.leaflet = (typeof window.L !== 'undefined') ? 'OK' : 'FEHLT';
    if (state.appJs !== 'OK') state.appJs = 'FEHLT';
    if (ensureDom()) render();
    // App-Version asynchron laden (IPC) – nur, wenn window.api da ist.
    if (window.api && typeof window.api.appVersion === 'function') {
      Promise.resolve(window.api.appVersion())
        .then((v) => { state.version = String(v || '–'); if (ensureDom()) render(); })
        .catch(() => {});
    }
    // Bei einem der drei kritischen Probleme die Box SICHTBAR machen –
    // sonst sieht der Nutzer eine "tote" UI ohne Erklärung.
    const problem = state.appJs === 'FEHLT' || state.api === 'FEHLT'
      || state.leaflet === 'FEHLT' || errors.length > 0;
    // Vollen Status in die Log-Datei (für die Fehlersuche).
    logLine('Status: ' + JSON.stringify(Object.assign({}, state)));
    if (problem) {
      logLine(diagText().replace(/\n/g, ' | '));
      if (ensureDom()) {
        document.getElementById('diag-box').classList.remove('diag-hidden');
        render();
      }
    }
  }

  // Prüfen, sobald das DOM da ist + kurze Wartezeit (app.js ist lokal, schnell).
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => setTimeout(evaluate, 1200));
  } else {
    setTimeout(evaluate, 1200);
  }
})();
