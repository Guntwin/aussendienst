'use strict';
// UI-Test: Diagnose-Box lässt sich öffnen UND ausblenden.
//
// BUG (gemeldet): Nach Klick auf das Diagnose-Logo ließ sich die Box nicht
// wieder ausblenden – der Toggle-Button (unten rechts) wurde von der Box
// (gleiche Position, höheres z-index) komplett verdeckt.
//
// FIX: Die Box hat jetzt einen festen Header mit eigenem ✕-Schließen-Button,
// der immer sichtbar ist. Dieser Test stellt sicher:
//   1. Toggle-Button zeigt die Box an.
//   2. ✕-Button blendet die Box aus.
//   3. Toggle-Button blendet die Box ebenfalls aus (symmetrisch).
//
// Lädt von der Quelle (kein Build nötig).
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

// Minimaler window.api-Stub (konfigurierbar), damit app.js läuft.
function apiStub() {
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
        bundeslaender: [], hasMaster: false, masterSize: 0, hasGraph: true,
        geoStreets: 0, geoHouseNumbers: 0,
        counts: { a: 0, b: 0, aGeo: 0, bGeo: 0 }, tiles: { count: 0, bytes: 0 },
      });
      if (prop === 'routingStatus') return () => Promise.resolve({ running: false });
      if (prop === 'bundeslaender') return () => Promise.resolve([]);
      if (prop === 'dataUpdateInfo') return () => Promise.resolve({ last: null, intervalDays: 30, due: false });
      return stub;
    },
  });
}

async function loadApp() {
  const ctx = await browser.newContext({ viewport: { width: 1400, height: 900 } });
  await ctx.addInitScript(apiStub);
  const page = await ctx.newPage();
  await page.route('**/*', (route) => {
    const u = route.request().url();
    if (u.startsWith('http://127.0.0.1:') || u.startsWith('file://')) return route.continue();
    return route.abort();
  });
  await page.goto('file://' + INDEX_HTML, { waitUntil: 'load' });
  await page.waitForTimeout(1600); // diag.js evaluate() (DOMContentLoaded + 1200ms)
  return { ctx, page };
}

function boxVisible(page) {
  return page.evaluate(() => !document.getElementById('diag-box').classList.contains('diag-hidden'));
}

test('Diagnose-Box: an/aus per Toggle + ✕-Schließen-Button', async () => {
  const { ctx, page } = await loadApp();
  try {
    // Ausgang: Box ist zu (kein Problem).
    assert.strictEqual(await boxVisible(page), false, 'Box anfänglich zu');
    assert.ok(await page.locator('#diag-btn').count() === 1, 'Toggle-Button vorhanden');

    // 1) Toggle-Button blendet die Box EIN.
    await page.click('#diag-btn');
    assert.strictEqual(await boxVisible(page), true, 'Toggle zeigt Box an');
    assert.ok(await page.locator('.diag-close').count() === 1, '✕-Button vorhanden');

    // 2) ✕-Button blendet die Box AUS (der eigentliche Bugfix).
    await page.click('.diag-close');
    assert.strictEqual(await boxVisible(page), false, '✕ blendet Box aus');

    // 3) Toggle-Button blendet die Box erneut ein …
    await page.click('#diag-btn');
    assert.strictEqual(await boxVisible(page), true, 'Toggle zeigt Box erneut an');
    // … und sie wieder aus (symmetrisch).
    await page.click('#diag-btn');
    assert.strictEqual(await boxVisible(page), false, 'Toggle blendet Box aus');
  } finally {
    await ctx.close();
  }
});

test('Adress-Dialog: öffnet sich UND das erste Feld hat den Fokus (Cursor)', async () => {
  const { ctx, page } = await loadApp();
  try {
    await page.click('#btn-add');
    await page.waitForTimeout(300);
    // Dialog ist offen.
    assert.strictEqual(await page.evaluate(() => document.getElementById('dlg-addr').open), true,
      'Dialog ist offen');
    // Das erste Eingabefeld hat den Fokus (sonst: kein Cursor, kein Tippen).
    const focused = await page.evaluate(() =>
      document.activeElement ? (document.activeElement.id || document.activeElement.tagName) : null);
    assert.ok(['f-ext_id', 'f-street', 'f-plz', 'f-ort'].includes(focused),
      'ein Eingabefeld hat den Fokus, bekommen: ' + focused);
    // Und man kann tatsächlich tippen.
    await page.keyboard.type('Teststraße 5');
    const val = await page.evaluate(() => {
      const el = document.activeElement;
      return el && el.id ? el.value : null;
    });
    assert.strictEqual(val, 'Teststraße 5', 'Eingabe landet im fokussierten Feld');
  } finally {
    await ctx.close();
  }
});
