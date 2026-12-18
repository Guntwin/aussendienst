'use strict';
// Regressionstest für den GEPACKTEN Pfad: index.html aus dem echten app.asar
// per file:// laden – genau so wie die portable App (win.loadFile im asar).
//
// Der ursprüngliche Bug ("alle Buttons tot nach Start") trat NUR auf diesem
// Pfad auf: frische Installation (kein Graph) -> Erststart-Wizard öffnete sich
// per showModal() -> der modale Backdrop blockierte ALLE Klicks. Die UI-Tests
// in ui.test.js laden per HTTP + Stub und haben den Backdrop nie getroffen.
//
// Dieser Test stellt sicher:
//   1. Ohne Graph (frische Installation): Banner sichtbar, Wizard NICHT
//      automatisch offen, Haupt-UI bedienbar (Klicks funktionieren).
//   2. Mit Graph: kein Banner, UI bedienbar.
//
// Läuft gegen das echte asar-Layout (renderer + leaflet + styles), nicht nur
// gegen die Quelle. Benötigt ein Build (release/linux-unpacked/resources/app.asar);
// ohne Build wird der Test übersprungen (skip).
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { execFileSync } = require('child_process');
const { chromium } = require('playwright');

const ROOT = path.resolve(__dirname, '..', '..');
const ASAR_BIN = path.join(ROOT, 'node_modules', '.bin', 'asar');
const ASAR_FILE = path.join(ROOT, 'release', 'linux-unpacked', 'resources', 'app.asar');

const SKIP = !fs.existsSync(ASAR_FILE) || !fs.existsSync(ASAR_BIN)
  ? 'app.asar fehlt – zuerst bauen: npm run build:linux'
  : false;

// window.api-Stub (Proxy, wie im echten preload). hasGraph wird als Parameter
// injiziert (Playwright bindet das als Arg – Closures überleben addInitScript
// NICHT, daher expliziter Parameter).
function apiStub(hasGraph) {
  const stub = () => Promise.resolve({});
  window.api = new Proxy({}, {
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
        // v0.8.9: "komplette Daten" = Master + Graph + Geocoding-Index.
        // hasGraph=true simuliert den kompletten Zustand (sonst nur Graph
        // ohne Master/Index -> Banner würde zu Recht erscheinen).
        bundeslaender: [], hasMaster: hasGraph, masterSize: hasGraph ? 1048576 : 0,
        hasGraph, geoStreets: hasGraph ? 10 : 0, geoHouseNumbers: hasGraph ? 20 : 0,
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
}

let extractDir = null;
let browser = null;

test.before(async () => {
  if (SKIP) return;
  // asar nach einem Temp-Ordner extrahieren (einmalig).
  extractDir = fs.mkdtempSync(path.join(os.tmpdir(), 'asar-pkg-'));
  execFileSync(ASAR_BIN, ['extract', ASAR_FILE, extractDir], { stdio: 'pipe' });
  browser = await chromium.launch({ headless: true, channel: 'chromium' });
});

test.after(async () => {
  if (browser) await browser.close();
  if (extractDir) fs.rmSync(extractDir, { recursive: true, force: true });
});

async function loadPage(hasGraph) {
  const ctx = await browser.newContext({ viewport: { width: 1400, height: 900 } });
  await ctx.addInitScript(apiStub, hasGraph);
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
  page.on('console', (m) => { if (m.type() === 'error') errors.push('console: ' + m.text()); });
  // Externe Requests (Kacheln) abbrechen – Sandbox hat kein Internet.
  await page.route('**/*', (route) => {
    const u = route.request().url();
    if (u.startsWith('http://127.0.0.1:') || u.startsWith('file://')) return route.continue();
    return route.abort();
  });
  const index = path.join(extractDir, 'src', 'renderer', 'index.html');
  await page.goto('file://' + index, { waitUntil: 'load' });
  await page.waitForTimeout(800);
  return { ctx, page, errors };
}

test('Paket (file://): frische Installation -> Banner, UI bedienbar', { skip: SKIP }, async () => {
  const { ctx, page, errors } = await loadPage(false);
  // Wizard darf NICHT automatisch offen sein (früher: showModal -> tote UI).
  assert.strictEqual(await page.locator('#dlg-wizard[open]').count(), 0,
    'Wizard öffnet sich nicht automatisch');
  // Banner ist sichtbar.
  assert.ok(await page.locator('#first-run-banner:not(.hidden)').count() === 1,
    'Erststart-Banner sichtbar');
  // Haupt-UI ist bedienbar: Set B anklicken.
  await page.click('#setB', { timeout: 3000 });
  assert.ok(await page.locator('#setB.active').count() === 1, 'Set B wählbar');
  // Tab-Wechsel funktioniert.
  await page.click('[data-tab="daten"]', { timeout: 3000 });
  assert.ok(await page.locator('#tab-daten.active').count() === 1, 'Tab-Wechsel funktioniert');
  // Keine JS-Fehler (Kachel-404s sind erlaubt).
  const jsErr = errors.filter((e) => !/tile\.openstreetmap|net::|Failed to load resource|ERR_/i.test(e));
  assert.strictEqual(jsErr.length, 0, 'keine JS-Fehler: ' + jsErr.join(' | '));
  await ctx.close();
});

test('Paket (file://): mit Graph -> kein Banner, UI bedienbar', { skip: SKIP }, async () => {
  const { ctx, page, errors } = await loadPage(true);
  assert.strictEqual(await page.locator('#dlg-wizard[open]').count(), 0, 'Wizard zu');
  assert.strictEqual(await page.locator('#first-run-banner:not(.hidden)').count(), 0,
    'kein Banner (Graph vorhanden)');
  await page.click('#setB', { timeout: 3000 });
  assert.ok(await page.locator('#setB.active').count() === 1, 'Set B wählbar');
  const jsErr = errors.filter((e) => !/tile\.openstreetmap|net::|Failed to load resource|ERR_/i.test(e));
  assert.strictEqual(jsErr.length, 0, 'keine JS-Fehler: ' + jsErr.join(' | '));
  await ctx.close();
});
