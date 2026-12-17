'use strict';
// Regressionstest: contextBridge-Kollision ("alle Buttons tot nach Start").
//
// BUG: app.js hatte top-level `const api = window.api;`. In der echten
// Electron-App erzeugt contextBridge.exposeInMainWorld('api', ...) eine
// NICHT-konfigurierbare window.api-Property (native Binding). Ein top-level
// `const api` in einem klassischen Skript darf NICHT denselben Namen wie eine
// nicht-konfigurierbare window-Property tragen -> SyntaxError beim PARSEN
// ("Identifier 'api' has already been declared") -> app.js läuft nie -> tote UI.
//
// Warum die normalen UI-Tests (apiStub.js) den Bug NICHT fanden: Sie setzen
// `window.api = ...`, das ist eine KONFIGURIERBARE Property -> `const api`
// darf sie shadowen -> kein Fehler. Dieser Test simuliert den echten
// contextBridge-Pfad (nicht-konfigurierbar) und stellt sicher, dass app.js
// trotzdem parst UND vollständig läuft.
//
// Lädt von der Quelle (src/renderer), daher kein Build nötig – läuft immer.
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const { chromium } = require('playwright');

const ROOT = path.resolve(__dirname, '..', '..');
const INDEX_HTML = path.join(ROOT, 'src', 'renderer', 'index.html');

let browser = null;
test.before(async () => {
  browser = await chromium.launch({ headless: true, channel: 'chromium' });
});
test.after(async () => {
  if (browser) await browser.close();
});

// Definiert window.api SO, wie contextBridge es tut: NICHT-konfigurierbar.
// Das ist der entscheidende Unterschied zum apiStub.js (konfigurierbar).
// Die Methodik entspricht dem echten preload (Proxy mit sinnvollen Defaults).
function defineApiLikeContextBridge() {
  const stub = () => Promise.resolve({});
  const api = new Proxy({}, {
    get: (_t, prop) => {
      if (prop === 'onLog' || prop === 'onOsmProgress') return () => {};
      if (prop === 'getSettings') return () => Promise.resolve({
        tileUrl: 'https://tile.openstreetmap.org/{z}/{x}/{y}.png',
        tileAttribution: '© OSM', minZoom: 6, maxZoom: 18,
        geofabrikUrl: 'https://download.geofabrik.de',
        proxyUrl: '', ghPort: 5000, updateIntervalDays: 30,
      });
      if (prop === 'listAddresses') return () => Promise.resolve([]);
      if (prop === 'dataStatus') return () => Promise.resolve({
        bundeslaender: [], hasMaster: false, masterSize: 0, hasGraph: true,
        geoStreets: 0, geoHouseNumbers: 0,
        counts: { a: 0, b: 0, aGeo: 0, bGeo: 0 }, tiles: { count: 0, bytes: 0 },
      });
      if (prop === 'routingStatus') return () => Promise.resolve({ running: false });
      if (prop === 'bundeslaender') return () => Promise.resolve([
        { slug: 'bayern', name: 'Bayern' }, { slug: 'berlin', name: 'Berlin' },
      ]);
      if (prop === 'dataUpdateInfo') return () => Promise.resolve({ last: null, intervalDays: 30, due: false });
      return stub;
    },
  });
  Object.defineProperty(window, 'api', {
    value: api, writable: false, configurable: false, enumerable: true,
  });
}

async function loadApp() {
  const ctx = await browser.newContext({ viewport: { width: 1400, height: 900 } });
  await ctx.addInitScript(defineApiLikeContextBridge);
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  // Externe Requests (Kacheln) abbrechen – Sandbox hat kein Internet.
  await page.route('**/*', (route) => {
    const u = route.request().url();
    if (u.startsWith('http://127.0.0.1:') || u.startsWith('file://')) return route.continue();
    return route.abort();
  });
  await page.goto('file://' + INDEX_HTML, { waitUntil: 'load' });
  // diag.js' evaluate() läuft bei DOMContentLoaded + 1200ms -> warten, bis
  // state.api/leaflet gesetzt sind (appJs setzt app.js selbst direkt).
  await page.waitForTimeout(1600);
  const diag = await page.evaluate(() => (window.__diag ? window.__diag.state() : null));
  await ctx.close();
  return { errors, diag };
}

// DER Regressionstest: app.js muss mit einem nicht-konfigurierbaren
// window.api (echter contextBridge-Pfad) parsen UND vollständig laufen.
test('app.js läuft mit nicht-konfigurierbarem window.api (contextBridge)', async () => {
  const { errors, diag } = await loadApp();
  const syntaxErr = errors.filter((m) => /already been declared|SyntaxError/i.test(m));
  assert.strictEqual(syntaxErr.length, 0,
    'kein SyntaxError (contextBridge-Kollision): ' + syntaxErr.join(' | '));
  // app.js muss bis zum Ende gelaufen sein (setzt __diag appJs=OK).
  assert.ok(diag, 'diag.js geladen (window.__diag vorhanden)');
  assert.strictEqual(diag.appJs, 'OK', 'app.js vollständig gelaufen');
  assert.strictEqual(diag.api, 'OK', 'window.api (Preload) erkannt');
});

// Harness-Selbsttest: beweist, dass dieser Test den Bug tatsächlich
// FANGEN WÜRDE – ein top-level `const api` + nicht-konfigurierbares
// window.api muss einen SyntaxError auslösen. Ohne diesen Selbsttest wäre
// der obige Test evtl. hohl (würde auch bei falschem Setup grün laufen).
test('Harness fängt top-level `const api` (Selbsttest)', async () => {
  const ctx = await browser.newContext();
  await ctx.addInitScript(defineApiLikeContextBridge);
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.setContent(`<!doctype html><html><body>
    <script>const api = window.api;</script>
  </body></html>`, { waitUntil: 'load' });
  await page.waitForTimeout(200);
  await ctx.close();
  assert.ok(errors.some((m) => /already been declared/i.test(m)),
    'Harness muss `const api` + nicht-konfigurierbares window.api erkennen: ' +
    (errors.join(' | ') || '(kein Fehler erfasst – Harness defekt)'));
});
