'use strict';
// UI-Smoke-Test (headless Chromium via Playwright):
// Lädt die Renderer-UI mit window.api-Stub und prüft Grundfunktionen:
// Karte (Leaflet), Adressliste, Tabs, Settings, Marker.
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const { chromium } = require('playwright');
const { startStaticServer } = require('./staticServer');
const { stubCode } = require('./apiStub');

const ROOT = path.resolve(__dirname, '..', '..');
const RENDERER = path.join(ROOT, 'src', 'renderer');

const FIXTURE_ADDRESSES = {
  A: [
    { id: 1, set_name: 'A', ext_id: 'A1', street: 'Hauptstraße 3', plz: '12345', ort: 'Beispiel', lat: 51.01, lon: 10.01, geocode_status: 'confirmed' },
    { id: 2, set_name: 'A', ext_id: 'A2', street: 'Musterweg 2', plz: '54321', ort: 'Test', lat: null, lon: null, geocode_status: 'pending' },
  ],
  B: [
    { id: 3, set_name: 'B', ext_id: 'B1', street: 'Kundenallee 1', plz: '12345', ort: 'Beispiel', lat: 51.05, lon: 10.05, geocode_status: 'confirmed' },
  ],
  // hasGraph: true -> Erststart-Wizard öffnet sich in den Standard-Tests nicht.
  dataStatus: {
    bundeslaender: [], hasMaster: true, masterSize: 1048576, hasGraph: true,
    geoStreets: 10, geoHouseNumbers: 20,
    logPath: 'C:\\Aussendienst\\data\\geocode.log',
    counts: { a: 2, b: 1, aGeo: 2, bGeo: 1 },
  },
};

let server = null;
let browser = null;

test.before(async () => {
  server = await startStaticServer(RENDERER);
  // Voller Chromium-Build (neuer Headless-Modus) – unterstützt fill/type.
  browser = await chromium.launch({ headless: true, channel: 'chromium' });
});

test.after(async () => {
  if (browser) await browser.close();
  if (server) await server.close();
});

async function newPage(initialState) {
  const ctx = await browser.newContext({ viewport: { width: 1400, height: 900 } });
  await ctx.addInitScript(stubCode(initialState || FIXTURE_ADDRESSES));
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
  page.on('console', (m) => { if (m.type() === 'error') errors.push('console: ' + m.text()); });
  // Externe Requests (Kacheln etc.) abbrechen – Sandbox hat kein Internet.
  await page.route('**/*', (route) => {
    const u = route.request().url();
    if (u.startsWith('http://127.0.0.1:')) return route.continue();
    return route.abort();
  });
  await page.goto(`http://127.0.0.1:${server.port}/index.html`, { waitUntil: 'load' });
  await page.waitForTimeout(300);
  return { ctx, page, errors };
}

// v0.8.20: „Geocoden"-Button klicken. Wenn bereits Kodierungen vorhanden
// sind, erscheint der Überschreib-Dialog (v0.8.20) – Standard: „Nur offene
// geocodieren" wählen (choice: 'open' | 'all' | 'cancel').
async function clickGeocode(page, choice = 'open') {
  await page.click('#btn-geocode');
  const dlg = page.locator('#dlg-geo-overwrite[open]');
  if (await dlg.count()) {
    if (choice === 'open') await page.click('#geo-overwrite-open');
    else if (choice === 'all') await page.click('#geo-overwrite-all');
    else if (choice === 'cancel') await page.click('#geo-overwrite-cancel');
  }
}

// v0.8.20: „Standort anzeigen" = Klick auf den NAMED der Adresszeile
// (vorher: Zielscheibe [data-act=filter]). Klickt die .info der Zeile.
async function clickAddrInfo(page, nth = 0) {
  await page.locator('#addr-list .addr-item').nth(nth).locator('.info').click();
}

test('UI lädt: Leaflet-Karte, Topbar, Tabs', async () => {
  const { ctx, page, errors } = await newPage();
  assert.strictEqual(await page.locator('#map').count(), 1, 'Karten-Container vorhanden');
  assert.ok(await page.locator('.leaflet-container').count() >= 1, 'Leaflet initialisiert');
  assert.ok(await page.locator('.topbar').count() === 1, 'Topbar');
  assert.strictEqual(await page.locator('.tab').count(), 4, '4 Tabs');
  // Adressliste Set A gerendert.
  assert.strictEqual(await page.locator('#addr-list .addr-item').count(), 2, '2 A-Adressen');
  assert.ok(errors.filter((e) => !/tile\.openstreetmap|net::|Failed to load resource|ERR_/i.test(e)).length === 0,
    'keine JS-Fehler: ' + errors.join(' | '));
  await ctx.close();
});

// v0.8.19: Frameless-Fenster – die Topbar ist die eigene Titelleiste:
// ziehbar (app-region: drag) + Fenster-Buttons (Minimieren/Maximieren/
// Schließen) + Resize-Zonen an den Fensterrändern.
test('Titelleiste: frameless – Fenster-Buttons + Resize-Zonen (v0.8.19)', async () => {
  const { ctx, page, errors } = await newPage();
  // Topbar ist die Titelleiste (ziehbar).
  const region = await page.evaluate(() => document.querySelector('.topbar').style.getPropertyValue('app-region'));
  assert.strictEqual(region, 'drag', 'Topbar ziehbar (app-region: drag): ' + region);
  // Drei Fenster-Buttons vorhanden (Minimieren, Maximieren, Schließen).
  assert.strictEqual(await page.locator('.winbtns .winbtn').count(), 3, '3 Fenster-Buttons');
  assert.strictEqual(await page.locator('#win-min').count(), 1, 'Minimieren-Button');
  assert.strictEqual(await page.locator('#win-max').count(), 1, 'Maximieren-Button');
  assert.strictEqual(await page.locator('#win-close').count(), 1, 'Schließen-Button');
  // Buttons sind no-drag (klickbar, bewegen das Fenster nicht).
  const btnRegion = await page.evaluate(() => document.getElementById('win-close').style.getPropertyValue('app-region'));
  assert.strictEqual(btnRegion, 'no-drag', 'Buttons no-drag: ' + btnRegion);
  // Resize-Zonen an den Fensterrändern (frameless hat keinen nativen Rand).
  assert.strictEqual(await page.locator('.win-resize-zones .rz').count(), 8, '8 Resize-Zonen (4 Kanten + 4 Ecken)');
  const brCursor = await page.evaluate(() => getComputedStyle(document.querySelector('.rz-br')).cursor);
  assert.strictEqual(brCursor, 'se-resize', 'rechte untere Ecke resizierbar: ' + brCursor);
  // Kein JS-Fehler durch window-frame.js.
  assert.ok(errors.filter((e) => !/tile\.openstreetmap|net::|Failed to load resource|ERR_/i.test(e)).length === 0,
    'keine JS-Fehler: ' + errors.join(' | '));
  await ctx.close();
});

test('Robustheit: UI bleibt bedienbar, wenn Leaflet (L) fehlt', async () => {
  // Regression: Früher brachen die Top-Level-Aufrufe L.layerGroup() das
  // Skript ab, wenn Leaflet nicht geladen war -> ALLE Buttons tot.
  // Jetzt werden die Layer erst in initMap() erzeugt und ein Fehler dort
  // killt die Bedienung nicht.
  const ctx = await browser.newContext({ viewport: { width: 1400, height: 900 } });
  await ctx.addInitScript(stubCode(FIXTURE_ADDRESSES));
  // Leaflet bewusst entfernen, BEVOR app.js läuft.
  await ctx.addInitScript(() => { window.L = undefined; });
  const page = await ctx.newPage();
  await page.route('**/*', (route) => {
    const u = route.request().url();
    if (u.startsWith('http://127.0.0.1:')) return route.continue();
    return route.abort();
  });
  await page.goto(`http://127.0.0.1:${server.port}/index.html`, { waitUntil: 'load' });
  await page.waitForTimeout(400);
  // Tabs + Set-Umschaltung sind reine DOM-Logik und MÜSSEN funktionieren.
  await page.click('#setB');
  assert.ok(await page.locator('#setB.active').count() === 1, 'Set B wählbar trotz fehlendem Leaflet');
  await page.click('[data-tab="daten"]');
  assert.ok(await page.locator('#tab-daten.active').count() === 1, 'Tab-Wechsel funktioniert');
  await ctx.close();
});

test('Tab-Wechsel: Daten-Panel + Bundesländer-Liste', async () => {
  const { ctx, page, errors } = await newPage();
  await page.click('[data-tab="daten"]');
  assert.ok(await page.locator('#tab-daten.active').count() === 1, 'Daten-Tab aktiv');
  assert.ok(await page.locator('#bl-list label').count() >= 4, 'Bundesländer aufgelistet');
  await page.click('[data-tab="matrix"]');
  assert.ok(await page.locator('#tab-matrix.active').count() === 1, 'Matrix-Tab aktiv');
  assert.ok(await page.locator('#matrix-wrap .hint').count() === 1, 'Matrix-Platzhalter');
  await ctx.close();
});

test('Set-Umschaltung A/B + Adress-Dialog', async () => {
  const { ctx, page, errors } = await newPage();
  await page.click('#setB');
  assert.strictEqual(await page.locator('#addr-list .addr-item').count(), 1, '1 B-Adresse');
  assert.ok(await page.locator('#setB.active').count() === 1, 'Set B aktiv');
  // Adresse anlegen.
  await page.click('#btn-add');
  assert.ok(await page.locator('#dlg-addr[open]').count() === 1, 'Dialog offen');
  await page.fill('#f-ext_id', 'B9');
  await page.fill('#f-street', 'Neue Straße 5');
  await page.fill('#f-plz', '12345');
  await page.fill('#f-ort', 'Beispiel');
  await page.click('#dlg-addr-save');
  await page.waitForSelector('#dlg-addr:not([open])', { timeout: 5000 }).catch(() => {});
  // v1.0.0-rc7: Auf den Re-Render warten (der Dialog schließt VOR
  // refreshAddresses() – sofortiges Zählen ist ein Race, das auf
  // langsameren CI-Runnern fehlschlug: "1 !== 2").
  // v1.0.0-rc10: waitForFunction-Signatur korrigiert – Optionen gehören
  // als DRITTES Argument (das zweite ist `arg`); sonst greift der
  // 30-s-Default und der Test hängt auf langsamen Runnern.
  await page.waitForFunction(
    () => document.querySelectorAll('#addr-list .addr-item').length === 2,
    undefined, { timeout: 10000 });
  assert.strictEqual(await page.locator('#addr-list .addr-item').count(), 2, 'B-Adresse angelegt');
  await ctx.close();
});

test('Geocoding-Button: Statuswechsel + Marker', async () => {
  const { ctx, page } = await newPage();
  // A2 ist pending -> nach Geocoding confirmed.
  await clickGeocode(page);
  await page.waitForTimeout(300);
  const dots = await page.locator('#addr-list .dot').evaluateAll((els) => els.map((e) => e.className));
  assert.ok(dots.every((c) => c.includes('ok')), 'alle A-Adressen geocodet: ' + dots.join(','));
  // Marker auf der Karte (A: 2, B: 1).
  assert.strictEqual(await page.locator('#map .marker-a').count(), 2, '2 A-Marker');
  assert.strictEqual(await page.locator('#map .marker-b').count(), 1, '1 B-Marker');
  await ctx.close();
});

// v0.8.23: Geocoding-Fortschritt. Während des Laufs zeigt die UI einen
// Fortschrittsbalken + Text ("Geocoding A: …/… Adressen") und sperrt den
// Button. Nach dem Lauf wird beides ausgeblendet und der Button freigegeben.
test('Geocoding-Fortschritt: Balken + Text + Button-Sperre (v0.8.23)', async () => {
  const { ctx, page } = await newPage();
  // Fortschritt-Listener registrieren (spiegelt initAddressPanel).
  await page.evaluate(() => {
    window.__geoEvents = [];
    window.api.onGeoProgress((p) => window.__geoEvents.push(p));
  });
  // A2 ist pending -> Geocoding läuft.
  await page.click('#btn-geocode');
  // Überschreib-Dialog (A1 ist confirmed) -> "Nur offene".
  const dlg = page.locator('#dlg-geo-overwrite[open]');
  if (await dlg.count()) await page.click('#geo-overwrite-open');
  // Fortschritt-Event kommt an (Stub emittiert am Ende des Laufs).
  await page.waitForFunction(() => (window.__geoEvents || []).length > 0, null, { timeout: 5000 });
  const events = await page.evaluate(() => window.__geoEvents);
  assert.ok(events.some((e) => e.set === 'A' && e.total === 2), 'A-Fortschritt (total 2): ' + JSON.stringify(events));
  assert.ok(events.some((e) => e.set === 'B' && e.total === 1), 'B-Fortschritt (total 1)');
  // Nach dem Lauf: Fortschritt ausgeblendet, Button wieder aktiv.
  await page.waitForTimeout(300);
  assert.ok(await page.locator('#geo-progress').evaluate((el) => el.classList.contains('hidden')), 'Balken ausgeblendet');
  assert.strictEqual(await page.locator('#btn-geocode').isDisabled(), false, 'Button wieder aktiv');
  assert.ok((await page.locator('#btn-geocode').textContent()).includes('Geocoden'), 'Button-Text wiederhergestellt');
  await ctx.close();
});

test('Geocoding-Mehrfachauswahl: Kartenausschnitt + strukturierte Liste', async () => {
  const state = {
    A: [
      { id: 1, set_name: 'A', ext_id: 'A1', street: 'Hauptstraße 1', plz: '07667', ort: 'Georgenthal', lat: null, lon: null, geocode_status: 'pending' },
    ],
    B: [],
    geocodeMultiple: [{
      addressId: 1,
      results: [
        { street: 'Hauptstraße', number: '1', plz: '07667', ort: 'Georgenthal', lat: 50.83, lon: 10.66 },
        { street: 'Hauptstraße', number: '1a', plz: '07667', ort: 'Georgenthal', lat: 50.831, lon: 10.661, interpolated: true },
      ],
    }],
    dataStatus: { ...FIXTURE_ADDRESSES.dataStatus, area: { south: 50.8, west: 10.6, north: 50.9, east: 10.7 } },
  };
  const { ctx, page } = await newPage(state);
  await clickGeocode(page);
  await page.waitForSelector('#dlg-geo[open]', { timeout: 5000 });
  // Mini-Karte mit nummerierten Kandidaten-Markern.
  await page.waitForFunction(() =>
    document.getElementById('dlg-geo-map').classList.contains('leaflet-container'), { timeout: 5000 });
  const pins = await page.locator('#dlg-geo-map .geo-pin').allTextContents();
  assert.deepStrictEqual(pins, ['1', '2'], 'nummerierte Marker auf der Karte');
  // Strukturierte Liste OHNE Roh-Koordinaten.
  const items = await page.locator('#dlg-geo-opts .geo-opt').allTextContents();
  assert.strictEqual(items.length, 2, 'zwei Kandidaten in der Liste');
  assert.ok(!items.some((t) => /\d{2}\.\d{3,},\s*\d{1,2}\.\d{3,}/.test(t)),
    'keine Roh-Koordinaten in der Liste');
  assert.ok(items[0].includes('Hauptstraße 1') && items[0].includes('07667 Georgenthal'),
    'strukturiert (Straße + PLZ/Ort): ' + items[0]);
  // Zweiten Kandidaten wählen -> bestätigt (interpoliert).
  await page.locator('#dlg-geo-opts .geo-opt').nth(1).click();
  await page.waitForFunction(() => !document.getElementById('dlg-geo').open, { timeout: 5000 });
  const a = await page.evaluate(() => window.__stub.addresses.A.find((x) => x.id === 1));
  assert.strictEqual(a.geocode_status, 'interpolated', 'gewählter Kandidat bestätigt');
  assert.ok(Math.abs(a.lat - 50.831) < 1e-9, 'Koordinaten des gewählten Kandidaten');
  // Mini-Karte nach der Auswahl aufgeräumt.
  const mapClean = await page.evaluate(() => {
    const m = document.getElementById('dlg-geo-map');
    return m.querySelectorAll('.leaflet-pane').length === 0 &&
      m.querySelectorAll('.geo-pin').length === 0;
  });
  assert.ok(mapClean, 'Mini-Karte nach Auswahl aufgeräumt');
  await ctx.close();
});

// v1.0.0-rc6 (Issue #6): Alle Kandidaten auf IDENTISCHEN Koordinaten
// (gleiche Hausnummer, mehrere OSM-Knoten im selben Gebäude). Bisher:
// fitBounds mit flächengleichen Bounds -> "Attempted to load an infinite
// number of tiles" (unhandled Promise). Jetzt: setView statt fitBounds,
// Karte in try/catch — kein Crash, Auswahl funktioniert.
test('Geocoding-Mehrfachauswahl: identische Koordinaten -> kein Tile-Crash (v1.0.0-rc6)', async () => {
  const state = {
    A: [
      { id: 1, set_name: 'A', ext_id: 'A1', street: 'Hauptstraße 1', plz: '07667', ort: 'Georgenthal', lat: null, lon: null, geocode_status: 'pending' },
    ],
    B: [],
    geocodeMultiple: [{
      addressId: 1,
      results: [
        { street: 'Hauptstraße', number: '1', plz: '07667', ort: 'Georgenthal', lat: 50.83, lon: 10.66 },
        { street: 'Hauptstraße', number: '1', plz: '07667', ort: 'Georgenthal', lat: 50.83, lon: 10.66 },
        { street: 'Hauptstraße', number: '1', plz: '07667', ort: 'Georgenthal', lat: 50.83, lon: 10.66 },
      ],
    }],
    dataStatus: { ...FIXTURE_ADDRESSES.dataStatus, area: { south: 50.8, west: 10.6, north: 50.9, east: 10.7 } },
  };
  const { ctx, page, errors } = await newPage(state);
  await clickGeocode(page);
  await page.waitForSelector('#dlg-geo[open]', { timeout: 5000 });
  await page.waitForTimeout(400); // Karte + Tiles laden lassen.
  const tileErrors = errors.filter((e) => /infinite number of tiles/i.test(e));
  assert.strictEqual(tileErrors.length, 0, 'kein "infinite number of tiles"-Crash: ' + tileErrors.join(' | '));
  // Alle 3 Kandidaten in der Liste, Auswahl funktioniert.
  const items = await page.locator('#dlg-geo-opts .geo-opt').count();
  assert.strictEqual(items, 3, 'drei Kandidaten in der Liste');
  await page.locator('#dlg-geo-opts .geo-opt').nth(1).click();
  await page.waitForFunction(() => !document.getElementById('dlg-geo').open, { timeout: 5000 });
  const a = await page.evaluate(() => window.__stub.addresses.A.find((x) => x.id === 1));
  assert.strictEqual(a.geocode_status, 'confirmed', 'gewählter Kandidat bestätigt');
  await ctx.close();
});

// v1.0.0-rc6 (Issue #6): Kandidat mit ungültigen Koordinaten (null) wird
// ausgeblendet (sonst: NaN-Center -> Leaflet-Crash). Hinweis im Fragetext.
test('Geocoding-Mehrfachauswahl: ungültige Koordinaten werden ausgeblendet (v1.0.0-rc6)', async () => {
  const state = {
    A: [
      { id: 1, set_name: 'A', ext_id: 'A1', street: 'Hauptstraße 1', plz: '07667', ort: 'Georgenthal', lat: null, lon: null, geocode_status: 'pending' },
    ],
    B: [],
    geocodeMultiple: [{
      addressId: 1,
      results: [
        { street: 'Hauptstraße', number: '1', plz: '07667', ort: 'Georgenthal', lat: 50.83, lon: 10.66 },
        { street: 'Hauptstraße', number: '1a', plz: '07667', ort: 'Georgenthal', lat: null, lon: null },
      ],
    }],
    dataStatus: { ...FIXTURE_ADDRESSES.dataStatus, area: { south: 50.8, west: 10.6, north: 50.9, east: 10.7 } },
  };
  const { ctx, page, errors } = await newPage(state);
  await clickGeocode(page);
  await page.waitForSelector('#dlg-geo[open]', { timeout: 5000 });
  // Nur 1 gültiger Kandidat in der Liste (der mit null-Koordinaten ist weg).
  const items = await page.locator('#dlg-geo-opts .geo-opt').count();
  assert.strictEqual(items, 1, 'nur gültiger Kandidat in der Liste');
  // Hinweis, dass ein Kandidat ausgeblendet wurde.
  const q = await page.textContent('#dlg-geo-q');
  assert.ok(q.includes('ohne gültige Koordinaten ausgeblendet'), 'Hinweis im Fragetext: ' + q);
  const tileErrors = errors.filter((e) => /infinite number of tiles/i.test(e));
  assert.strictEqual(tileErrors.length, 0, 'kein Tile-Crash: ' + tileErrors.join(' | '));
  // Auswahl des gültigen Kandidaten funktioniert.
  await page.locator('#dlg-geo-opts .geo-opt').nth(0).click();
  await page.waitForFunction(() => !document.getElementById('dlg-geo').open, { timeout: 5000 });
  const a = await page.evaluate(() => window.__stub.addresses.A.find((x) => x.id === 1));
  assert.strictEqual(a.geocode_status, 'confirmed', 'gültiger Kandidat bestätigt');
  await ctx.close();
});

test('Adress-Filter: parallele Strecken + km/Zeit-Labels', async () => {
  const { ctx, page } = await newPage();
  // A1 (geocodet) filtern → 1 Strecke zu B1 (parallel via calcRoutes).
  await clickAddrInfo(page);
  await page.waitForSelector('#filter-info:not(.hidden)', { timeout: 5000 });
  await page.waitForFunction(() => {
    const el = document.getElementById('filter-info');
    return el && !el.textContent.includes('…');
  }, { timeout: 5000 });
  const info = await page.textContent('#filter-info');
  assert.ok(info.includes('1 Routen'), 'Filter-Info: ' + info);
  assert.ok(info.includes('km'), 'Summe in km: ' + info);
  // Routen-Label (km + min) an der Zielposition.
  assert.strictEqual(await page.locator('#map .route-label').count(), 1, '1 Routen-Label');
  const label = await page.locator('#map .route-label').first().textContent();
  assert.ok(label.includes('km') && label.includes('min'), 'Label: ' + label);
  await ctx.close();
});

test('Adress-Filter: nicht erreichbare Ziele werden übersprungen', async () => {
  const state = { ...FIXTURE_ADDRESSES, routeFailIndices: [0] };
  const { ctx, page } = await newPage(state);
  await clickAddrInfo(page);
  await page.waitForSelector('#filter-info:not(.hidden)', { timeout: 5000 });
  await page.waitForFunction(() => {
    const el = document.getElementById('filter-info');
    return el && !el.textContent.includes('…');
  }, { timeout: 5000 });
  const info = await page.textContent('#filter-info');
  assert.ok(info.includes('0 Routen'), 'fehlgeschlagene Route gezählt: ' + info);
  assert.strictEqual(await page.locator('#map .route-label').count(), 0, 'kein Label');
  await ctx.close();
});

test('Matrix: Berechnen + Tabelle + Export', async () => {
  const { ctx, page } = await newPage();
  await page.click('[data-tab="matrix"]');
  await page.click('#btn-matrix-calc');
  await page.waitForSelector('#matrix-wrap table', { timeout: 5000 });
  // Tabelle: 2 A-Zeilen (nur geocodete? A2 ist pending -> 1 Zeile), 1 B-Spalte.
  const rows = await page.locator('#matrix-wrap table tr').count();
  assert.ok(rows >= 2, 'Matrix-Tabelle mit Kopf + Zeilen: ' + rows);
  await page.click('#btn-matrix-export');
  await page.waitForTimeout(200);
  await ctx.close();
});

test('Einstellungen: laden + speichern', async () => {
  const { ctx, page } = await newPage();
  await page.click('[data-tab="einstellungen"]');
  assert.strictEqual(await page.inputValue('#set-tileUrl'), 'https://tile.openstreetmap.org/{z}/{x}/{y}.png');
  await page.fill('#set-ghPort', '9999');
  await page.click('#btn-save-settings');
  await page.waitForTimeout(200);
  const port = await page.evaluate(() => window.__stub.settings.ghPort);
  assert.strictEqual(port, '9999', 'Port gespeichert');
  await ctx.close();
});

// v0.8.18: „Standard wiederherstellen" setzt ALLE nutzerseitig anpassbaren
// Einstellungen (Kartenkacheln, Geofabrik, Port, Update-Intervall) auf die
// Standardwerte zurück. Zusätzlich: Felder liegen unter ihrem Titel
// (set-group/set-title) und sind editierbar.
test('Einstellungen: Standard wiederherstellen + Struktur (v0.8.18)', async () => {
  const state = {
    settings: {
      tileUrl: 'https://mein-tile-server.example/{z}/{x}/{y}.png',
      geofabrikUrl: 'https://meine-geofabrik.example',
      ghPort: 9999,
      updateIntervalDays: 30,
      // v1.0.0-rc2 (Issue #1): Proxy anpassen (Reset muss ihn leeren).
      proxyUrl: 'http://alter-proxy.example:3128',
    },
  };
  const { ctx, page } = await newPage(state);
  await page.click('[data-tab="einstellungen"]');
  // Angepasste Werte sind geladen (Felder editierbar = normale Inputs).
  assert.strictEqual(await page.inputValue('#set-tileUrl'), 'https://mein-tile-server.example/{z}/{x}/{y}.png');
  assert.strictEqual(await page.inputValue('#set-ghPort'), '9999');
  // v1.0.0-rc2: Proxy-Feld geladen.
  assert.strictEqual(await page.inputValue('#set-proxyUrl'), 'http://alter-proxy.example:3128');
  // Struktur: 5 Gruppen mit Titel über dem Feld.
  assert.strictEqual(await page.locator('#tab-einstellungen .set-group').count(), 5, '5 Einstellungen-Gruppen');
  assert.strictEqual(await page.locator('#tab-einstellungen .set-title').count(), 5, '5 Titel');
  // Reset-Button vorhanden.
  assert.strictEqual(await page.locator('#btn-reset-settings').count(), 1, 'Reset-Button sichtbar');
  // Reset klicken -> alle 5 Werte zurück auf Standard.
  await page.click('#btn-reset-settings');
  await page.waitForTimeout(200);
  const s = await page.evaluate(() => window.__stub.settings);
  assert.strictEqual(s.tileUrl, 'https://tile.openstreetmap.org/{z}/{x}/{y}.png', 'tileUrl zurückgesetzt');
  assert.strictEqual(s.geofabrikUrl, 'https://download.geofabrik.de', 'geofabrikUrl zurückgesetzt');
  assert.strictEqual(s.proxyUrl, '', 'proxyUrl zurückgesetzt (leer = Direktverbindung)');
  assert.strictEqual(s.ghPort, 8990, 'ghPort zurückgesetzt');
  assert.strictEqual(s.updateIntervalDays, 30, 'updateIntervalDays zurückgesetzt (v0.8.20: 30 Tage)');
  // Die Felder zeigen die Standardwerte.
  assert.strictEqual(await page.inputValue('#set-tileUrl'), 'https://tile.openstreetmap.org/{z}/{x}/{y}.png');
  assert.strictEqual(await page.inputValue('#set-ghPort'), '8990');
  assert.strictEqual(await page.inputValue('#set-proxyUrl'), '', 'Proxy-Feld leer nach Reset');
  await ctx.close();
});

test('Daten-Update: Status + Update-Button', async () => {
  const state = { ...FIXTURE_ADDRESSES };
  const { ctx, page } = await newPage(state);
  await page.click('[data-tab="daten"]');
  await page.waitForSelector('#update-status:not(:empty)', { timeout: 5000 });
  // Noch nie aktualisiert -> fällig.
  const status = await page.textContent('#update-status');
  assert.ok(status.includes('fällig'), 'Status fällig: ' + status);
  // Update ausführen (Bestätigungs-Dialog akzeptieren).
  await page.click('#btn-update');
  await page.click('#dlg-confirm-ok');
  await page.waitForTimeout(400);
  const st = await page.evaluate(() => ({
    last: window.__stub.lastDataUpdate,
    routing: window.__stub.routingStatus.running,
  }));
  assert.ok(st.last, 'Zeitstempel gesetzt');
  assert.strictEqual(st.routing, true, 'Routing neu gestartet');
  const status2 = await page.textContent('#update-status');
  assert.ok(status2.includes('aktuell'), 'Status aktuell: ' + status2);
  await ctx.close();
});

test('Kachel-Cache: Anzeige + leeren', async () => {
  const { ctx, page } = await newPage();
  await page.click('[data-tab="daten"]');
  // Kacheln werden per createTile geladen → Cache wächst.
  await page.waitForTimeout(400);
  const stats = await page.evaluate(() => window.__stub.api.tileStats());
  assert.ok(stats.count > 0, 'Kacheln gecacht: ' + stats.count);
  // Statuszeile im Daten-Panel.
  await page.waitForSelector('#data-status:has-text("Kachel-Cache")', { timeout: 5000 });
  const status = await page.textContent('#data-status');
  assert.ok(status.includes('Kacheln'), 'Status: ' + status);
  // Cache leeren (Bestätigungs-Dialog akzeptieren).
  await page.click('#btn-clear-tiles');
  await page.click('#dlg-confirm-ok');
  await page.waitForTimeout(300);
  const after = await page.evaluate(() => window.__stub.api.tileStats());
  assert.strictEqual(after.count, 0, 'Cache geleert');
  await ctx.close();
});

test('Karte: maxBounds + Tile-Begrenzung auf geladene Daten-Fläche', async () => {
  // Daten-Fläche: kleines Gebiet um (51.05, 10.05) – wie ein geladenes Bundesland.
  const state = {
    ...FIXTURE_ADDRESSES,
    dataStatus: {
      ...FIXTURE_ADDRESSES.dataStatus,
      area: { south: 51.0, west: 10.0, north: 51.1, east: 10.1 },
    },
  };
  const { ctx, page } = await newPage(state);
  await page.waitForTimeout(400);
  // maxBounds ist gesetzt (Karte darf nicht über die geladene Fläche hinaus).
  // Leaflet speichert die Bounds in options.maxBounds (keine öffentliche
  // getMaxBounds()); Center/Zoom zeigen, dass fitBounds greift.
  const bounds = await page.evaluate(() => {
    const b = window.__map.options.maxBounds;
    return b ? { s: b.getSouth(), w: b.getWest(), n: b.getNorth(), e: b.getEast() } : null;
  });
  assert.ok(bounds, 'maxBounds gesetzt');
  // Puffer 0.05: Bounds liegen außerhalb der Daten-Fläche.
  assert.ok(bounds.s <= 51.0 + 1e-9, 'south mit Puffer: ' + bounds.s);
  assert.ok(bounds.n >= 51.1 - 1e-9, 'north mit Puffer: ' + bounds.n);
  // Tile-Begrenzung: Kacheln außerhalb der Fläche werden NICHT angefordert.
  // (Karte ist auf die Fläche gefittet -> alle geladenen Kacheln liegen drin.)
  const calls = await page.evaluate(() => window.__stub.tileCalls || []);
  assert.ok(calls.length > 0, 'Kacheln angefordert: ' + calls.length);
  // Alle angeforderten Kacheln müssen die Daten-Fläche (mit Puffer) berühren.
  const inArea = calls.every((c) => {
    const n = Math.pow(2, c.z);
    const west = (c.x / n) * 360 - 180;
    const east = ((c.x + 1) / n) * 360 - 180;
    const latFromY = (yy) => (180 / Math.PI) * Math.atan(Math.sinh(Math.PI * (1 - (2 * yy) / n)));
    const north = latFromY(c.y), south = latFromY(c.y + 1);
    return !(east < 10.0 - 0.05 || west > 10.1 + 0.05 || north < 51.0 - 0.05 || south > 51.1 + 0.05);
  });
  assert.ok(inArea, 'alle Kacheln innerhalb der Daten-Fläche: ' + JSON.stringify(calls.slice(0, 3)));

  // Online/Offline-Schalter (Punkt 3): Default = Offline (checked).
  assert.strictEqual(await page.isChecked('#chk-offline'), true, 'Offline-Modus aktiv (Default)');
  // Online: maxBounds wird aufgehoben, Kacheln außerhalb der Fläche erlaubt.
  // (Der Schalter ist ein Switch – per Label-Klick umschalten.)
  await page.click('.offline-toggle');
  await page.waitForTimeout(200);
  assert.strictEqual(await page.isChecked('#chk-offline'), false, 'per Klick auf Online umgeschaltet');
  assert.strictEqual(await page.evaluate(() => window.__map.options.maxBounds), null,
    'maxBounds im Online-Modus aufgehoben');
  await page.evaluate(() => window.__map.setView([52.5, 13.4], 6));
  await page.waitForTimeout(400);
  const callsOn = await page.evaluate(() => window.__stub.tileCalls || []);
  const hasOutside = callsOn.some((c) => {
    const n = Math.pow(2, c.z);
    const west = (c.x / n) * 360 - 180;
    const east = ((c.x + 1) / n) * 360 - 180;
    const latFromY = (yy) => (180 / Math.PI) * Math.atan(Math.sinh(Math.PI * (1 - (2 * yy) / n)));
    const north = latFromY(c.y), south = latFromY(c.y + 1);
    return east < 10.0 - 0.05 || west > 10.1 + 0.05 || north < 51.0 - 0.05 || south > 51.1 + 0.05;
  });
  assert.ok(hasOutside, 'im Online-Modus werden Kacheln außerhalb der Fläche geladen');
  // Zurück auf Offline: maxBounds greift wieder.
  await page.click('.offline-toggle');
  await page.waitForTimeout(200);
  assert.strictEqual(await page.isChecked('#chk-offline'), true, 'wieder auf Offline umgeschaltet');
  assert.ok(await page.evaluate(() => window.__map.options.maxBounds),
    'maxBounds nach Umschalten auf Offline wieder gesetzt');
  // Position (Punkt 3): gleicher unterer Bereich, Toggle LINKS neben dem
  // Diagnose-Button, ohne Überlappung. (Alle Kanten von links gemessen.)
  const pos = await page.evaluate(() => {
    const t = document.querySelector('.offline-toggle').getBoundingClientRect();
    const d = document.getElementById('diag-btn').getBoundingClientRect();
    return {
      toggleRightEdge: t.right, // rechte Kante des Toggles (von links)
      diagLeftEdge: d.left,     // linke Kante des Diagnose-Buttons (von links)
      toggleBottom: Math.round(innerHeight - t.bottom),
      diagBottom: Math.round(innerHeight - d.bottom),
      overlaps: !(t.bottom <= d.top + 0.5 || t.top >= d.bottom - 0.5 ||
                  t.right <= d.left + 0.5 || t.left >= d.right - 0.5),
    };
  });
  assert.ok(!pos.overlaps, 'keine Überlappung mit dem Diagnose-Button');
  assert.ok(pos.toggleRightEdge < pos.diagLeftEdge,
    'Toggle sitzt links neben dem Diagnose-Button (toggle.rechts=' + pos.toggleRightEdge +
    ' < diag.links=' + pos.diagLeftEdge + ')');
  assert.ok(Math.abs(pos.toggleBottom - pos.diagBottom) < 10, 'beide in derselben unteren Zeile');
  // Schalter-Optik: echter Switch (Slider vorhanden), nicht mehr Checkbox-Label.
  const switchOk = await page.evaluate(() =>
    !!document.querySelector('.offline-toggle .switch input') &&
    !!document.querySelector('.offline-toggle .slider') &&
    document.querySelector('.offline-toggle').textContent.includes('Offline Karten'));
  assert.ok(switchOk, '„Offline Karten" ist ein Schieberegler');
  await ctx.close();
});

test('Karte: Hinweis bei Adressen ohne Koordinaten (nicht geocodet)', async () => {
  // A2 ist pending (lat: null) -> Hinweis erscheint, solange A2 nicht geocodet ist.
  const { ctx, page } = await newPage();
  await page.waitForTimeout(300);
  // Vor dem Geocoding: A2 ohne Koordinaten -> Hinweis sichtbar.
  const hintVisible = await page.evaluate(() =>
    !document.getElementById('map-hint').classList.contains('hidden'));
  assert.ok(hintVisible, 'Hinweis bei nicht geocodeter Adresse sichtbar');
  const hint = await page.textContent('#map-hint');
  assert.ok(hint.includes('ohne Koordinaten'), 'Hinweistext: ' + hint);
  // Nach dem Geocoding: A2 hat Koordinaten -> Hinweis verschwindet.
  await clickGeocode(page);
  await page.waitForTimeout(300);
  const hintGone = await page.evaluate(() =>
    document.getElementById('map-hint').classList.contains('hidden'));
  assert.ok(hintGone, 'Hinweis nach Geocoding verschwunden');
  await ctx.close();
});

// v0.8.3: Geocoding-Fehler-UX. (1) Leerer Index -> Toast sagt "Index ist
// LEER, neu bauen" (der neue Filter wirkt erst beim Rebuild). (2) Index mit
// Straßen, aber Adresse nicht gefunden -> Toast zeigt den Grund pro Adresse.
test('Geocoding: leeres Index -> Rebuild-Hinweis, sonst Grund (v0.8.3)', async () => {
  // Fall 1: Index leer (geoStreets: 0), eine Adresse bleibt offen.
  const stateEmpty = {
    A: [
      { id: 1, set_name: 'A', ext_id: 'A1', street: 'Hauptstraße 3', plz: '12345', ort: 'Beispiel', lat: null, lon: null, geocode_status: 'pending' },
    ],
    B: [],
    geocodePending: 1,
    dataStatus: {
      bundeslaender: ['thueringen'], hasMaster: true, masterSize: 1048576, hasGraph: true,
      geoStreets: 0, geoHouseNumbers: 0,
      area: { south: 50.4, west: 9.8, north: 51.3, east: 11.6 },
      counts: { a: 1, b: 0, aGeo: 0, bGeo: 0 },
    },
  };
  const { ctx, page } = await newPage(stateEmpty);
  // Der Geocoding-Toast wird kurz darauf vom Bundesland-Toast überschrieben –
  // per MutationObserver den Geocoding-Toast-Text festhalten.
  await page.evaluate(() => {
    window.__geoToast = null;
    const t = document.getElementById('toast');
    new MutationObserver(() => {
      const txt = t.textContent || '';
      if (/Geocoding:/.test(txt)) window.__geoToast = txt;
    }).observe(t, { childList: true, characterData: true, subtree: true });
  });
  await clickGeocode(page);
  await page.waitForFunction(() => window.__geoToast, { timeout: 5000 });
  let toast = await page.evaluate(() => window.__geoToast);
  assert.ok(/Index ist LEER/i.test(toast), 'leerer Index -> Rebuild-Hinweis: ' + toast);
  // v0.8.21: Hinweis verweist auf „Daten aktualisieren" (der manuelle
  // „Geocoding-Index bauen"-Button wurde entfernt, Index läuft automatisch).
  assert.ok(/Daten aktualisieren/i.test(toast), 'Hinweis "Daten aktualisieren": ' + toast);
  await ctx.close();

  // Fall 2: Index mit Straßen (geoStreets > 0), Adresse nicht gefunden.
  const stateFound = {
    A: [
      { id: 1, set_name: 'A', ext_id: 'A1', street: 'Hauptstraße 3', plz: '12345', ort: 'Beispiel', lat: null, lon: null, geocode_status: 'pending' },
    ],
    B: [],
    geocodePending: 1,
    dataStatus: {
      bundeslaender: ['thueringen'], hasMaster: true, masterSize: 1048576, hasGraph: true,
      geoStreets: 120, geoHouseNumbers: 300,
      area: { south: 50.4, west: 9.8, north: 51.3, east: 11.6 },
      counts: { a: 1, b: 0, aGeo: 0, bGeo: 0 },
    },
  };
  const c2 = await newPage(stateFound);
  await c2.page.evaluate(() => {
    window.__geoToast = null;
    const t = document.getElementById('toast');
    new MutationObserver(() => {
      const txt = t.textContent || '';
      if (/Geocoding:/.test(txt)) window.__geoToast = txt;
    }).observe(t, { childList: true, characterData: true, subtree: true });
  });
  await clickGeocode(c2.page);
  await c2.page.waitForFunction(() => window.__geoToast, { timeout: 5000 });
  toast = await c2.page.evaluate(() => window.__geoToast);
  assert.ok(/Straße nicht in OSM-Daten/i.test(toast), 'Grund pro Adresse: ' + toast);
  assert.ok(!/Index ist LEER/i.test(toast), 'kein "Index leer" (Index hat Straßen)');
  await c2.ctx.close();
});

// v0.8.17: "Geocoden" geocodiert BEIDE Sets (A + B), bevor die Anzahl der
// offenen Adressen gezählt wird. Bisher: nur das aktive Set wurde
// geocodet, aber die Meldung zählte ALLE offenen Adressen aus A+B ->
// das andere Set wurde als "noch nicht geocodet" gezählt, obwohl der
// Lauf darüber noch gar nicht gelaufen war.
test('Geocoden: beide Sets (A+B) werden geocodiert, bevor gezählt wird (v0.8.17)', async () => {
  const state = {
    A: [
      // A1 ist bereits geocodet (hat Koordinaten) -> wird übersprungen.
      { id: 1, set_name: 'A', ext_id: 'A1', street: 'Hauptstraße 1', plz: '99084', ort: 'Erfurt', lat: 50.98, lon: 11.03, geocode_status: 'confirmed' },
      { id: 2, set_name: 'A', ext_id: 'A2', street: 'Bahnhofstraße 3', plz: '06628', ort: 'Bad Kösen', lat: null, lon: null, geocode_status: 'pending' },
    ],
    B: [
      { id: 3, set_name: 'B', ext_id: 'B1', street: 'Musterweg 2', plz: '99084', ort: 'Erfurt', lat: null, lon: null, geocode_status: 'pending' },
    ],
    // NUR Set A: 1 Adresse bleibt offen (A2, Bad Kösen). Set B wird
    // vollständig geocodiert (B1 bekommt Koordinaten).
    geocodePendingSets: { A: 1, B: 0 },
    blPlan: {
      suggest: [
        { slug: 'sachsen-anhalt', name: 'Sachsen-Anhalt', count: 1, addrs: ['Bahnhofstraße 3'] },
      ],
      nohelp: [],
    },
    dataStatus: {
      bundeslaender: ['thueringen'], hasMaster: true, masterSize: 1048576, hasGraph: true,
      geoStreets: 100, geoHouseNumbers: 200,
      area: { south: 50.4, west: 9.8, north: 51.3, east: 11.6 },
      counts: { a: 2, b: 1, aGeo: 0, bGeo: 0 },
    },
  };
  const { ctx, page } = await newPage(state);
  await clickGeocode(page);
  // Beide Sets geocodiert: B1 hat jetzt Koordinaten (wäre beim alten
  // Verhalten – nur Set A – immer noch null).
  await page.waitForFunction(() => {
    const b = window.__stub.addresses.B[0];
    return b && b.lat != null && b.geocode_status === 'confirmed';
  }, { timeout: 5000 });
  const b1 = await page.evaluate(() => window.__stub.addresses.B[0]);
  assert.ok(b1.lat != null, 'Set B wurde geocodiert (B1 hat Koordinaten)');
  // A2 (Bad Kösen) bleibt offen (geocodePendingSets.A = 1).
  const a2 = await page.evaluate(() => window.__stub.addresses.A.find((a) => a.id === 2));
  assert.strictEqual(a2.geocode_status, 'pending', 'A2 bleibt offen (Bad Kösen)');
  // Der Zähler zeigt NUR die tatsächlich offenen Adressen (1 = A2), nicht
  // alle aus A+B (3). Das ist der Kern des Fixes: erst geocodieren, dann
  // zählen.
  await page.waitForSelector('#dlg-bl-offer[open]', { timeout: 5000 });
  const count = await page.textContent('#bl-offer-count');
  assert.strictEqual(count, '1', 'Zähler = 1 (nur A2 offen), nicht 3 (alle A+B)');
  const detail = await page.textContent('#bl-offer-count-detail');
  assert.ok(detail.includes('Set A: 1'), 'Aufschlüsselung nennt Set A: ' + detail);
  assert.ok(!detail.includes('Set B'), 'Set B wird NICHT gezählt (vollständig geocodet): ' + detail);
  await ctx.close();
});

test('Bundesland: Button (Daten-Tab) zeigt Kandidaten, Apply lädt nach (v0.8.4)', async () => {
  const state = {
    ...FIXTURE_ADDRESSES,
    blPlan: {
      suggest: [
        { slug: 'bayern', name: 'Bayern', count: 2, addrs: ['Hauptstraße 3', 'Musterweg 2'] },
        { slug: 'berlin', name: 'Berlin', count: 1, addrs: ['Kundenallee 1'] },
      ],
      nohelp: [],
    },
  };
  const { ctx, page } = await newPage(state);
  await page.click('[data-tab="daten"]');
  await page.click('#btn-saum');
  await page.waitForSelector('#dlg-bl-offer[open]', { timeout: 5000 });
  assert.strictEqual(await page.locator('#bl-offer-list .bl-offer-item').count(), 2, 'zwei Kandidaten');
  const first = await page.locator('#bl-offer-list .bl-offer-item .rname').first().textContent();
  assert.ok(first.includes('Bayern'), 'erster Kandidat: ' + first);
  // Apply.
  await page.click('#bl-offer-apply');
  await page.waitForFunction(() => !document.getElementById('dlg-bl-offer').open, { timeout: 5000 });
  const master = await page.evaluate(() => window.__stub.dataStatus.hasMaster);
  assert.strictEqual(master, true, 'Master nach Apply aktualisiert');
  const bls = await page.evaluate(() => window.__stub.dataStatus.bundeslaender);
  assert.ok(bls.includes('bayern') && bls.includes('berlin'), 'Slugs gemerkt: ' + bls.join(','));
  await ctx.close();
});

test('Bundesland: Button, nichts nachladbar -> kein Dialog, Info-Toast (v0.8.4)', async () => {
  // A2 ist offen, aber alle Bundesländer sind geladen -> kein Vorschlag.
  const state = { ...FIXTURE_ADDRESSES, blPlan: { suggest: [], nohelp: [] } };
  const { ctx, page } = await newPage(state);
  await page.click('[data-tab="daten"]');
  await page.click('#btn-saum');
  await page.waitForTimeout(300);
  assert.strictEqual(await page.locator('#dlg-bl-offer[open]').count(), 0, 'kein Dialog');
  const toast = await page.textContent('#toast');
  assert.ok(toast.includes('bereits geladen'), 'Info-Toast: ' + toast);
  await ctx.close();
});

// Szenario wie im Feld (v0.8.4): Thüringen ist geladen, Bad Kösen liegt in
// Sachsen-Anhalt. Die PLZ-Vorsilbe 06xxx zeigt offline auf Sachsen-Anhalt –
// es wird genau DAS fehlende Bundesland vorgeschlagen (Thüringen nicht,
// weil es schon da ist).
test('Bundesland-Vorwarnung: Thüringen geladen + 06628 Bad Kösen -> Sachsen-Anhalt (v0.8.4)', async () => {
  const state = {
    A: [
      { id: 1, set_name: 'A', ext_id: 'Name 1', street: 'Hauptstraße 1', plz: '99084', ort: 'Erfurt', lat: 50.98, lon: 11.03, geocode_status: 'confirmed' },
      { id: 2, set_name: 'A', ext_id: 'Name 2', street: 'Bahnhofstraße 3', plz: '06628', ort: 'Bad Kösen', lat: null, lon: null, geocode_status: 'pending' },
      { id: 3, set_name: 'A', ext_id: 'Name 3', street: 'Schulpl. 3', plz: '99510', ort: 'Apolda', lat: null, lon: null, geocode_status: 'pending' },
      { id: 4, set_name: 'A', ext_id: 'Name 4', street: 'Cölestin-August-Just-Straße 1', plz: '99955', ort: 'Bad Tennstedt', lat: null, lon: null, geocode_status: 'pending' },
    ],
    B: [],
    geocodePending: 3,
    settings: { bundeslaender: ['thueringen'] },
    blPlan: {
      // Apolda + Bad Tennstedt (99xxx = Thüringen) sind bereits geladen ->
      // werden NICHT vorgeschlagen. Nur Sachsen-Anhalt (06xxx, Bad Kösen).
      suggest: [
        { slug: 'sachsen-anhalt', name: 'Sachsen-Anhalt', count: 1, addrs: ['Bahnhofstraße 3'] },
      ],
      nohelp: [],
    },
    dataStatus: {
      bundeslaender: ['thueringen'], hasMaster: true, masterSize: 1048576, hasGraph: true,
      geoStreets: 10, geoHouseNumbers: 20,
      area: { south: 50.4, west: 9.8, north: 51.3, east: 11.6 },
      counts: { a: 4, b: 0, aGeo: 1, bGeo: 0 },
    },
  };
  const { ctx, page } = await newPage(state);
  await clickGeocode(page);
  // Vorwarnung erscheint.
  await page.waitForSelector('#dlg-bl-offer[open]', { timeout: 5000 });
  assert.strictEqual(await page.textContent('#bl-offer-count'), '3', 'Zähler = 3 offene');
  // v0.8.16: Aufschlüsselung pro Set (alle 3 in Set A, Set B leer).
  const detail = await page.textContent('#bl-offer-count-detail');
  assert.ok(detail.includes('Set A: 3'), 'Aufschlüsselung nennt Set A: ' + detail);
  assert.ok(detail.includes('beide Sets zusammen'), 'Erwähnt beide Sets: ' + detail);
  // NUR Sachsen-Anhalt vorgeschlagen (Thüringen ist geladen).
  const items = await page.locator('#bl-offer-list .bl-offer-item .rname').allTextContents();
  assert.deepStrictEqual(items, ['Sachsen-Anhalt'], 'genau ein Vorschlag: ' + JSON.stringify(items));
  // Apply -> Master + Slugs aktualisiert.
  await page.click('#bl-offer-apply');
  await page.waitForFunction(() => !document.getElementById('dlg-bl-offer').open, { timeout: 5000 });
  const bls = await page.evaluate(() => window.__stub.dataStatus.bundeslaender);
  assert.ok(bls.includes('thueringen') && bls.includes('sachsen-anhalt'),
    'Thüringen bleibt, Sachsen-Anhalt kommt dazu: ' + bls.join(','));
  await ctx.close();
});

// Grenze-PLZ-Vorsilbe (07xxx = Thüringen + Sachsen): beide Kandidaten werden
// gezeigt, der Nutzer wählt – hier wird Thüringen abgehakt.
test('Bundesland-Vorwarnung: Grenze-PLZ 07xxx -> zwei Kandidaten, Nutzer wählt (v0.8.4)', async () => {
  const state = {
    A: [
      { id: 1, set_name: 'A', ext_id: 'Name 1', street: 'Bahnhofstraße 1', plz: '07545', ort: 'Gera', lat: null, lon: null, geocode_status: 'pending' },
    ],
    B: [],
    geocodePending: 1,
    blPlan: {
      suggest: [
        { slug: 'thueringen', name: 'Thüringen', count: 1, addrs: ['Bahnhofstraße 1'] },
        { slug: 'sachsen', name: 'Sachsen', count: 1, addrs: ['Bahnhofstraße 1'] },
      ],
      nohelp: [],
    },
    dataStatus: {
      bundeslaender: [], hasMaster: false, masterSize: 0, hasGraph: false,
      geoStreets: 0, geoHouseNumbers: 0,
      counts: { a: 1, b: 0, aGeo: 0, bGeo: 0 },
    },
  };
  const { ctx, page } = await newPage(state);
  await clickGeocode(page);
  await page.waitForSelector('#dlg-bl-offer[open]', { timeout: 5000 });
  const items = await page.locator('#bl-offer-list .bl-offer-item .rname').allTextContents();
  assert.deepStrictEqual(items, ['Thüringen', 'Sachsen'], 'beide Grenzkandidaten: ' + JSON.stringify(items));
  // Thüringen abhaken -> nur Sachsen laden.
  await page.locator('#bl-offer-list .bl-offer-item').first().locator('input').uncheck();
  await page.click('#bl-offer-apply');
  await page.waitForFunction(() => !document.getElementById('dlg-bl-offer').open, { timeout: 5000 });
  const bls = await page.evaluate(() => window.__stub.dataStatus.bundeslaender);
  assert.deepStrictEqual(bls, ['sachsen'], 'nur Sachsen geladen: ' + bls.join(','));
  await ctx.close();
});

// Alle offenen Adressen liegen in bereits geladenen Bundesländern ->
// kein Vorschlag, kein Dialog (lean: nur FEHLENDE Bundesländer anbieten).
test('Bundesland-Vorwarnung: nur geladene Bundesländer -> kein Dialog (v0.8.4)', async () => {
  const state = {
    A: [
      { id: 1, set_name: 'A', ext_id: 'Name 1', street: 'Schulpl. 3', plz: '99510', ort: 'Apolda', lat: null, lon: null, geocode_status: 'pending' },
    ],
    B: [],
    geocodePending: 1,
    blPlan: { suggest: [], nohelp: [] }, // 99xxx = Thüringen = geladen
    dataStatus: {
      bundeslaender: ['thueringen'], hasMaster: true, masterSize: 1048576, hasGraph: true,
      geoStreets: 10, geoHouseNumbers: 20,
      counts: { a: 1, b: 0, aGeo: 0, bGeo: 0 },
    },
  };
  const { ctx, page } = await newPage(state);
  await clickGeocode(page);
  await page.waitForTimeout(400);
  assert.strictEqual(await page.locator('#dlg-bl-offer[open]').count(), 0, 'kein Dialog (alles geladen)');
  await ctx.close();
});

// Keine/ungültige PLZ -> Bundesland nicht erkennbar: Adresse wird in der
// "kein Nachladen"-Sektion gelistet, "Jetzt laden" bleibt deaktiviert.
test('Bundesland-Vorwarnung: keine PLZ -> nohelp-Liste, Laden deaktiviert (v0.8.4)', async () => {
  const state = {
    A: [
      { id: 1, set_name: 'A', ext_id: 'Name 1', street: 'Bahnhofstraße 3', plz: null, ort: 'Unbekannt', lat: null, lon: null, geocode_status: 'pending' },
    ],
    B: [],
    geocodePending: 1,
    blPlan: {
      suggest: [],
      nohelp: [
        { address: { id: 1, ext_id: 'Name 1', street: 'Bahnhofstraße 3', plz: null, ort: 'Unbekannt' }, reason: 'no_plz' },
      ],
    },
    dataStatus: {
      bundeslaender: ['thueringen'], hasMaster: true, masterSize: 1048576, hasGraph: true,
      geoStreets: 10, geoHouseNumbers: 20,
      counts: { a: 1, b: 0, aGeo: 0, bGeo: 0 },
    },
  };
  const { ctx, page } = await newPage(state);
  await clickGeocode(page);
  await page.waitForSelector('#dlg-bl-offer[open]', { timeout: 5000 });
  // nohelp-Sektion sichtbar, Vorschlag-Sektion versteckt.
  const nohelpVisible = await page.evaluate(() =>
    !document.getElementById('bl-offer-nohelp-wrap').classList.contains('hidden'));
  assert.ok(nohelpVisible, 'nohelp-Sektion sichtbar');
  const nohelp = await page.locator('#bl-offer-nohelp .bl-offer-item').allTextContents();
  assert.strictEqual(nohelp.length, 1);
  assert.ok(nohelp[0].includes('Bahnhofstraße 3'), 'Adresse gelistet: ' + nohelp[0]);
  assert.ok(nohelp[0].includes('keine gültige PLZ'), 'Grund genannt: ' + nohelp[0]);
  const applyDisabled = await page.evaluate(() =>
    document.getElementById('bl-offer-apply').disabled);
  assert.strictEqual(applyDisabled, true, '„Jetzt laden" deaktiviert');
  await ctx.close();
});

test('Bundesland-Vorwarnung: keine offenen Adressen -> kein Dialog (v0.8.4)', async () => {
  const { ctx, page } = await newPage(); // alle A-Adressen werden geocodet
  await clickGeocode(page);
  await page.waitForTimeout(400);
  assert.strictEqual(await page.locator('#dlg-bl-offer[open]').count(), 0, 'kein Vorwarn-Dialog');
  await ctx.close();
});

test('Wizard: Checkboxen nicht gestreckt, Liste passt ins Fenster (Punkt 1)', async () => {
  // Regression: `dialog input { width:100% }` streckte die Checkboxen auf
  // ~250px -> riesiger Abstand zum Namen, Hover deckte Nachbarzeilen ab,
  // die Liste passte nicht ins Assistentenfenster.
  const state = {
    ...FIXTURE_ADDRESSES,
    bundeslaender: [
      { slug: 'bayern', name: 'Bayern' },
      { slug: 'mecklenburg-vorpommern', name: 'Mecklenburg-Vorpommern' },
      { slug: 'nordrhein-westfalen', name: 'Nordrhein-Westfalen' },
      { slug: 'sachsen-anhalt', name: 'Sachsen-Anhalt' },
    ],
    dataStatus: {
      bundeslaender: [], hasMaster: false, masterSize: 0, hasGraph: false,
      geoStreets: 0, geoHouseNumbers: 0,
      counts: { a: 2, b: 1, aGeo: 0, bGeo: 0 },
    },
  };
  const { ctx, page } = await newPage(state);
  await page.click('#btn-open-wizard');
  await page.waitForSelector('#dlg-wizard[open]', { timeout: 5000 });
  await page.waitForSelector('#wiz-bl-list label', { timeout: 5000 });
  const m = await page.evaluate(() => {
    const wrap = document.getElementById('wiz-bl-list');
    const dlg = document.getElementById('dlg-wizard');
    const items = [];
    for (const label of wrap.querySelectorAll('label')) {
      const input = label.querySelector('input');
      const ir = input.getBoundingClientRect();
      // Name = Text nach dem Input.
      const textNode = [...label.childNodes].find((n) => n.nodeType === 3 && n.textContent.trim());
      let gap = 0;
      if (textNode) {
        const range = document.createRange();
        range.selectNodeContents(textNode);
        gap = Math.round(range.getBoundingClientRect().left - ir.right);
      }
      items.push({ w: Math.round(ir.width), h: Math.round(ir.height), gap });
    }
    return {
      items,
      wrapH: Math.round(wrap.getBoundingClientRect().height),
      dlgH: Math.round(dlg.getBoundingClientRect().height),
      bodyMax: 0.46 * innerHeight,
    };
  });
  // Checkboxen sind klein (nicht ~250px gestreckt).
  for (const it of m.items) {
    assert.ok(it.w <= 24, 'Checkbox-Breite klein: ' + it.w + 'px');
    assert.ok(it.w >= 10, 'Checkbox-Breite realistisch: ' + it.w + 'px');
    assert.ok(it.gap <= 12, 'Abstand Checkbox->Name klein: ' + it.gap + 'px');
  }
  // Liste passt in den Dialog (Scroll-Höhe <= Dialog-Höhe).
  assert.ok(m.wrapH <= m.dlgH, 'Listenhöhe <= Dialoghöhe: ' + m.wrapH + ' <= ' + m.dlgH);
  await ctx.close();
});

test('Kacheln: fehlgeschlagene Kachel wird automatisch erneut geladen (Punkt 2)', async () => {
  // Regression: Eine fehlgeschlagene Kachel (null) blieb leer, bis eine neue
  // Anfrage kam (Zoomwechsel/Re-Zoom). Jetzt wird sie einmal verzögert erneut
  // angefordert. tileFailOnceAll: jede Kachel schlägt beim 1. Versuch fehl,
  // beim Retry (2. Versuch) erfolgreich.
  const state = {
    ...FIXTURE_ADDRESSES,
    tileFailOnceAll: true,
    dataStatus: {
      ...FIXTURE_ADDRESSES.dataStatus,
      area: { south: 51.0, west: 10.0, north: 51.1, east: 10.1 },
    },
  };
  const { ctx, page } = await newPage(state);
  await page.waitForTimeout(300);
  // Karte ist auf die Fläche gefittet -> Kacheln werden angefordert.
  // 1. Versuch: alle null (simulierter Fehler). tileAttempts zählt JEDE Anfrage.
  await page.waitForTimeout(200);
  const afterFirst = await page.evaluate(() => {
    const attempts = window.__stub.tileAttempts || {};
    const vals = Object.values(attempts);
    return {
      distinct: vals.length,
      // Kacheln, die genau 1× angefordert wurden (noch kein Retry).
      single: vals.filter((n) => n === 1).length,
    };
  });
  assert.ok(afterFirst.distinct > 0, 'Kacheln angefordert: ' + afterFirst.distinct);
  assert.ok(afterFirst.single > 0, 'Kacheln nach 1. Versuch noch ohne Retry: ' + afterFirst.single);
  // Nach dem Retry-Timeout (1200ms) werden die Kacheln erneut geladen.
  await page.waitForTimeout(1600);
  const afterRetry = await page.evaluate(() => {
    const attempts = window.__stub.tileAttempts || {};
    const imgs = [...document.querySelectorAll('#map .leaflet-tile')];
    return {
      retried: Object.values(attempts).filter((n) => n >= 2).length,
      // Kacheln, die ein src haben (erfolgreich geladen).
      loaded: imgs.filter((i) => i.src && i.src.startsWith('data:')).length,
      total: imgs.length,
    };
  });
  assert.ok(afterRetry.retried > 0, 'Kacheln wurden erneut angefordert (Retry): ' + afterRetry.retried);
  assert.ok(afterRetry.loaded > 0, 'Kacheln nach Retry geladen: ' + afterRetry.loaded + '/' + afterRetry.total);
  await ctx.close();
});

// v1.0.0-rc3 (Issue #2): Wenn Kacheln NICHT geladen werden können (z. B.
// Firewall blockiert den Tile-Server), zeigt die Karte leer – ohne jede
// Erklärung. Jetzt: ab 5 fehlgeschlagenen Kacheln erscheint ein Banner mit
// der Ursache + Lösung (Proxy setzen). tileFail: jede Kachel schlägt fehl.
test('Kachel-Fehler: Banner erscheint bei vielen fehlgeschlagenen Kacheln (v1.0.0-rc3)', async () => {
  const state = {
    ...FIXTURE_ADDRESSES,
    tileFail: true, // jede Kachel schlägt fehl (Firewall-Simulation).
    // Größere Fläche (2°×2°): bei Zoom 9 werden ~20 Kacheln angefordert
    // (mehr als die Banner-Schwelle von 5). Eine kleine Fläche (0.1°)
    // ergäbe nur ~2 Kacheln -> unter der Schwelle.
    dataStatus: {
      ...FIXTURE_ADDRESSES.dataStatus,
      area: { south: 50.0, west: 9.0, north: 52.0, east: 11.0 },
    },
  };
  const { ctx, page } = await newPage(state);
  await page.waitForTimeout(300);
  // Karte ist auf die Fläche gefittet -> viele Kacheln angefordert, alle null.
  // Nach den Retries (1200ms) sind die Kacheln endgültig fehlgeschlagen.
  await page.waitForTimeout(1800);
  // Banner ist sichtbar und nennt die Ursache + Lösung.
  const banner = page.locator('#tile-error-banner');
  await banner.waitFor({ state: 'visible', timeout: 5000 });
  const text = await banner.textContent();
  assert.ok(text.includes('Kartenkacheln'), 'Banner nennt das Problem: ' + text);
  assert.ok(text.includes('Proxy'), 'Banner nennt die Lösung (Proxy): ' + text);
  // Schließen-Button blendet das Banner aus.
  await page.click('#tile-error-banner .tile-error-close');
  await page.waitForTimeout(100);
  assert.strictEqual(await banner.evaluate((el) => el.classList.contains('hidden')), true, 'Banner ausgeblendet');
  await ctx.close();
});



test('Wizard: Download-Fortschritt füllt Ladebalken (Schritt 2)', async () => {
  const state = {
    ...FIXTURE_ADDRESSES,
    emitOsmProgress: true,
    dataStatus: {
      bundeslaender: [], hasMaster: false, masterSize: 0, hasGraph: false,
      geoStreets: 0, geoHouseNumbers: 0,
      counts: { a: 2, b: 1, aGeo: 0, bGeo: 0 },
    },
  };
  const { ctx, page } = await newPage(state);
  await page.click('#btn-open-wizard');
  await page.waitForSelector('#dlg-wizard[open]', { timeout: 5000 });
  await page.waitForSelector('#wiz-bl-list label', { timeout: 5000 });
  // Zwei Bundesländer wählen.
  await page.locator('#wiz-bl-list input').nth(0).check();
  await page.locator('#wiz-bl-list input').nth(2).check();
  await page.click('#wiz-next');
  // Pipeline läuft; am Ende (Schritt 6) muss der Wizard-Balken gefüllt sein.
  await page.waitForSelector('.wstep.active[data-step="6"]', { timeout: 10000 });
  const bar = await page.evaluate(() =>
    document.querySelector('#wiz-dl-progress .bar').style.width);
  const text = await page.textContent('#wiz-dl-text');
  assert.strictEqual(bar, '100%', 'Wizard-Balken voll: ' + bar);
  // v0.8.23 (Punkt 10): paralleler Download -> aggregierter Fortschritt
  // "Lade 2/2 Bundesländer – 100 %" (statt pro-Slug "Lade bayern (2/2) – …").
  assert.match(text, /Lade 2\/2 Bundesländer – 100 %/, 'Fortschrittstext: ' + text);
  await ctx.close();
});

// v0.8.6: Nach dem Download (Daten-Tab, "Ausgewählte laden") müssen Master +
// Geocoding-Index AUTOMATISCH neu gebaut werden (Nutzer-Frage: "Sollten die
// Schritte nicht automatisch angestoßen werden?"). Der Routing-Graph bleibt
// manuell. Testet über den Daten-Tab (nicht Wizard).
test('Pipeline v0.8.6: Download baut Master + Geocoding-Index automatisch', async () => {
  const state = {
    ...FIXTURE_ADDRESSES,
    emitOsmProgress: true,
    geoIndexCount: 5,
    dataStatus: {
      bundeslaender: [], hasMaster: false, masterSize: 0, hasGraph: false,
      geoStreets: 0, geoHouseNumbers: 0,
      counts: { a: 2, b: 1, aGeo: 2, bGeo: 1 },
    },
  };
  const { ctx, page } = await newPage(state);
  await page.click('[data-tab="daten"]');
  // Ein Bundesland im Daten-Tab wählen + laden.
  await page.locator('#bl-list input').first().check();
  await page.click('#btn-dl');
  // autoBuildIndex() muss buildMaster + buildGeocodeIndex aufgerufen haben.
  await page.waitForFunction(
    () => (window.__stub.buildMasterCalls || 0) >= 1 && (window.__stub.geoIndexCalls || 0) >= 1,
    { timeout: 5000 });
  const calls = await page.evaluate(() => ({
    master: window.__stub.buildMasterCalls,
    geo: window.__stub.geoIndexCalls,
    hasMaster: window.__stub.dataStatus.hasMaster,
    geoStreets: window.__stub.dataStatus.geoStreets,
  }));
  assert.strictEqual(calls.master, 1, 'buildMaster automatisch 1× aufgerufen');
  assert.strictEqual(calls.geo, 1, 'buildGeocodeIndex automatisch 1× aufgerufen');
  assert.strictEqual(calls.hasMaster, true, 'Master vorhanden');
  assert.strictEqual(calls.geoStreets, 5, 'Geocoding-Index aktualisiert (5 Straßen)');
  await ctx.close();
});

// v0.8.6: Beim Nachladen fehlender Bundesländer (Dialog "Jetzt laden") muss
// ein Download-Fortschritt sichtbar sein (Nutzer: "ich weiß gar nicht, ob er
// es überhaupt zieht"). Der Dialog bleibt offen, zeigt den Balken und die
// Phasen (Download -> Master -> Geocoding).
test('Pipeline v0.8.6: Bundesland-Nachladen zeigt Download-Fortschritt im Dialog', async () => {
  const state = {
    ...FIXTURE_ADDRESSES,
    emitApplyProgress: true,
    blPlan: {
      suggest: [{ slug: 'sachsen-anhalt', name: 'Sachsen-Anhalt', count: 1, addrs: ['Bahnhofstraße 3'] }],
      nohelp: [],
    },
    blApplyResult: { geocoded: 1, stillMissing: 0 },
  };
  const { ctx, page } = await newPage(state);
  await page.click('[data-tab="daten"]');
  // Dialog öffnen (manuell über den Button).
  await page.click('#btn-saum');
  await page.waitForSelector('#dlg-bl-offer[open]', { timeout: 5000 });
  // "Jetzt laden" klicken -> Dialog bleibt offen, Fortschritt wird angezeigt.
  await page.click('#bl-offer-apply');
  // Der Fortschrittsbalken im Dialog muss sichtbar werden.
  await page.waitForFunction(
    () => {
      const w = document.getElementById('bl-offer-progress-wrap');
      return w && !w.classList.contains('hidden');
    }, { timeout: 5000 });
  // Während des Ladens: Text zeigt den Download-Fortschritt (Download-Phase).
  // v0.8.23 (Punkt 10): paralleler Download -> aggregierter Fortschritt
  // "Lade 1/1 Bundesländer – X %".
  await page.waitForFunction(
    () => /Lade/.test(document.getElementById('bl-offer-progress-text').textContent),
    { timeout: 5000 });
  const text = await page.textContent('#bl-offer-progress-text');
  // Format: "Lade <fertig>/<gesamt> Bundesländer – <pct> %" (aggregiert).
  assert.match(text, /Lade \d+\/1 Bundesländer – \d+ %/, 'Download-Fortschrittstext: ' + text);
  // Dialog ist während des Ladens noch offen.
  assert.strictEqual(await page.locator('#dlg-bl-offer[open]').count(), 1, 'Dialog bleibt offen');
  // Nach dem Laden schließt der Dialog automatisch.
  await page.waitForFunction(() => !document.getElementById('dlg-bl-offer').open, { timeout: 5000 });
  await ctx.close();
});

// v0.8.8: Dialog "🪄 Adressen ohne Koordinaten" – der Text und der
// Ladebalken durften NICHT bis an den Fenster-Rand reichen (Nutzer-Report:
// "rendern den text und den ladebalken bis genau an den rand des Fensters,
// da sollte etwas mehr platz sein"). Fix: Inhalt in .body (padding 14px 16px).
// Diese Test sichert: (1) .body hat horizontales Padding, (2) der Text und
// der Ladebalken sind vom Dialog-Rand eingerückt (min. 16px links/rechts).
test('Dialog bl-offer: Text + Ladebalken eingerückt (nicht am Rand) (v0.8.8)', async () => {
  const state = {
    ...FIXTURE_ADDRESSES,
    blPlan: {
      suggest: [{ slug: 'sachsen-anhalt', name: 'Sachsen-Anhalt', count: 1, addrs: ['Bahnhofstraße 3'] }],
      nohelp: [],
    },
  };
  const { ctx, page } = await newPage(state);
  await page.click('[data-tab="daten"]');
  await page.click('#btn-saum');
  await page.waitForSelector('#dlg-bl-offer[open]', { timeout: 5000 });

  // (1) .body-Wrapper vorhanden + horizontales Padding (16px links/rechts).
  const bodyPad = await page.evaluate(() => {
    const b = document.querySelector('#dlg-bl-offer .body');
    if (!b) return null;
    const cs = getComputedStyle(b);
    return { left: cs.paddingLeft, right: cs.paddingRight, top: cs.paddingTop };
  });
  assert.ok(bodyPad, '.body-Wrapper vorhanden');
  assert.strictEqual(bodyPad.left, '16px', 'body padding-left: ' + bodyPad.left);
  assert.strictEqual(bodyPad.right, '16px', 'body padding-right: ' + bodyPad.right);
  assert.ok(parseInt(bodyPad.top, 10) >= 10, 'body padding-top: ' + bodyPad.top);

  // (2) Der Text (<p>) und der Ladebalken sind vom Dialog-Rand eingerückt.
  //     Vor dem Fix: direkt am Rand (Abstand ~0). Jetzt: >= 16px.
  const inset = await page.evaluate(() => {
    const dlg = document.getElementById('dlg-bl-offer').getBoundingClientRect();
    const p = document.querySelector('#dlg-bl-offer .body > p').getBoundingClientRect();
    // Ladebalken-Wrapper (ist standardmäßig hidden -> sichtbar machen).
    const wrap = document.getElementById('bl-offer-progress-wrap');
    wrap.classList.remove('hidden');
    const bar = document.getElementById('bl-offer-progress').getBoundingClientRect();
    return {
      textLeft: p.left - dlg.left,
      textRight: dlg.right - p.right,
      barLeft: bar.left - dlg.left,
      barRight: dlg.right - bar.right,
    };
  });
  assert.ok(inset.textLeft >= 16, 'Text links eingerückt (>=16px), ist ' + inset.textLeft);
  assert.ok(inset.textRight >= 16, 'Text rechts eingerückt (>=16px), ist ' + inset.textRight);
  assert.ok(inset.barLeft >= 16, 'Ladebalken links eingerückt (>=16px), ist ' + inset.barLeft);
  assert.ok(inset.barRight >= 16, 'Ladebalken rechts eingerückt (>=16px), ist ' + inset.barRight);

  // (3) Log-Hinweis (v0.8.8) zeigt den Pfad der Geocoding-Log-Datei.
  const hint = await page.evaluate(() => {
    const h = document.getElementById('bl-offer-log-hint');
    return { hidden: h.classList.contains('hidden'), text: h.textContent };
  });
  assert.strictEqual(hint.hidden, false, 'Log-Hinweis sichtbar');
  assert.ok(/geocode\.log/.test(hint.text), 'Log-Hinweis nennt geocode.log: ' + hint.text);

  await ctx.close();
});

test('Erststart: Banner ohne Graph, Wizard über Banner, führt Pipeline durch', async () => {
  const state = {
    ...FIXTURE_ADDRESSES,
    geoIndexCount: 5,
    dataStatus: {
      bundeslaender: [], hasMaster: false, masterSize: 0, hasGraph: false,
      geoStreets: 0, geoHouseNumbers: 0,
      counts: { a: 2, b: 1, aGeo: 0, bGeo: 0 },
    },
  };
  const { ctx, page } = await newPage(state);
  // Ohne Graph erscheint das (nicht-modale) Banner – die UI bleibt bedienbar.
  await page.waitForSelector('#first-run-banner:not(.hidden)', { timeout: 5000 });
  assert.strictEqual(await page.locator('#dlg-wizard[open]').count(), 0, 'Wizard öffnet NICHT automatisch');
  // Haupt-UI ist in der Zwischenzeit bedienbar (früher: blockiert).
  await page.click('#setB');
  assert.ok(await page.locator('#setB.active').count() === 1, 'Set B wählbar trotz Banner');
  // Wizard über den Banner-Button öffnen.
  await page.click('#btn-open-wizard');
  await page.waitForSelector('#dlg-wizard[open]', { timeout: 5000 });
  await page.waitForSelector('#wiz-bl-list label', { timeout: 5000 });
  assert.ok(await page.locator('.wstep.active[data-step="1"]').count() === 1, 'Schritt 1 aktiv');
  assert.ok(await page.locator('#wiz-bl-list label').count() >= 4, 'Bundesländer im Wizard');
  // Mindestens ein Bundesland wählen.
  await page.locator('#wiz-bl-list input').first().check();
  await page.click('#wiz-next');
  // Pipeline läuft: Download -> Master -> Geocoding -> Graph -> Start.
  await page.waitForSelector('.wstep.active[data-step="6"]', { timeout: 10000 });
  assert.ok(await page.locator('#wpane-6 .wiz-busy, #wpane-6 p').count() >= 1, 'Fertig-Text');
  // Stub-Status aktualisiert.
  const st = await page.evaluate(() => ({
    master: window.__stub.dataStatus.hasMaster,
    graph: window.__stub.dataStatus.hasGraph,
    routing: window.__stub.routingStatus.running,
    bl: window.__stub.settings.bundeslaender.length,
  }));
  assert.strictEqual(st.master, true, 'Master gebaut');
  assert.strictEqual(st.graph, true, 'Graph importiert');
  assert.strictEqual(st.routing, true, 'Routing gestartet');
  assert.ok(st.bl >= 1, 'Bundesland gemerkt');
  // Schließen.
  await page.click('#wiz-next');
  await page.waitForFunction(() => !document.getElementById('dlg-wizard').open, { timeout: 3000 });
  await ctx.close();
});

test('Erststart: „Später“ am Banner unterdrückt nur für die Session', async () => {
  const state = {
    ...FIXTURE_ADDRESSES,
    dataStatus: {
      bundeslaender: [], hasMaster: false, masterSize: 0, hasGraph: false,
      geoStreets: 0, geoHouseNumbers: 0,
      counts: { a: 2, b: 1, aGeo: 0, bGeo: 0 },
    },
  };
  const { ctx, page } = await newPage(state);
  await page.waitForSelector('#first-run-banner:not(.hidden)', { timeout: 5000 });
  assert.strictEqual(await page.locator('#dlg-wizard[open]').count(), 0, 'Wizard bleibt zu');
  await page.click('#btn-dismiss-wizard');
  await page.waitForFunction(() => document.getElementById('first-run-banner').classList.contains('hidden'), { timeout: 3000 });
  // v0.8.9: „Später" merkt sich die Unterdrückung nur für die SESSION
  // (sessionStorage, nicht localStorage) – beim nächsten Start erscheint der
  // Banner wieder, solange die Daten unvollständig sind.
  const dismissed = await page.evaluate(() => sessionStorage.getItem('wizardDismissed'));
  assert.strictEqual(dismissed, '1', 'Abbruch für Session gemerkt (sessionStorage)');
  const local = await page.evaluate(() => localStorage.getItem('wizardDismissed'));
  assert.strictEqual(local, null, 'localStorage bleibt sauber (kein dauerhafter Abbruch)');
  await ctx.close();
});

// v0.8.9: „Später" unterdrückt den Banner nur für die Session. Ein NEUER
// Browser-Start (frischer sessionStorage) zeigt den Banner WIEDER an, solange
// die Daten unvollständig sind (früher: localStorage -> dauerhaft weg).
test('Erststart: Banner erscheint nach neuem Start wieder (Session, v0.8.9)', async () => {
  const state = {
    ...FIXTURE_ADDRESSES,
    dataStatus: {
      bundeslaender: [], hasMaster: false, masterSize: 0, hasGraph: false,
      geoStreets: 0, geoHouseNumbers: 0,
      counts: { a: 2, b: 1, aGeo: 0, bGeo: 0 },
    },
  };
  // 1. Start: Banner -> „Später".
  const p1 = await newPage(state);
  await p1.page.waitForSelector('#first-run-banner:not(.hidden)', { timeout: 5000 });
  await p1.page.click('#btn-dismiss-wizard');
  await p1.page.waitForFunction(() => document.getElementById('first-run-banner').classList.contains('hidden'), { timeout: 3000 });
  await p1.ctx.close();
  // 2. „Neuer Start" = neuer Browser-Kontext (frischer sessionStorage),
  // gleiche unvollständigen Daten -> Banner muss WIEDER erscheinen.
  const p2 = await newPage(state);
  await p2.page.waitForSelector('#first-run-banner:not(.hidden)', { timeout: 5000 });
  assert.ok(true, 'Banner erscheint nach neuem Start wieder');
  await p2.ctx.close();
});

// v0.8.9: Bei KOMPLETTEN Daten (Master + Graph + Geocoding-Index) erscheint
// der Banner NICHT – der Assistent macht dann keinen Sinn mehr.
test('Erststart: bei kompletten Daten kein Banner (v0.8.9)', async () => {
  const state = {
    ...FIXTURE_ADDRESSES,
    dataStatus: {
      bundeslaender: ['thueringen'], hasMaster: true, masterSize: 1048576,
      hasGraph: true, geoStreets: 10, geoHouseNumbers: 20,
      counts: { a: 2, b: 1, aGeo: 2, bGeo: 1 },
    },
  };
  const { ctx, page } = await newPage(state);
  await page.waitForTimeout(500);
  assert.strictEqual(await page.locator('#first-run-banner:not(.hidden)').count(), 0,
    'kein Banner bei kompletten Daten');
  // Und der Assistent-Button im Daten-Tab ist ausgeblendet.
  await page.click('[data-tab="daten"]');
  await page.waitForTimeout(200);
  assert.ok(await page.locator('#btn-wizard.hidden').count() === 1,
    'Assistent-Button ausgeblendet bei kompletten Daten');
  await ctx.close();
});

// v0.8.9: Bei unvollständigen Daten ist der Assistent-Button im Daten-Tab
// sichtbar (und der Banner beim Start).
test('Daten-Tab: Assistent-Button sichtbar bei unvollständigen Daten (v0.8.9)', async () => {
  const state = {
    ...FIXTURE_ADDRESSES,
    dataStatus: {
      bundeslaender: [], hasMaster: false, masterSize: 0, hasGraph: false,
      geoStreets: 0, geoHouseNumbers: 0,
      counts: { a: 2, b: 1, aGeo: 0, bGeo: 0 },
    },
  };
  const { ctx, page } = await newPage(state);
  await page.click('[data-tab="daten"]');
  await page.waitForTimeout(200);
  assert.strictEqual(await page.locator('#btn-wizard.hidden').count(), 0,
    'Assistent-Button sichtbar bei unvollständigen Daten');
  await ctx.close();
});

// PUNKT 1: Während der Wizard läuft, MUSS nur der Wizard-Balken (#wiz-dl-progress)
// sichtbar sein – der globale Balken des Daten-Tabs (#osm-progress) war zuvor
// gleichzeitig sichtbar -> zwei Ladebalken übereinander.
test('Wizard: nur EIN Ladebalken sichtbar (Punkt 1)', async () => {
  const state = {
    ...FIXTURE_ADDRESSES,
    emitOsmProgress: true,
    dataStatus: {
      bundeslaender: [], hasMaster: false, masterSize: 0, hasGraph: false,
      geoStreets: 0, geoHouseNumbers: 0,
      counts: { a: 2, b: 1, aGeo: 0, bGeo: 0 },
    },
  };
  const { ctx, page } = await newPage(state);
  await page.click('#btn-open-wizard');
  await page.waitForSelector('#dlg-wizard[open]', { timeout: 5000 });
  await page.waitForSelector('#wiz-bl-list label', { timeout: 5000 });
  await page.locator('#wiz-bl-list input').nth(0).check();
  await page.click('#wiz-next');
  // Pipeline läuft; am Ende (Schritt 6) prüfen: Wizard-Balken gefüllt,
  // globaler Balken NICHT sichtbar.
  await page.waitForSelector('.wstep.active[data-step="6"]', { timeout: 10000 });
  const bars = await page.evaluate(() => {
    const info = (id) => {
      const el = document.getElementById(id);
      return { hidden: el.classList.contains('hidden'), width: el.querySelector('.bar').style.width };
    };
    return { wiz: info('wiz-dl-progress'), global: info('osm-progress') };
  });
  assert.strictEqual(bars.wiz.width, '100%', 'Wizard-Balken voll: ' + bars.wiz.width);
  assert.strictEqual(bars.global.hidden, true, 'globaler Daten-Tab-Balken ist ausgeblendet');
  await ctx.close();
});

// v0.8.3: Der "zweite Balken" war die LEERE Log-Box (#wiz-dl-log) – ein
// dunkler Kasten mit abgerundeten Ecken, direkt unter dem echten Balken.
// Sie sah aus wie ein zweiter, leerer Fortschrittsbalken. Jetzt ist sie
// unsichtbar, solange sie leer ist, und trägt ein "Protokoll"-Label, wenn
// sie Inhalt hat. Während des Downloads muss also NUR ein Balken sichtbar
// sein (osmDelayMs hält den Download-Zustand, um ihn einzufangen).
test('Wizard: nur EIN Balken während Download, leere Log-Box ausgeblendet (v0.8.3)', async () => {
  const state = {
    ...FIXTURE_ADDRESSES,
    emitOsmProgress: true,
    osmDelayMs: 1200,
    dataStatus: {
      bundeslaender: [], hasMaster: false, masterSize: 0, hasGraph: false,
      geoStreets: 0, geoHouseNumbers: 0,
      counts: { a: 2, b: 1, aGeo: 0, bGeo: 0 },
    },
  };
  const { ctx, page } = await newPage(state);
  await page.click('#btn-open-wizard');
  await page.waitForSelector('#dlg-wizard[open]', { timeout: 5000 });
  await page.waitForSelector('#wiz-bl-list label', { timeout: 5000 });
  await page.locator('#wiz-bl-list input').nth(0).check();
  await page.click('#wiz-next');
  // Download läuft (Schritt 2), Log-Box noch leer.
  await page.waitForSelector('.wstep.active[data-step="2"]', { timeout: 10000 });
  await page.waitForTimeout(150);
  const during = await page.evaluate(() => {
    const vis = (id) => {
      const el = document.getElementById(id);
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    };
    const dlg = document.getElementById('dlg-wizard');
    const progressVisible = [...dlg.querySelectorAll('.progress')]
      .filter((el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; });
    return {
      progressCount: progressVisible.length,
      wizBar: vis('wiz-dl-progress'),
      logVisible: vis('wiz-dl-log'),
      logEmpty: document.getElementById('wiz-dl-log').children.length === 0,
      labelVisible: vis('wiz-log-label'),
      globalVisible: vis('osm-progress'),
    };
  });
  assert.strictEqual(during.progressCount, 1, 'während Download genau EIN Balken sichtbar: ' + JSON.stringify(during));
  assert.strictEqual(during.wizBar, true, 'Wizard-Balken sichtbar');
  assert.strictEqual(during.logVisible, false, 'leere Log-Box ist ausgeblendet');
  assert.strictEqual(during.labelVisible, false, 'Protokoll-Label ausgeblendet (Log leer)');
  assert.strictEqual(during.globalVisible, false, 'globaler Balken ausgeblendet');

  // Log-Box füllen (simuliert den Fertig-Zustand): Log + Label werden
  // sichtbar, der Fortschrittsbalken bleibt der einzige Balken.
  await page.evaluate(() => {
    document.getElementById('wiz-dl-log').innerHTML = '<div>✓ bayern (12.3 MB)</div>';
  });
  await page.waitForTimeout(100);
  const after = await page.evaluate(() => {
    const vis = (id) => {
      const el = document.getElementById(id);
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    };
    return { logVisible: vis('wiz-dl-log'), labelVisible: vis('wiz-log-label') };
  });
  assert.strictEqual(after.logVisible, true, 'gefüllte Log-Box sichtbar');
  assert.strictEqual(after.labelVisible, true, 'Protokoll-Label sichtbar');
  await ctx.close();
});

// PUNKT 5: Adresse ist "confirmed", hat aber keine Koordinaten (veralteter
// Zustand). Sie wird als "offen" angezeigt und beim nächsten Geocoden-Lauf
// neu geocodet -> Pin erscheint.
test('Geocodet ohne Koordinaten: "offen" + erneutes Geocoding (Punkt 5)', async () => {
  const state = {
    A: [
      { id: 1, set_name: 'A', ext_id: 'W1', street: 'Richard-Wagner-Straße 2b', plz: '99423', ort: 'Weimar', lat: null, lon: null, geocode_status: 'confirmed' },
      { id: 2, set_name: 'A', ext_id: 'W2', street: 'Normal Straße 1', plz: '99423', ort: 'Weimar', lat: 50.98, lon: 11.32, geocode_status: 'confirmed' },
    ],
    B: [],
    dataStatus: {
      bundeslaender: ['thueringen'], hasMaster: true, masterSize: 1048576, hasGraph: true,
      geoStreets: 10, geoHouseNumbers: 20,
      counts: { a: 2, b: 0, aGeo: 2, bGeo: 0 },
    },
  };
  const { ctx, page } = await newPage(state);
  await page.waitForTimeout(300);
  // Vorher: W1 zeigt "offen" (nicht "geocodet"), nur 1 Pin.
  const before = await page.evaluate(() => ({
    markers: document.querySelectorAll('#map .marker-a').length,
    w1Status: document.querySelector('#addr-list .addr-item .sub').textContent,
  }));
  assert.strictEqual(before.markers, 1, 'vorher nur 1 Pin (W1 ohne Koordinaten)');
  assert.match(before.w1Status, /offen/, 'W1 wird als "offen" angezeigt: ' + before.w1Status);
  // Geocoden -> W1 wird neu geocodet (Stub setzt lat/lon).
  await clickGeocode(page);
  await page.waitForTimeout(500);
  const after = await page.evaluate(() => ({
    markers: document.querySelectorAll('#map .marker-a').length,
    w1Status: document.querySelector('#addr-list .addr-item .sub').textContent,
  }));
  assert.strictEqual(after.markers, 2, 'nach Geocoding 2 Pins: ' + after.markers);
  assert.match(after.w1Status, /geocodet/, 'W1 jetzt "geocodet": ' + after.w1Status);
  await ctx.close();
});

// PUNKT 6: Die Route-Label-Box (Hintergrund) muss den kompletten Text
// abdecken – zuvor war die Box nur ~14px breit (1 Buchstabe), der Text
// (102px) lief heraus.
test('Route-Label: Hintergrund deckt kompletten Text ab (Punkt 6)', async () => {
  const state = {
    A: [
      { id: 1, set_name: 'A', ext_id: 'A1', street: 'Hauptstraße 1', plz: '99084', ort: 'Erfurt', lat: 50.98, lon: 11.03, geocode_status: 'confirmed' },
    ],
    B: [
      { id: 2, set_name: 'B', ext_id: 'B1', street: 'Kundenallee 1', plz: '99084', ort: 'Erfurt', lat: 50.99, lon: 11.04, geocode_status: 'confirmed' },
      { id: 3, set_name: 'B', ext_id: 'B2', street: 'Andere Straße 2', plz: '99084', ort: 'Erfurt', lat: 50.97, lon: 11.05, geocode_status: 'confirmed' },
    ],
    routeDistance: 12345, routeTime: 1800,
    dataStatus: {
      bundeslaender: ['thueringen'], hasMaster: true, masterSize: 1048576, hasGraph: true,
      geoStreets: 10, geoHouseNumbers: 20,
      area: { south: 50.9, west: 11.0, north: 51.0, east: 11.1 },
      counts: { a: 1, b: 2, aGeo: 1, bGeo: 2 },
    },
  };
  const { ctx, page } = await newPage(state);
  await clickAddrInfo(page);
  await page.waitForTimeout(700);
  const labels = await page.evaluate(() =>
    [...document.querySelectorAll('#map .route-label')].map((el) => ({
      text: el.textContent,
      boxW: Math.round(el.getBoundingClientRect().width),
      scrollW: el.scrollWidth,
    }))
  );
  assert.ok(labels.length >= 1, 'mindestens ein Label vorhanden');
  for (const l of labels) {
    assert.ok(l.boxW >= l.scrollW - 2,
      `Box (${l.boxW}px) deckt Text (${l.scrollW}px) ab: "${l.text}"`);
    assert.ok(l.boxW >= 50, 'Box hat realistische Breite: ' + l.boxW + 'px');
  }
  await ctx.close();
});

// PUNKT 7: Der aktuell markierte (gefilterte) Aussendienstler wird mit einem
// pulsierenden Ring hervorgehoben (Klasse .marker-selected).
test('Markierter Aussendienstler: pulsierender Ring (Punkt 7)', async () => {
  const state = {
    A: [
      { id: 1, set_name: 'A', ext_id: 'A1', street: 'Hauptstraße 1', plz: '99084', ort: 'Erfurt', lat: 50.98, lon: 11.03, geocode_status: 'confirmed' },
      { id: 2, set_name: 'A', ext_id: 'A2', street: 'Zweite Straße 2', plz: '99084', ort: 'Erfurt', lat: 50.99, lon: 11.04, geocode_status: 'confirmed' },
    ],
    B: [
      { id: 3, set_name: 'B', ext_id: 'B1', street: 'Kundenallee 1', plz: '99084', ort: 'Erfurt', lat: 50.97, lon: 11.05, geocode_status: 'confirmed' },
    ],
    routeDistance: 12345, routeTime: 1800,
    dataStatus: {
      bundeslaender: ['thueringen'], hasMaster: true, masterSize: 1048576, hasGraph: true,
      geoStreets: 10, geoHouseNumbers: 20,
      area: { south: 50.9, west: 11.0, north: 51.0, east: 11.1 },
      counts: { a: 2, b: 1, aGeo: 2, bGeo: 1 },
    },
  };
  const { ctx, page } = await newPage(state);
  await page.waitForTimeout(300);
  // Vorher: kein Marker markiert.
  let sel = await page.evaluate(() => document.querySelectorAll('#map .marker-selected').length);
  assert.strictEqual(sel, 0, 'vorher kein markierter Marker');
  // A1 filtern (erster Eintrag).
  await clickAddrInfo(page);
  await page.waitForTimeout(600);
  sel = await page.evaluate(() => document.querySelectorAll('#map .marker-selected').length);
  assert.strictEqual(sel, 1, 'genau ein Marker ist markiert (pulsierender Ring)');
  // Der markierte Marker ist der gefilterte (A1).
  const cls = await page.evaluate(() => {
    const m = document.querySelector('#map .marker-selected');
    return m ? m.className : '';
  });
  assert.match(cls, /marker-a/, 'markierter Marker ist ein A-Marker: ' + cls);
  await ctx.close();
});

// PUNKT 8: Suchmaske über der Adressliste filtert live (ID/Straße/PLZ/Ort).
test('Suchmaske: Adressliste wird gefiltert (Punkt 8)', async () => {
  const state = {
    A: [
      { id: 1, set_name: 'A', ext_id: 'A1', street: 'Hauptstraße 1', plz: '99084', ort: 'Erfurt', lat: 50.98, lon: 11.03, geocode_status: 'confirmed' },
      { id: 2, set_name: 'A', ext_id: 'A2', street: 'Weimar Straße 2', plz: '99423', ort: 'Weimar', lat: 50.99, lon: 11.32, geocode_status: 'confirmed' },
      { id: 3, set_name: 'A', ext_id: 'A3', street: 'Kundenallee 3', plz: '99084', ort: 'Erfurt', lat: 50.97, lon: 11.05, geocode_status: 'confirmed' },
    ],
    B: [],
    dataStatus: {
      bundeslaender: ['thueringen'], hasMaster: true, masterSize: 1048576, hasGraph: true,
      geoStreets: 10, geoHouseNumbers: 20,
      counts: { a: 3, b: 0, aGeo: 3, bGeo: 0 },
    },
  };
  const { ctx, page } = await newPage(state);
  await page.waitForTimeout(300);
  // Eingabefeld vorhanden, alle 3 Adressen sichtbar.
  assert.strictEqual(await page.locator('#addr-search').count(), 1, 'Suchmaske vorhanden');
  assert.strictEqual(await page.locator('#addr-list .addr-item').count(), 3, 'vorher 3 Adressen');
  // Suche "Weimar" -> nur A2.
  await page.fill('#addr-search', 'Weimar');
  await page.waitForTimeout(200);
  let n = await page.locator('#addr-list .addr-item').count();
  assert.strictEqual(n, 1, 'Suche "Weimar" -> 1 Treffer: ' + n);
  assert.match(await page.locator('#addr-list .addr-item .id').textContent(), /A2/);
  // Suche nach ID "A1" -> nur A1.
  await page.fill('#addr-search', 'A1');
  await page.waitForTimeout(200);
  n = await page.locator('#addr-list .addr-item').count();
  assert.strictEqual(n, 1, 'Suche "A1" -> 1 Treffer: ' + n);
  // Trefferzähler zeigt "1 von 3".
  const count = await page.textContent('#addr-search-count');
  assert.match(count, /1 von 3/, 'Trefferzähler: ' + count);
  // Leere Suche -> alle wieder.
  await page.fill('#addr-search', '');
  await page.waitForTimeout(200);
  n = await page.locator('#addr-list .addr-item').count();
  assert.strictEqual(n, 3, 'leere Suche -> 3 Adressen: ' + n);
  await ctx.close();
});

// v1.0.0-rc7 (Issue #7): Filter "nicht geocodiert" – zeigt nur Adressen
// ohne gültige Koordinaten (offen, mehrere Treffer, nicht gefunden) des
// aktiven Sets (A oder B).
test('Filter "nicht geocodiert": nur offene Adressen des aktiven Sets (v1.0.0-rc7)', async () => {
  const state = {
    A: [
      { id: 1, set_name: 'A', ext_id: 'A1', street: 'Hauptstraße 1', plz: '99084', ort: 'Erfurt', lat: 50.98, lon: 11.03, geocode_status: 'confirmed' },
      { id: 2, set_name: 'A', ext_id: 'A2', street: 'Weimar Straße 2', plz: '99423', ort: 'Weimar', lat: null, lon: null, geocode_status: 'pending' },
      { id: 3, set_name: 'A', ext_id: 'A3', street: 'Kundenallee 3', plz: '99084', ort: 'Erfurt', lat: null, lon: null, geocode_status: 'not_found' },
    ],
    B: [
      { id: 4, set_name: 'B', ext_id: 'B1', street: 'Kundenallee 1', plz: '99084', ort: 'Erfurt', lat: 50.97, lon: 11.05, geocode_status: 'confirmed' },
      { id: 5, set_name: 'B', ext_id: 'B2', street: 'Musterweg 2', plz: '99423', ort: 'Weimar', lat: null, lon: null, geocode_status: 'pending' },
    ],
    dataStatus: {
      bundeslaender: ['thueringen'], hasMaster: true, masterSize: 1048576, hasGraph: true,
      geoStreets: 10, geoHouseNumbers: 20,
      counts: { a: 3, b: 2, aGeo: 1, bGeo: 1 },
    },
  };
  const { ctx, page } = await newPage(state);
  await page.waitForTimeout(300);
  assert.strictEqual(await page.locator('#addr-filter-ungeocoded').count(), 1, 'Filter-Checkbox vorhanden');
  assert.strictEqual(await page.locator('#addr-list .addr-item').count(), 3, 'vorher 3 Adressen (Set A)');
  // Filter an -> nur A2 + A3 (nicht geocodiert), A1 (geocodet) ausgeblendet.
  await page.check('#addr-filter-ungeocoded');
  await page.waitForTimeout(200);
  let n = await page.locator('#addr-list .addr-item').count();
  assert.strictEqual(n, 2, 'Filter an (Set A) -> 2 Adressen: ' + n);
  const ids = await page.locator('#addr-list .addr-item .id').allTextContents();
  assert.deepStrictEqual(ids, ['A2', 'A3'], 'nur nicht geocodierte (Set A): ' + ids);
  const count = await page.textContent('#addr-search-count');
  assert.match(count, /2 von 3/, 'Trefferzähler (Set A): ' + count);
  // Set B -> nur B2 (B1 ist geocodet).
  await page.click('#setB');
  await page.waitForTimeout(200);
  n = await page.locator('#addr-list .addr-item').count();
  assert.strictEqual(n, 1, 'Filter an (Set B) -> 1 Adresse: ' + n);
  assert.match(await page.locator('#addr-list .addr-item .id').textContent(), /B2/);
  // Filter aus -> alle wieder.
  await page.uncheck('#addr-filter-ungeocoded');
  await page.waitForTimeout(200);
  n = await page.locator('#addr-list .addr-item').count();
  assert.strictEqual(n, 2, 'Filter aus (Set B) -> 2 Adressen: ' + n);
  await ctx.close();
});

// PUNKT 10: Routen-Filter "Top 10 km / Top 10 min" begrenzt die gezeigten
// Routen auf die 10 kürzesten (bei >10 Zielen).
test('Routen-Filter: Top 10 begrenzt die Routen (Punkt 10)', async () => {
  // 12 B-Ziele -> "Alle" zeigt 12 Routen, "Top 10" nur 10.
  const B = [];
  for (let i = 0; i < 12; i++) {
    B.push({
      id: 100 + i, set_name: 'B', ext_id: 'B' + (i + 1),
      street: 'Ziel Straße ' + (i + 1), plz: '99084', ort: 'Erfurt',
      lat: 50.95 + i * 0.001, lon: 11.02 + i * 0.001, geocode_status: 'confirmed',
    });
  }
  const state = {
    A: [
      { id: 1, set_name: 'A', ext_id: 'A1', street: 'Hauptstraße 1', plz: '99084', ort: 'Erfurt', lat: 50.98, lon: 11.03, geocode_status: 'confirmed' },
    ],
    B,
    routeDistance: 12345, routeTime: 1800,
    dataStatus: {
      bundeslaender: ['thueringen'], hasMaster: true, masterSize: 1048576, hasGraph: true,
      geoStreets: 10, geoHouseNumbers: 20,
      area: { south: 50.9, west: 11.0, north: 51.0, east: 11.1 },
      counts: { a: 1, b: 12, aGeo: 1, bGeo: 12 },
    },
  };
  const { ctx, page } = await newPage(state);
  await clickAddrInfo(page);
  await page.waitForTimeout(700);
  // Filter-Leiste sichtbar, "Alle" aktiv, 12 Routen.
  assert.strictEqual(await page.locator('#route-filter:not(.hidden)').count(), 1, 'Filter-Leiste sichtbar');
  assert.strictEqual(await page.locator('#rf-all.active').count(), 1, '"Alle" ist aktiv');
  let n = await page.evaluate(() => document.querySelectorAll('#map .route-label').length);
  assert.strictEqual(n, 12, '"Alle" -> 12 Routen: ' + n);
  // "Top 10 km" -> nur 10 Routen.
  await page.click('#rf-dist');
  await page.waitForTimeout(400);
  n = await page.evaluate(() => document.querySelectorAll('#map .route-label').length);
  assert.strictEqual(n, 10, '"Top 10 km" -> 10 Routen: ' + n);
  assert.strictEqual(await page.locator('#rf-dist.active').count(), 1, '"Top 10 km" ist aktiv');
  // "Top 10 min" -> ebenfalls 10.
  await page.click('#rf-time');
  await page.waitForTimeout(400);
  n = await page.evaluate(() => document.querySelectorAll('#map .route-label').length);
  assert.strictEqual(n, 10, '"Top 10 min" -> 10 Routen: ' + n);
  // Zurück zu "Alle" -> 12.
  await page.click('#rf-all');
  await page.waitForTimeout(400);
  n = await page.evaluate(() => document.querySelectorAll('#map .route-label').length);
  assert.strictEqual(n, 12, '"Alle" -> wieder 12 Routen: ' + n);
  await ctx.close();
});

// v0.8.18: Routen-Filter umbenannt (war "Route-Filter") + vertikal
// angeordnet: Titel (Zeile 1) + 3 Buttons je eine Zeile = 4 Zeilen.
test('Routen-Filter: umbenannt + vertikal (4 Zeilen) (v0.8.18)', async () => {
  const B = [
    { id: 100, set_name: 'B', ext_id: 'B1', street: 'Ziel 1', plz: '99084', ort: 'Erfurt', lat: 50.95, lon: 11.02, geocode_status: 'confirmed' },
    { id: 101, set_name: 'B', ext_id: 'B2', street: 'Ziel 2', plz: '99084', ort: 'Erfurt', lat: 50.96, lon: 11.03, geocode_status: 'confirmed' },
  ];
  const state = {
    A: [
      { id: 1, set_name: 'A', ext_id: 'A1', street: 'Hauptstraße 1', plz: '99084', ort: 'Erfurt', lat: 50.98, lon: 11.03, geocode_status: 'confirmed' },
    ],
    B,
    routeDistance: 12345, routeTime: 1800,
    dataStatus: {
      bundeslaender: ['thueringen'], hasMaster: true, masterSize: 1048576, hasGraph: true,
      geoStreets: 10, geoHouseNumbers: 20,
      area: { south: 50.9, west: 11.0, north: 51.0, east: 11.1 },
      counts: { a: 1, b: 2, aGeo: 1, bGeo: 2 },
    },
  };
  const { ctx, page } = await newPage(state);
  await clickAddrInfo(page);
  await page.waitForTimeout(700);
  // Titel "Routen-Filter:" (nicht mehr "Route-Filter:").
  assert.strictEqual(await page.locator('#route-filter .rf-title').count(), 1, 'Titel vorhanden');
  assert.strictEqual((await page.textContent('#route-filter .rf-title')).trim(), 'Routen-Filter:');
  // Vertikal: flex-direction column.
  const dir = await page.evaluate(() => getComputedStyle(document.getElementById('route-filter')).flexDirection);
  assert.strictEqual(dir, 'column', 'vertikal (flex-direction: column): ' + dir);
  // 4 Zeilen: Titel + 3 Buttons, jeweils eigene (unterschiedliche) Y-Position.
  const ys = await page.evaluate(() => {
    const els = [
      document.querySelector('#route-filter .rf-title'),
      document.querySelector('#rf-all'),
      document.querySelector('#rf-dist'),
      document.querySelector('#rf-time'),
    ];
    return els.map((el) => Math.round(el.getBoundingClientRect().top));
  });
  assert.strictEqual(ys.length, 4, '4 Zeilen');
  // Jede Zeile hat eine eigene Y-Position (steigt von oben nach unten).
  for (let i = 1; i < ys.length; i++) {
    assert.ok(ys[i] > ys[i - 1], 'Zeile ' + (i + 1) + ' unter Zeile ' + i + ': ' + JSON.stringify(ys));
  }
  await ctx.close();
});

// PUNKT 9: "Groß anzeigen" öffnet die Matrix in einem eigenen Fenster
// (IPC: win:openMatrix mit den Matrix-Daten).
test('Matrix: "Groß anzeigen" öffnet Fenster mit Daten (Punkt 9)', async () => {
  const state = {
    ...FIXTURE_ADDRESSES,
    routeDistance: 12345, routeTime: 1800,
  };
  const { ctx, page } = await newPage(state);
  await page.click('[data-tab="matrix"]');
  await page.click('#btn-matrix-calc');
  await page.waitForTimeout(400);
  // "Groß anzeigen" vorhanden.
  assert.strictEqual(await page.locator('#btn-matrix-big').count(), 1, 'Button vorhanden');
  await page.click('#btn-matrix-big');
  await page.waitForTimeout(300);
  const mw = await page.evaluate(() => window.__stub.matrixWindow);
  assert.ok(mw && mw.opened, 'Matrix-Fenster wurde geöffnet');
  assert.ok(mw.data && mw.data.aList && mw.data.bList, 'Daten übergeben (aList/bList)');
  assert.ok(Array.isArray(mw.data.distances) && Array.isArray(mw.data.times), 'distances/times übergeben');
  assert.strictEqual(mw.data.aList.length, 1, '1 A-Adresse');
  assert.strictEqual(mw.data.bList.length, 1, '1 B-Adresse');
  await ctx.close();
});

// --- v0.8.9: Diagnose auf Abruf („Warum offen?") ----------------------------
// Eine „offene" Adresse, die nicht im Lauf-Log steht, war unerklärbar.
// Jetzt gibt es pro Adresse einen 🔎-Button, der die Diagnose für genau
// diese Adresse ausführt und in einem Dialog zeigt.

test('Diagnose: 🔎-Button erscheint bei „offen", NICHT bei „geocodet" (v0.8.9)', async () => {
  const state = {
    A: [
      { id: 1, set_name: 'A', ext_id: 'OK1', street: 'Hauptstraße 3', plz: '12345', ort: 'Beispiel', lat: 51.01, lon: 10.01, geocode_status: 'confirmed' },
      { id: 2, set_name: 'A', ext_id: 'OFF1', street: 'Fremde Straße 5', plz: '99999', ort: 'Nirgendwo', lat: null, lon: null, geocode_status: 'pending' },
    ],
    B: [],
    dataStatus: {
      bundeslaender: [], hasMaster: true, masterSize: 1048576, hasGraph: true,
      geoStreets: 10, geoHouseNumbers: 20,
      counts: { a: 2, b: 0, aGeo: 1, bGeo: 0 },
    },
  };
  const { ctx, page } = await newPage(state);
  await page.waitForTimeout(300);
  const items = page.locator('#addr-list .addr-item');
  assert.strictEqual(await items.count(), 2, '2 Adressen');
  // OK1 (geocodet): KEIN 🔎-Button.
  const okDiag = await items.nth(0).locator('[data-act=diag]').count();
  assert.strictEqual(okDiag, 0, 'geocodete Adresse hat keinen Diagnose-Button');
  // OFF1 (offen): 🔎-Button vorhanden.
  const offDiag = await items.nth(1).locator('[data-act=diag]').count();
  assert.strictEqual(offDiag, 1, 'offene Adresse hat Diagnose-Button');
  await ctx.close();
});

test('Diagnose: 🔎-Klick öffnet Dialog mit Diagnose-Zeilen (v0.8.9)', async () => {
  const state = {
    A: [
      { id: 2, set_name: 'A', ext_id: 'OFF1', street: 'Fremde Straße 5', plz: '99999', ort: 'Nirgendwo', lat: null, lon: null, geocode_status: 'pending' },
    ],
    B: [],
    dataStatus: {
      bundeslaender: [], hasMaster: true, masterSize: 1048576, hasGraph: true,
      geoStreets: 10, geoHouseNumbers: 20,
      counts: { a: 1, b: 0, aGeo: 0, bGeo: 0 },
    },
  };
  const { ctx, page } = await newPage(state);
  await page.waitForTimeout(300);
  await page.click('#addr-list [data-act=diag]');
  // Dialog öffnet sich.
  await page.waitForSelector('#dlg-geodiag[open]', { timeout: 5000 });
  // Adress-Label zeigt die Adresse.
  const addr = await page.textContent('#geodiag-addr');
  assert.ok(addr.includes('Fremde Straße 5'), 'Adress-Label: ' + addr);
  // Diagnose-Zeilen werden geladen (Stub liefert generische Diagnose).
  await page.waitForFunction(() => {
    const el = document.getElementById('geodiag-lines');
    return el && el.textContent.length > 0 && !el.textContent.includes('Wird geladen');
  }, { timeout: 5000 });
  const lines = await page.textContent('#geodiag-lines');
  assert.ok(/Suche: Straße="Fremde Straße 5"/.test(lines), 'Suche-zeile: ' + lines);
  assert.ok(/NICHT im Index gefunden/.test(lines), 'Fazit in den Zeilen');
  // Schließen funktioniert.
  await page.click('#geodiag-close');
  await page.waitForFunction(() => !document.getElementById('dlg-geodiag').open, { timeout: 3000 });
  await ctx.close();
});

test('Diagnose: 🔎-Dialog zeigt maßgeschneiderte Diagnose (no_plz_assignment, v0.8.9)', async () => {
  // S.diagnoseLines: maßgeschneiderte Diagnose für die Adresse (spiegelt
  // den Cölestin-Fall: Straße im Index, aber ohne PLZ/Ort).
  const state = {
    A: [
      { id: 5, set_name: 'A', ext_id: 'COEL', street: 'Cölestin-August-Just-Straße', plz: '99955', ort: 'Bad Tennstedt', lat: null, lon: null, geocode_status: 'pending' },
    ],
    B: [],
    diagnoseLines: [
      {
        addressId: 5, found: true, reason: 'no_plz_assignment',
        lines: [
          'Suche: Straße="Cölestin-August-Just-Straße"',
          'Index: 1 Straßen',
          '  Stufe "Name+PLZ+Ort": 0 Treffer',
          '  -> Straße IST im Index, aber OHNE passende PLZ/Ort (Grund: street_not_found)',
        ],
      },
    ],
    dataStatus: {
      bundeslaender: [], hasMaster: true, masterSize: 1048576, hasGraph: true,
      geoStreets: 1, geoHouseNumbers: 0,
      counts: { a: 1, b: 0, aGeo: 0, bGeo: 0 },
    },
  };
  const { ctx, page } = await newPage(state);
  await page.waitForTimeout(300);
  await page.click('#addr-list [data-act=diag]');
  await page.waitForSelector('#dlg-geodiag[open]', { timeout: 5000 });
  await page.waitForFunction(() => {
    const el = document.getElementById('geodiag-lines');
    return el && el.textContent.includes('IST im Index');
  }, { timeout: 5000 });
  const lines = await page.textContent('#geodiag-lines');
  assert.ok(/Straße IST im Index, aber OHNE passende PLZ\/Ort/.test(lines),
    'maßgeschneiderte Diagnose (no_plz_assignment): ' + lines);
  await ctx.close();
});

// --- v0.8.9: Bundesländer-Liste im Assistenten – alle 16 ohne Scrollen ------
// Die Zeilenabstände wurden verkleinert, damit idealerweise ALLE 16
// Bundesländer ohne Scrollen sichtbar sind.

const ALL_16_BLS = [
  { slug: 'baden-wuerttemberg', name: 'Baden-Württemberg' },
  { slug: 'bayern', name: 'Bayern' },
  { slug: 'berlin', name: 'Berlin' },
  { slug: 'brandenburg', name: 'Brandenburg' },
  { slug: 'bremen', name: 'Bremen' },
  { slug: 'hamburg', name: 'Hamburg' },
  { slug: 'hessen', name: 'Hessen' },
  { slug: 'mecklenburg-vorpommern', name: 'Mecklenburg-Vorpommern' },
  { slug: 'niedersachsen', name: 'Niedersachsen' },
  { slug: 'nordrhein-westfalen', name: 'Nordrhein-Westfalen' },
  { slug: 'rheinland-pfalz', name: 'Rheinland-Pfalz' },
  { slug: 'saarland', name: 'Saarland' },
  { slug: 'sachsen', name: 'Sachsen' },
  { slug: 'sachsen-anhalt', name: 'Sachsen-Anhalt' },
  { slug: 'schleswig-holstein', name: 'Schleswig-Holstein' },
  { slug: 'thueringen', name: 'Thüringen' },
];

test('Assistent: alle 16 Bundesländer ohne Scrollen sichtbar (v0.8.9)', async () => {
  const state = {
    ...FIXTURE_ADDRESSES,
    bundeslaender: ALL_16_BLS,
    dataStatus: {
      bundeslaender: [], hasMaster: false, masterSize: 0, hasGraph: false,
      geoStreets: 0, geoHouseNumbers: 0,
      counts: { a: 2, b: 1, aGeo: 0, bGeo: 0 },
    },
  };
  const { ctx, page } = await newPage(state);
  await page.click('#btn-open-wizard');
  await page.waitForSelector('#dlg-wizard[open]', { timeout: 5000 });
  await page.waitForSelector('#wiz-bl-list label', { timeout: 5000 });
  // Alle 16 Bundesländer sind gerendert.
  const labelCount = await page.locator('#wiz-bl-list label').count();
  assert.strictEqual(labelCount, 16, '16 Bundesländer gerendert');
  // Jedes Label liegt VOLLSTÄNDIG innerhalb des sichtbaren Bereichs der Liste
  // (kein Scrollen nötig): Label-Top >= List-Top UND Label-Bottom <= List-Bottom.
  const allVisible = await page.evaluate(() => {
    const wrap = document.getElementById('wiz-bl-list');
    const wr = wrap.getBoundingClientRect();
    let ok = 0, total = 0;
    for (const label of wrap.querySelectorAll('label')) {
      total++;
      const r = label.getBoundingClientRect();
      // 2px Toleranz für Rundungsfehler.
      if (r.top >= wr.top - 2 && r.bottom <= wr.bottom + 2) ok++;
    }
    return { ok, total, scrollH: wrap.scrollHeight, clientH: wrap.clientHeight };
  });
  assert.strictEqual(allVisible.ok, allVisible.total,
    `alle ${allVisible.total} Labels sichtbar ohne Scrollen (sichtbar: ${allVisible.ok})`);
  // Und die Liste scrollt NICHT (Inhalt passt in den sichtbaren Bereich).
  assert.ok(allVisible.scrollH <= allVisible.clientH + 2,
    'kein Scrollen nötig (scrollH ' + allVisible.scrollH + ' <= clientH ' + allVisible.clientH + ')');
  await ctx.close();
});

// ============================================================================
// v0.8.13: Manueller Pin (Backup, falls Geocoding nicht klappt)
// ============================================================================

test('Manueller Pin: 🖐-Button öffnet Dialog, Klick setzt Marker, Speichern -> Status „manuell“ (v0.8.13)', async () => {
  const state = {
    A: [
      { id: 1, set_name: 'A', ext_id: 'A1', street: 'Hauptstraße 3', plz: '12345', ort: 'Beispiel', lat: 51.01, lon: 10.01, geocode_status: 'confirmed' },
      { id: 2, set_name: 'A', ext_id: 'A2', street: 'Musterweg 2', plz: '54321', ort: 'Test', lat: null, lon: null, geocode_status: 'pending' },
    ],
    B: [
      { id: 3, set_name: 'B', ext_id: 'B1', street: 'Kundenallee 1', plz: '12345', ort: 'Beispiel', lat: 51.05, lon: 10.05, geocode_status: 'confirmed' },
    ],
    dataStatus: {
      bundeslaender: [], hasMaster: true, masterSize: 1048576, hasGraph: true,
      geoStreets: 10, geoHouseNumbers: 20,
      counts: { a: 2, b: 1, aGeo: 1, bGeo: 1 },
    },
  };
  const { ctx, page, errors } = await newPage(state);

  // 🖐-Button ist in der Adressliste vorhanden (beide Sets, jede Adresse).
  assert.strictEqual(await page.locator('#addr-list [data-act=pin]').count(), 2, '2 🖐-Buttons (A1, A2)');

  // A2 (pending, ohne Koordinaten) auswählen.
  await page.click('#addr-list [data-act=pin] >> nth=1');
  await page.waitForSelector('#dlg-manual-pin[open]', { timeout: 5000 });

  // Adress-Label zeigt die Adresse.
  const addr = await page.textContent('#manual-pin-addr');
  assert.ok(addr.includes('Musterweg 2'), 'Adress-Label: ' + addr);

  // Vor dem Klick: Koordinaten versteckt, Save-Button disabled.
  assert.ok(await page.locator('#manual-pin-coords.hidden').count() === 1, 'Koordinaten erst nach Klick');
  assert.ok(await page.locator('#manual-pin-save[disabled]').count() === 1, 'Save erst nach Klick aktiv');

  // Auf der Mini-Karte klicken -> Marker + Koordinaten + Save aktiv.
  // (Leaflet setzt die leaflet-container-Klasse auf das Element SELBST.)
  await page.waitForFunction(() =>
    document.getElementById('manual-pin-map').classList.contains('leaflet-container'), { timeout: 5000 });
  const mapBox = await page.locator('#manual-pin-map').boundingBox();
  assert.ok(mapBox, 'Mini-Karte gerendert');
  await page.mouse.click(mapBox.x + mapBox.width / 2, mapBox.y + mapBox.height / 2);
  await page.waitForTimeout(200);

  // Koordinaten werden angezeigt.
  const coords = await page.textContent('#manual-pin-coords');
  assert.ok(/-?\d+\.\d{6},\s*-?\d+\.\d{6}/.test(coords), 'Koordinaten-Format: ' + coords);
  assert.ok(await page.locator('#manual-pin-save:not([disabled])').count() === 1, 'Save nach Klick aktiv');

  // Marker ist gesetzt (🖐-Icon in der Karte).
  assert.ok(await page.locator('#manual-pin-map .manual-pin-marker').count() === 1, 'Marker sichtbar');

  // Speichern -> Dialog schließt, Status wird „manuell“.
  await page.click('#manual-pin-save');
  await page.waitForTimeout(300);
  assert.strictEqual(await page.locator('#dlg-manual-pin[open]').count(), 0, 'Dialog geschlossen');

  // In der Adressliste: A2 zeigt jetzt „manuell“.
  const sub = await page.locator('#addr-list .addr-item').nth(1).locator('.sub').textContent();
  assert.ok(sub.includes('manuell'), 'Status „manuell“ in Liste: ' + sub);

  // Stub-Adresse hat lat/lon + geocode_status='manual'.
  const stubA2 = await page.evaluate(() => window.__stub.addresses.A.find((a) => a.id === 2));
  assert.strictEqual(stubA2.geocode_status, 'manual', 'geocode_status=manual');
  assert.ok(stubA2.lat != null && stubA2.lon != null, 'lat/lon gesetzt');

  assert.ok(errors.filter((e) => !/tile\.openstreetmap|net::|Failed to load resource|ERR_/i.test(e)).length === 0,
    'keine JS-Fehler: ' + errors.join(' | '));
  await ctx.close();
});

test('Manueller Pin: Abbrechen ändert nichts (v0.8.13)', async () => {
  const state = {
    A: [
      { id: 2, set_name: 'A', ext_id: 'A2', street: 'Musterweg 2', plz: '54321', ort: 'Test', lat: null, lon: null, geocode_status: 'pending' },
    ],
    B: [],
    dataStatus: {
      bundeslaender: [], hasMaster: true, masterSize: 1048576, hasGraph: true,
      geoStreets: 10, geoHouseNumbers: 20,
      counts: { a: 1, b: 0, aGeo: 0, bGeo: 0 },
    },
  };
  const { ctx, page } = await newPage(state);
  await page.click('#addr-list [data-act=pin]');
  await page.waitForSelector('#dlg-manual-pin[open]', { timeout: 5000 });
  await page.click('#manual-pin-cancel');
  await page.waitForTimeout(200);
  assert.strictEqual(await page.locator('#dlg-manual-pin[open]').count(), 0, 'Dialog geschlossen');
  // Adresse unverändert.
  const stubA2 = await page.evaluate(() => window.__stub.addresses.A.find((a) => a.id === 2));
  assert.strictEqual(stubA2.geocode_status, 'pending', 'Status unverändert');
  assert.strictEqual(stubA2.lat, null, 'lat unverändert');
  await ctx.close();
});

// ============================================================================
// v0.8.13: Linke Leiste per Drag vergrößern/verkleinern
// ============================================================================

test('Sidebar-Resize: Handle vorhanden, Drag ändert Breite + localStorage (v0.8.13)', async () => {
  const { ctx, page } = await newPage();
  // Resizer-Handle vorhanden.
  assert.strictEqual(await page.locator('#sidebar-resizer').count(), 1, 'Resizer vorhanden');

  // Ausgangsbreite der Sidebar.
  const before = await page.evaluate(() => document.querySelector('.sidebar').getBoundingClientRect().width);
  assert.ok(before > 0, 'Sidebar hat Breite: ' + before);

  // Resizer-Box (für den Drag).
  const box = await page.locator('#sidebar-resizer').boundingBox();
  assert.ok(box, 'Resizer sichtbar');

  // Drag: 80px nach rechts -> Sidebar wird breiter.
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width / 2 + 80, box.y + box.height / 2, { steps: 5 });
  await page.mouse.up();
  await page.waitForTimeout(200);

  const after = await page.evaluate(() => document.querySelector('.sidebar').getBoundingClientRect().width);
  assert.ok(after > before + 50, 'Sidebar breiter nach Drag: ' + before + ' -> ' + after);

  // Breite wird in localStorage persistiert.
  const saved = await page.evaluate(() => localStorage.getItem('sidebarWidth'));
  assert.ok(saved && parseInt(saved, 10) > 0, 'localStorage sidebarWidth: ' + saved);

  // body.resizing ist nach dem Drag wieder entfernt.
  assert.strictEqual(await page.locator('body.resizing').count(), 0, 'resizing-Klasse entfernt');
  await ctx.close();
});

test('Sidebar-Resize: Persistierte Breite wird beim Laden wiederhergestellt (v0.8.13)', async () => {
  const ctx = await browser.newContext({ viewport: { width: 1400, height: 900 } });
  await ctx.addInitScript(stubCode(FIXTURE_ADDRESSES));
  // Persistierte Breite VOR dem Laden setzen.
  await ctx.addInitScript(() => { localStorage.setItem('sidebarWidth', '500'); });
  const page = await ctx.newPage();
  await page.route('**/*', (route) => {
    const u = route.request().url();
    if (u.startsWith('http://127.0.0.1:')) return route.continue();
    return route.abort();
  });
  await page.goto(`http://127.0.0.1:${server.port}/index.html`, { waitUntil: 'load' });
  await page.waitForTimeout(300);
  const w = await page.evaluate(() => document.querySelector('.sidebar').getBoundingClientRect().width);
  assert.ok(Math.abs(w - 500) < 5, 'Sidebar-Breite ~500px wiederhergestellt: ' + w);
  await ctx.close();
});

// ============================================================================
// v0.8.13: Matrix-Sortierung (Klick auf Zeilen-/Spaltenkopf)
// ============================================================================

test('Matrix-Sortierung: Kopf-Klick sortiert, erneuter Klick dreht Richtung, Reset (v0.8.13)', async () => {
  const state = {
    A: [
      { id: 1, set_name: 'A', ext_id: 'A1', street: 'Hauptstraße 3', plz: '12345', ort: 'Beispiel', lat: 51.01, lon: 10.01, geocode_status: 'confirmed' },
      { id: 2, set_name: 'A', ext_id: 'A2', street: 'Musterweg 2', plz: '54321', ort: 'Test', lat: 51.02, lon: 10.02, geocode_status: 'confirmed' },
    ],
    B: [
      { id: 3, set_name: 'B', ext_id: 'B1', street: 'Kundenallee 1', plz: '12345', ort: 'Beispiel', lat: 51.05, lon: 10.05, geocode_status: 'confirmed' },
      { id: 4, set_name: 'B', ext_id: 'B2', street: 'Kundenallee 2', plz: '12345', ort: 'Beispiel', lat: 51.06, lon: 10.06, geocode_status: 'confirmed' },
      { id: 5, set_name: 'B', ext_id: 'B3', street: 'Kundenallee 3', plz: '12345', ort: 'Beispiel', lat: 51.07, lon: 10.07, geocode_status: 'confirmed' },
    ],
    // Unterschiedliche Abstände (2D-Array) für den Sortier-Test.
    // Zeile A1 (index 0): B1=1000, B2=3000, B3=2000  -> sortiert: B1, B3, B2
    // Zeile A2 (index 1): B1=5000, B2=1000, B3=4000  -> sortiert: B2, B3, B1
    matrixDistances: [
      [1000, 3000, 2000],
      [5000, 1000, 4000],
    ],
    dataStatus: {
      bundeslaender: [], hasMaster: true, masterSize: 1048576, hasGraph: true,
      geoStreets: 10, geoHouseNumbers: 20,
      counts: { a: 2, b: 3, aGeo: 2, bGeo: 3 },
    },
  };
  const { ctx, page } = await newPage(state);
  await page.click('[data-tab="matrix"]');
  await page.click('#btn-matrix-calc');
  await page.waitForSelector('#matrix-wrap table', { timeout: 5000 });

  // Ausgangszustand: Spalten in Originalreihenfolge B1, B2, B3.
  const colOrder = async () => (await page.locator('#matrix-wrap th.colhead').allTextContents()).map((t) => t.trim().split(' ')[0]);
  assert.deepStrictEqual(await colOrder(), ['B1', 'B2', 'B3'], 'Ausgang: B1, B2, B3');

  // Klick auf Zeilenkopf A1 (data-row=0) -> Spalten sortieren nach km in Zeile A1.
  await page.click('#matrix-wrap th.rowhead[data-row="0"]');
  await page.waitForTimeout(100);
  assert.deepStrictEqual(await colOrder(), ['B1', 'B3', 'B2'], 'Sortiert nach A1: B1(1), B3(2), B2(3)');

  // Sortier-Hinweis ist sichtbar.
  assert.ok(await page.locator('#matrix-wrap .matrix-sort-hint').count() === 1, 'Sortier-Hinweis sichtbar');
  const hint = await page.textContent('#matrix-wrap .matrix-sort-hint');
  assert.ok(hint.includes('aufsteigend'), 'Hinweis „aufsteigend“: ' + hint);

  // Erneuter Klick auf denselben Kopf -> Richtung wechseln (absteigend).
  await page.click('#matrix-wrap th.rowhead[data-row="0"]');
  await page.waitForTimeout(100);
  assert.deepStrictEqual(await colOrder(), ['B2', 'B3', 'B1'], 'Absteigend: B2(3), B3(2), B1(1)');
  const hint2 = await page.textContent('#matrix-wrap .matrix-sort-hint');
  assert.ok(hint2.includes('absteigend'), 'Hinweis „absteigend“: ' + hint2);

  // Klick auf Spaltenkopf B2 (data-col=1) -> Zeilen sortieren nach km in Spalte B2.
  // Spalte B2 (index 1): A1=3000, A2=1000 -> sortiert aufsteigend: A2, A1.
  await page.click('#matrix-wrap th.colhead[data-col="1"]');
  await page.waitForTimeout(100);
  const rowOrder = await page.locator('#matrix-wrap th.rowhead').allTextContents();
  assert.deepStrictEqual(rowOrder.map((t) => t.trim().split(' ')[0]), ['A2', 'A1'], 'Zeilen sortiert nach Spalte B2: A2(1), A1(3)');

  // Reset-Button -> zurück zur Originalreihenfolge.
  await page.click('#matrix-wrap .matrix-sort-reset');
  await page.waitForTimeout(100);
  assert.deepStrictEqual(await colOrder(), ['B1', 'B2', 'B3'], 'Nach Reset: B1, B2, B3');
  assert.strictEqual(await page.locator('#matrix-wrap .matrix-sort-hint').count(), 0, 'Hinweis weg nach Reset');

  await ctx.close();
});

test('Matrix-Sortierung: null (nicht erreichbar) kommt ans Ende (v0.8.13)', async () => {
  const state = {
    A: [
      { id: 1, set_name: 'A', ext_id: 'A1', street: 'Hauptstraße 3', plz: '12345', ort: 'Beispiel', lat: 51.01, lon: 10.01, geocode_status: 'confirmed' },
    ],
    B: [
      { id: 3, set_name: 'B', ext_id: 'B1', street: 'Kundenallee 1', plz: '12345', ort: 'Beispiel', lat: 51.05, lon: 10.05, geocode_status: 'confirmed' },
      { id: 4, set_name: 'B', ext_id: 'B2', street: 'Kundenallee 2', plz: '12345', ort: 'Beispiel', lat: 51.06, lon: 10.06, geocode_status: 'confirmed' },
      { id: 5, set_name: 'B', ext_id: 'B3', street: 'Kundenallee 3', plz: '12345', ort: 'Beispiel', lat: 51.07, lon: 10.07, geocode_status: 'confirmed' },
    ],
    // B2 ist nicht erreichbar (null) -> muss ans Ende.
    matrixDistances: [
      [2000, null, 1000],
    ],
    dataStatus: {
      bundeslaender: [], hasMaster: true, masterSize: 1048576, hasGraph: true,
      geoStreets: 10, geoHouseNumbers: 20,
      counts: { a: 1, b: 3, aGeo: 1, bGeo: 3 },
    },
  };
  const { ctx, page } = await newPage(state);
  await page.click('[data-tab="matrix"]');
  await page.click('#btn-matrix-calc');
  await page.waitForSelector('#matrix-wrap table', { timeout: 5000 });
  await page.click('#matrix-wrap th.rowhead[data-row="0"]');
  await page.waitForTimeout(100);
  const colOrder = (await page.locator('#matrix-wrap th.colhead').allTextContents()).map((t) => t.trim().split(' ')[0]);
  assert.deepStrictEqual(colOrder, ['B3', 'B1', 'B2'], 'null ans Ende: B3(1), B1(2), B2(null)');
  await ctx.close();
});

// ============================================================================
// v0.8.13: Matrix-Sticky (Kopfzeile + erste Spalte fixiert beim Scrollen)
// ============================================================================

test('Matrix-Sticky: CSS position:sticky für Kopfzeile + erste Spalte (v0.8.13)', async () => {
  const { ctx, page } = await newPage();
  await page.click('[data-tab="matrix"]');
  await page.click('#btn-matrix-calc');
  await page.waitForSelector('#matrix-wrap table', { timeout: 5000 });

  // CSS-Prüfung via getComputedStyle.
  const sticky = await page.evaluate(() => {
    const corner = document.querySelector('#matrix-wrap th.corner');
    const colhead = document.querySelector('#matrix-wrap th.colhead');
    const rowhead = document.querySelector('#matrix-wrap th.rowhead');
    const table = document.querySelector('#matrix-wrap table');
    return {
      cornerPos: corner ? getComputedStyle(corner).position : null,
      cornerTop: corner ? getComputedStyle(corner).top : null,
      cornerLeft: corner ? getComputedStyle(corner).left : null,
      colheadPos: colhead ? getComputedStyle(colhead).position : null,
      colheadTop: colhead ? getComputedStyle(colhead).top : null,
      rowheadPos: rowhead ? getComputedStyle(rowhead).position : null,
      rowheadLeft: rowhead ? getComputedStyle(rowhead).left : null,
      rowheadTop: rowhead ? getComputedStyle(rowhead).top : null,
      tableCollapse: table ? getComputedStyle(table).borderCollapse : null,
    };
  });
  assert.strictEqual(sticky.cornerPos, 'sticky', 'corner: position sticky');
  assert.strictEqual(sticky.cornerTop, '0px', 'corner: top 0');
  assert.strictEqual(sticky.cornerLeft, '0px', 'corner: left 0');
  assert.strictEqual(sticky.colheadPos, 'sticky', 'colhead: position sticky');
  assert.strictEqual(sticky.colheadTop, '0px', 'colhead: top 0 (Kopfzeile fixiert)');
  assert.strictEqual(sticky.rowheadPos, 'sticky', 'rowhead: position sticky');
  assert.strictEqual(sticky.rowheadLeft, '0px', 'rowhead: left 0 (erste Spalte fixiert)');
  assert.strictEqual(sticky.rowheadTop, 'auto', 'rowhead: top auto (klebt NUR nach links)');
  assert.strictEqual(sticky.tableCollapse, 'separate', 'table: border-collapse separate (für sticky Borders)');
  await ctx.close();
});

// ============================================================================
// v0.8.13: matrix.html (eigenständiges Fenster) – Sortierung + Sticky
// ============================================================================

test('matrix.html: Sortierung + Sticky im eigenständigen Fenster (v0.8.13)', async () => {
  const state = {
    matrixData: {
      aList: [
        { id: 1, ext_id: 'A1', street: 'Hauptstraße 3' },
        { id: 2, ext_id: 'A2', street: 'Musterweg 2' },
      ],
      bList: [
        { id: 3, ext_id: 'B1', street: 'Kundenallee 1' },
        { id: 4, ext_id: 'B2', street: 'Kundenallee 2' },
        { id: 5, ext_id: 'B3', street: 'Kundenallee 3' },
      ],
      distances: [
        [1000, 3000, 2000],
        [5000, 1000, 4000],
      ],
      times: [
        [60, 180, 120],
        [300, 60, 240],
      ],
    },
  };
  const ctx = await browser.newContext({ viewport: { width: 1400, height: 900 } });
  await ctx.addInitScript(stubCode(state));
  const page = await ctx.newPage();
  await page.route('**/*', (route) => {
    const u = route.request().url();
    if (u.startsWith('http://127.0.0.1:')) return route.continue();
    return route.abort();
  });
  await page.goto(`http://127.0.0.1:${server.port}/matrix.html`, { waitUntil: 'load' });
  await page.waitForSelector('#matrix-big table', { timeout: 5000 });

  // Ausgangszustand: B1, B2, B3.
  const colOrder = async () => (await page.locator('#matrix-big th.colhead').allTextContents()).map((t) => t.trim().split(' ')[0]);
  assert.deepStrictEqual(await colOrder(), ['B1', 'B2', 'B3'], 'Ausgang: B1, B2, B3');

  // Klick auf Zeilenkopf A1 -> Spalten sortieren (B1, B3, B2).
  await page.click('#matrix-big th.rowhead[data-row="0"]');
  await page.waitForTimeout(100);
  assert.deepStrictEqual(await colOrder(), ['B1', 'B3', 'B2'], 'Sortiert nach A1');

  // Sticky-CSS in matrix.html.
  const sticky = await page.evaluate(() => {
    const corner = document.querySelector('#matrix-big th.corner');
    const colhead = document.querySelector('#matrix-big th.colhead');
    const rowhead = document.querySelector('#matrix-big th.rowhead');
    const table = document.querySelector('#matrix-big table');
    return {
      cornerPos: corner ? getComputedStyle(corner).position : null,
      colheadTop: colhead ? getComputedStyle(colhead).top : null,
      rowheadLeft: rowhead ? getComputedStyle(rowhead).left : null,
      rowheadTop: rowhead ? getComputedStyle(rowhead).top : null,
      tableCollapse: table ? getComputedStyle(table).borderCollapse : null,
    };
  });
  assert.strictEqual(sticky.cornerPos, 'sticky', 'corner sticky');
  assert.strictEqual(sticky.colheadTop, '0px', 'colhead top 0');
  assert.strictEqual(sticky.rowheadLeft, '0px', 'rowhead left 0');
  assert.strictEqual(sticky.rowheadTop, 'auto', 'rowhead top auto');
  assert.strictEqual(sticky.tableCollapse, 'separate', 'border-collapse separate');

  await ctx.close();
});

// ============================================================================
// v0.8.14: Daten-Update mit Phasen-Fortschritt (Balken bleibt sichtbar)
// ============================================================================

test('Daten-Update: Fortschrittsbalken + Phasen-Text bleibt über alle Phasen sichtbar (v0.8.14)', async () => {
  const state = {
    ...FIXTURE_ADDRESSES,
    emitUpdateProgress: true,
    applyTickMs: 20,
  };
  const { ctx, page } = await newPage(state);
  await page.click('[data-tab="daten"]');
  // Update auslösen (Bestätigungs-Dialog akzeptieren).
  await page.click('#btn-update');
  await page.click('#dlg-confirm-ok');
  // Während des Updates: Balken + Phasen-Text sichtbar (Graph-Phase).
  await page.waitForSelector('#osm-phase:not(.hidden)', { timeout: 5000 });
  const phaseVisible = await page.evaluate(() => ({
    barHidden: document.getElementById('osm-progress').classList.contains('hidden'),
    phaseHidden: document.getElementById('osm-phase').classList.contains('hidden'),
    phaseText: document.getElementById('osm-phase').textContent,
  }));
  assert.strictEqual(phaseVisible.barHidden, false, 'Balken sichtbar während Update');
  assert.strictEqual(phaseVisible.phaseHidden, false, 'Phasen-Text sichtbar');
  assert.ok(phaseVisible.phaseText.length > 0, 'Phasen-Text gefüllt: ' + phaseVisible.phaseText);
  // Nach dem Update: Zeitstempel + Routing.
  await page.waitForTimeout(300);
  const st = await page.evaluate(() => ({
    last: window.__stub.lastDataUpdate,
    routing: window.__stub.routingStatus.running,
  }));
  assert.ok(st.last, 'Zeitstempel gesetzt');
  assert.strictEqual(st.routing, true, 'Routing läuft');
  await ctx.close();
});

// ============================================================================
// v0.8.14: „Routen anzeigen" vorbelegt + Karten-Checkboxen persistiert
// ============================================================================

test('Karten-Controls: „Routen anzeigen" ist vorbelegt (v0.8.14)', async () => {
  const { ctx, page } = await newPage();
  const checked = await page.isChecked('#chk-routes');
  assert.strictEqual(checked, true, '„Routen anzeigen" vorbelegt');
  await ctx.close();
});

test('Karten-Controls: Auswahl wird in localStorage gemerkt (v0.8.14)', async () => {
  const ctx = await browser.newContext({ viewport: { width: 1400, height: 900 } });
  await ctx.addInitScript(stubCode(FIXTURE_ADDRESSES));
  const page = await ctx.newPage();
  await page.route('**/*', (route) => {
    const u = route.request().url();
    if (u.startsWith('http://127.0.0.1:')) return route.continue();
    return route.abort();
  });
  await page.goto(`http://127.0.0.1:${server.port}/index.html`, { waitUntil: 'load' });
  await page.waitForTimeout(300);
  // „Routen anzeigen" abwählen -> wird gemerkt.
  await page.uncheck('#chk-routes');
  await page.waitForTimeout(100);
  const saved = await page.evaluate(() => JSON.parse(localStorage.getItem('mapControls') || 'null'));
  assert.ok(saved && saved['chk-routes'] === false, 'Abwahl gemerkt: ' + JSON.stringify(saved));
  await ctx.close();
});

// ============================================================================
// v0.8.14: Matrix überlebt den Neustart (aus dem Cache wiederhergestellt)
// ============================================================================

test('Matrix: wird nach Neustart aus dem Cache wiederhergestellt (v0.8.14)', async () => {
  const state = {
    ...FIXTURE_ADDRESSES,
    // Eine vollständige gecachte Matrix für die geocodeten Adressen (A1×B1).
    matrixCache: {
      distances: [[12345]],
      times: [[1800]],
    },
  };
  const { ctx, page } = await newPage(state);
  // Nach dem Init wird die Matrix automatisch aus dem Cache geladen.
  // (Der Matrix-Tab ist inaktiv -> Table vorhanden, aber unsichtbar.)
  await page.waitForSelector('#matrix-wrap table', { timeout: 5000, state: 'attached' });
  const cell = await page.locator('#matrix-wrap td').first().textContent();
  assert.ok(cell.includes('12.3'), 'Matrix-Zelle aus Cache: ' + cell);
  await ctx.close();
});

test('Matrix: ohne Cache bleibt das Panel leer (v0.8.14)', async () => {
  const state = { ...FIXTURE_ADDRESSES };
  const { ctx, page } = await newPage(state);
  await page.waitForTimeout(300);
  // Kein Cache -> kein Table (Panel bleibt leer, wie vor v0.8.14).
  assert.strictEqual(await page.locator('#matrix-wrap table').count(), 0, 'kein Table ohne Cache');
  await ctx.close();
});

// ============================================================================
// v0.8.14: "Neu berechnen" (Cache ignorieren) – für gecachte NULL-Werte
// ============================================================================

test('Matrix: „Neu berechnen" ignoriert den Cache (v0.8.14)', async () => {
  const state = { ...FIXTURE_ADDRESSES };
  const { ctx, page } = await newPage(state);
  await page.click('[data-tab="matrix"]');
  // Button vorhanden.
  assert.strictEqual(await page.locator('#btn-matrix-recalc').count(), 1, 'Button vorhanden');
  // „Neu berechnen" -> useCache=false wird an den Main durchgereicht.
  await page.click('#btn-matrix-recalc');
  await page.waitForSelector('#matrix-wrap table', { timeout: 5000 });
  const useCache = await page.evaluate(() => window.__stub.lastMatrixUseCache);
  assert.strictEqual(useCache, false, '„Neu berechnen" -> useCache=false');
  // Zum Vergleich: „Matrix berechnen" -> useCache=true.
  await page.click('#btn-matrix-calc');
  await page.waitForTimeout(200);
  const useCache2 = await page.evaluate(() => window.__stub.lastMatrixUseCache);
  assert.strictEqual(useCache2, true, '„Matrix berechnen" -> useCache=true');
  await ctx.close();
});

// ============================================================================
// v0.8.20: Update-Intervall, Download=Update, Name/Zielscheibe, Überschreiben
// ============================================================================

test('Update-Intervall: Standard 30 Tage (v0.8.20)', async () => {
  const { ctx, page } = await newPage();
  const s = await page.evaluate(() => window.__stub.settings);
  assert.strictEqual(s.updateIntervalDays, 30, 'Setting 30 Tage');
  const info = await page.evaluate(() => window.__stub.api.dataUpdateInfo());
  assert.strictEqual(info.intervalDays, 30, 'dataUpdateInfo 30 Tage');
  await ctx.close();
});

test('Download = Update: „Update fällig" nicht sofort nach Download (v0.8.20)', async () => {
  const state = { ...FIXTURE_ADDRESSES };
  const { ctx, page } = await newPage(state);
  // Vorher: noch nie aktualisiert -> fällig.
  let info = await page.evaluate(() => window.__stub.api.dataUpdateInfo());
  assert.strictEqual(info.due, true, 'vorher fällig');
  // Download ausführen (spiegelt Assistent/Daten-Tab) -> setzt lastDataUpdate.
  await page.evaluate(() => window.__stub.api.downloadBundeslaender(['thueringen']));
  info = await page.evaluate(() => window.__stub.api.dataUpdateInfo());
  assert.ok(info.last, 'Zeitstempel gesetzt');
  assert.strictEqual(info.due, false, 'nach Download NICHT mehr fällig');
  await ctx.close();
});

test('Adresszeile: Name = Standort anzeigen, Zielscheibe = geocoden (v0.8.20)', async () => {
  const state = { ...FIXTURE_ADDRESSES };
  const { ctx, page } = await newPage(state);
  // Zielscheibe ist jetzt data-act=geocode (vorher data-act=filter).
  assert.strictEqual(await page.locator('#addr-list [data-act=geocode]').count(), 2, '2 Zielscheiben (geocode)');
  assert.strictEqual(await page.locator('#addr-list [data-act=filter]').count(), 0, 'kein filter-Button mehr');
  // Klick auf den NAMED (A1, geocodet) -> Standort anzeigen (Filter-Info).
  await clickAddrInfo(page, 0);
  await page.waitForSelector('#filter-info:not(.hidden)', { timeout: 5000 });
  const info = await page.textContent('#filter-info');
  assert.ok(info.includes('A1'), 'Filter zeigt A1: ' + info);
  await ctx.close();
});

test('Einzelfall-Geocoden: Warnung vor Überschreiben (v0.8.20)', async () => {
  const state = { ...FIXTURE_ADDRESSES };
  const { ctx, page } = await newPage(state);
  // A1 ist bereits geocodet (confirmed). Zielscheibe klicken -> Warnung.
  // v0.8.24: Bestätigungs-Dialog (App-Design) statt natives confirm.
  await page.locator('#addr-list .addr-item').first().locator('[data-act=geocode]').click();
  await page.waitForSelector('#dlg-confirm[open]', { timeout: 5000 });
  const warnText = await page.textContent('#dlg-confirm-text');
  assert.ok(/überschrieben/i.test(warnText), 'Warnung vor Überschreiben: ' + warnText);
  await page.click('#dlg-confirm-ok');
  await page.waitForTimeout(300);
  const a1 = await page.evaluate(() => window.__stub.addresses.A.find((x) => x.id === 1));
  assert.strictEqual(a1.geocode_status, 'confirmed', 'A1 geocodet');
  await ctx.close();
});

// v0.8.24: Adresse löschen -> Bestätigungs-Dialog im App-Design (statt
// natives window.confirm). "Löschen" entfernt die Adresse, "Abbrechen"
// lässt sie bestehen.
test('Adresse löschen: Bestätigungs-Dialog (v0.8.24)', async () => {
  const state = { ...FIXTURE_ADDRESSES };
  const { ctx, page } = await newPage(state);
  // 🗑 klicken -> Bestätigungs-Dialog (App-Design, nicht Windows-Style).
  await page.locator('#addr-list .addr-item').first().locator('[data-act=del]').click();
  await page.waitForSelector('#dlg-confirm[open]', { timeout: 5000 });
  const title = await page.textContent('#dlg-confirm-title');
  const text = await page.textContent('#dlg-confirm-text');
  assert.match(title, /löschen/i, 'Titel: ' + title);
  assert.ok(text.includes('A1'), 'Text nennt die Adresse (A1): ' + text);
  // Erst Abbrechen -> Adresse bleibt.
  await page.click('#dlg-confirm-cancel');
  await page.waitForTimeout(200);
  let count = await page.evaluate(() => window.__stub.addresses.A.length);
  assert.strictEqual(count, 2, 'nach Abbrechen: 2 Adressen (nichts gelöscht)');
  // Erneut löschen -> jetzt "Löschen" -> Adresse weg.
  await page.locator('#addr-list .addr-item').first().locator('[data-act=del]').click();
  await page.waitForSelector('#dlg-confirm[open]', { timeout: 5000 });
  await page.click('#dlg-confirm-ok');
  await page.waitForTimeout(300);
  count = await page.evaluate(() => window.__stub.addresses.A.length);
  assert.strictEqual(count, 1, 'nach Löschen: 1 Adresse');
  await ctx.close();
});

// v0.8.31: „Alles löschen" – leert das aktive Set (A oder B) mit
// Bestätigungs-Dialog + Backup-Hinweis.
test('Alles löschen: Bestätigungs-Dialog mit Backup-Hinweis (v0.8.31)', async () => {
  const state = { ...FIXTURE_ADDRESSES };
  const { ctx, page } = await newPage(state);
  // Aktives Set ist A (2 Adressen).
  await page.click('#btn-clear-set');
  await page.waitForSelector('#dlg-confirm[open]', { timeout: 5000 });
  const title = await page.textContent('#dlg-confirm-title');
  const text = await page.textContent('#dlg-confirm-text');
  assert.match(title, /Set A/, 'Titel nennt Set A: ' + title);
  assert.ok(text.includes('2'), 'Text nennt die Anzahl (2): ' + text);
  assert.match(text, /Backup/i, 'Text enthält Backup-Hinweis: ' + text);
  assert.match(text, /nicht rückgängig/i, 'Text warnt vor Irreversibilität: ' + text);
  // Abbrechen -> nichts gelöscht.
  await page.click('#dlg-confirm-cancel');
  await page.waitForTimeout(200);
  const countA = await page.evaluate(() => window.__stub.addresses.A.length);
  assert.strictEqual(countA, 2, 'nach Abbrechen: Set A unverändert (2)');
  await ctx.close();
});

test('Alles löschen: löscht alle Einträge des aktiven Sets (v0.8.31)', async () => {
  const state = { ...FIXTURE_ADDRESSES };
  const { ctx, page } = await newPage(state);
  // Set A hat 2, Set B hat 1. Aktives Set = A.
  await page.click('#btn-clear-set');
  await page.waitForSelector('#dlg-confirm[open]', { timeout: 5000 });
  await page.click('#dlg-confirm-ok');
  await page.waitForTimeout(300);
  const countA = await page.evaluate(() => window.__stub.addresses.A.length);
  const countB = await page.evaluate(() => window.__stub.addresses.B.length);
  assert.strictEqual(countA, 0, 'Set A ist leer');
  assert.strictEqual(countB, 1, 'Set B bleibt unverändert (1)');
  // Adressliste ist leer.
  const rows = await page.locator('#addr-list .addr-item').count();
  assert.strictEqual(rows, 0, 'Adressliste zeigt keine Einträge');
  await ctx.close();
});

test('Alles löschen: wirkt auf Set B nach Umschalten (v0.8.31)', async () => {
  const state = { ...FIXTURE_ADDRESSES };
  const { ctx, page } = await newPage(state);
  // Auf Set B umschalten (1 Adresse).
  await page.click('#setB');
  await page.click('#btn-clear-set');
  await page.waitForSelector('#dlg-confirm[open]', { timeout: 5000 });
  const title = await page.textContent('#dlg-confirm-title');
  assert.match(title, /Set B/, 'Titel nennt Set B: ' + title);
  await page.click('#dlg-confirm-ok');
  await page.waitForTimeout(300);
  const countA = await page.evaluate(() => window.__stub.addresses.A.length);
  const countB = await page.evaluate(() => window.__stub.addresses.B.length);
  assert.strictEqual(countA, 2, 'Set A bleibt unverändert (2)');
  assert.strictEqual(countB, 0, 'Set B ist leer');
  await ctx.close();
});

test('Alles löschen: leeres Set -> Hinweis, kein Dialog (v0.8.31)', async () => {
  const state = {
    addresses: { A: [], B: [] },
    dataStatus: { bundeslaender: [], hasMaster: true, masterSize: 1048576, hasGraph: true, geoStreets: 10, geoHouseNumbers: 20, counts: { a: 0, b: 0, aGeo: 0, bGeo: 0 } },
  };
  const { ctx, page } = await newPage(state);
  // Set A ist leer -> kein Bestätigungs-Dialog, nur ein Toast.
  await page.click('#btn-clear-set');
  await page.waitForTimeout(300);
  const dlgOpen = await page.evaluate(() => {
    const d = document.getElementById('dlg-confirm');
    return d && d.open;
  });
  assert.strictEqual(dlgOpen, false, 'kein Dialog bei leerem Set');
  const toastText = await page.textContent('#toast');
  assert.match(toastText, /bereits leer/i, 'Toast meldet „bereits leer": ' + toastText);
  await ctx.close();
});

test('Gesamt-Geocoden: Überschreib-Dialog (nur offene / alle / abbrechen) (v0.8.20)', async () => {
  // A1 confirmed (bestehend), A2 pending, B leer -> exactly 1 bereits geocodet.
  const state = {
    A: [
      { id: 1, set_name: 'A', ext_id: 'A1', street: 'Hauptstraße 3', plz: '12345', ort: 'Beispiel', lat: 51.01, lon: 10.01, geocode_status: 'confirmed' },
      { id: 2, set_name: 'A', ext_id: 'A2', street: 'Musterweg 2', plz: '54321', ort: 'Test', lat: null, lon: null, geocode_status: 'pending' },
    ],
    B: [],
    dataStatus: { bundeslaender: [], hasMaster: true, masterSize: 1048576, hasGraph: true, geoStreets: 10, geoHouseNumbers: 20, counts: { a: 2, b: 0, aGeo: 1, bGeo: 0 } },
  };
  const { ctx, page } = await newPage(state);
  await page.click('#btn-geocode');
  // Dialog erscheint (A1 ist bereits geocodet).
  await page.waitForSelector('#dlg-geo-overwrite[open]', { timeout: 5000 });
  const text = await page.textContent('#geo-overwrite-text');
  assert.ok(/1 Adresse/i.test(text), 'Dialog nennt 1 bestehende: ' + text);
  // "Alle neu geocodieren" -> A1 wird überschrieben (neue Koordinaten).
  await page.click('#geo-overwrite-all');
  await page.waitForTimeout(300);
  const a1 = await page.evaluate(() => window.__stub.addresses.A.find((x) => x.id === 1));
  assert.ok(Math.abs(a1.lat - 51.01) > 0.01, 'A1 überschrieben (neue Koordinaten): ' + a1.lat);
  const a2 = await page.evaluate(() => window.__stub.addresses.A.find((x) => x.id === 2));
  assert.strictEqual(a2.geocode_status, 'confirmed', 'A2 geocodet');
  await ctx.close();
});

test('Gesamt-Geocoden: „Nur offene" belässt bestehende Kodierung (v0.8.20)', async () => {
  const state = {
    A: [
      { id: 1, set_name: 'A', ext_id: 'A1', street: 'Hauptstraße 3', plz: '12345', ort: 'Beispiel', lat: 51.01, lon: 10.01, geocode_status: 'confirmed' },
      { id: 2, set_name: 'A', ext_id: 'A2', street: 'Musterweg 2', plz: '54321', ort: 'Test', lat: null, lon: null, geocode_status: 'pending' },
    ],
    B: [],
    dataStatus: { bundeslaender: [], hasMaster: true, masterSize: 1048576, hasGraph: true, geoStreets: 10, geoHouseNumbers: 20, counts: { a: 2, b: 0, aGeo: 1, bGeo: 0 } },
  };
  const { ctx, page } = await newPage(state);
  await clickGeocode(page, 'open');
  await page.waitForTimeout(300);
  const a1 = await page.evaluate(() => window.__stub.addresses.A.find((x) => x.id === 1));
  assert.strictEqual(a1.lat, 51.01, 'A1 UNVERÄNDERT (nur offene geocodiert)');
  const a2 = await page.evaluate(() => window.__stub.addresses.A.find((x) => x.id === 2));
  assert.strictEqual(a2.geocode_status, 'confirmed', 'A2 geocodet');
  await ctx.close();
});

test('Gesamt-Geocoden: „Abbrechen" ändert nichts (v0.8.20)', async () => {
  const state = {
    A: [
      { id: 1, set_name: 'A', ext_id: 'A1', street: 'Hauptstraße 3', plz: '12345', ort: 'Beispiel', lat: 51.01, lon: 10.01, geocode_status: 'confirmed' },
      { id: 2, set_name: 'A', ext_id: 'A2', street: 'Musterweg 2', plz: '54321', ort: 'Test', lat: null, lon: null, geocode_status: 'pending' },
    ],
    B: [],
    dataStatus: { bundeslaender: [], hasMaster: true, masterSize: 1048576, hasGraph: true, geoStreets: 10, geoHouseNumbers: 20, counts: { a: 2, b: 0, aGeo: 1, bGeo: 0 } },
  };
  const { ctx, page } = await newPage(state);
  await clickGeocode(page, 'cancel');
  await page.waitForTimeout(300);
  const a2 = await page.evaluate(() => window.__stub.addresses.A.find((x) => x.id === 2));
  assert.strictEqual(a2.geocode_status, 'pending', 'A2 bleibt offen (abgebrochen)');
  assert.strictEqual(a2.lat, null, 'A2 keine Koordinaten');
  await ctx.close();
});

test('Manueller Pin: Warnung vor Überschreiben (v0.8.20)', async () => {
  const state = { ...FIXTURE_ADDRESSES };
  const { ctx, page } = await newPage(state);
  // A1 ist geocodet. 🖐 klicken -> Karte klicken -> Speichern -> Warnung.
  await page.locator('#addr-list .addr-item').first().locator('[data-act=pin]').click();
  await page.waitForSelector('#dlg-manual-pin[open]', { timeout: 5000 });
  await page.waitForFunction(() => document.getElementById('manual-pin-map').classList.contains('leaflet-container'), { timeout: 5000 });
  const box = await page.locator('#manual-pin-map').boundingBox();
  await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
  await page.waitForTimeout(200);
  // Speichern -> Warnung (A1 ist bereits geocodet).
  // v0.8.24: Bestätigungs-Dialog (App-Design) statt natives confirm.
  await page.click('#manual-pin-save');
  await page.waitForSelector('#dlg-confirm[open]', { timeout: 5000 });
  const warnText = await page.textContent('#dlg-confirm-text');
  assert.ok(/überschrieben/i.test(warnText), 'Warnung vor Überschreiben: ' + warnText);
  await page.click('#dlg-confirm-ok');
  await page.waitForTimeout(300);
  const a1 = await page.evaluate(() => window.__stub.addresses.A.find((x) => x.id === 1));
  assert.strictEqual(a1.geocode_status, 'manual', 'A1 jetzt manuell');
  await ctx.close();
});

// ============================================================================
// v0.8.21: Pipeline vereinfacht – nur noch „Routing-Service starten"
// ============================================================================

test('Pipeline vereinfacht: keine Pipeline-Buttons mehr (v0.8.21 + v0.8.22)', async () => {
  const { ctx, page } = await newPage();
  await page.click('[data-tab="daten"]');
  // Die alten Pipeline-Buttons sind weg.
  assert.strictEqual(await page.locator('#btn-master').count(), 0, 'kein Master-Button mehr');
  assert.strictEqual(await page.locator('#btn-geoindex').count(), 0, 'kein Geocoding-Index-Button mehr');
  assert.strictEqual(await page.locator('#btn-graph').count(), 0, 'kein Graph-Button mehr');
  // v0.8.22: Auch der Routing-Service-Button ist weg – der Service startet
  // automatisch (beim App-Start und bei Bedarf).
  assert.strictEqual(await page.locator('#btn-routing').count(), 0, 'kein Routing-Button mehr');
  // Der Hinweis erklärt den automatischen Ablauf.
  const hint = await page.textContent('#tab-daten');
  assert.ok(/automatisch/i.test(hint), 'Hinweis „automatisch“: ' + hint.slice(0, 200));
  await ctx.close();
});

// ============================================================================
// v0.8.22: Routing-Service startet automatisch (kein manueller Start)
// ============================================================================

test('Routing-Service: startet automatisch bei Bedarf (v0.8.22)', async () => {
  // FIXTURE_ADDRESSES: hasGraph=true, routingStatus.running=false (Service
  // nicht gestartet, z. B. nach einem Neustart).
  const state = { ...FIXTURE_ADDRESSES };
  const { ctx, page } = await newPage(state);
  // Vorher: Service läuft nicht.
  let running = await page.evaluate(() => window.__stub.routingStatus.running);
  assert.strictEqual(running, false, 'vorher: Service nicht gestartet');
  // A1 ist geocodet -> Standort anzeigen (filterAddress -> calcRoutes).
  // Der Service muss dabei AUTOMATISCH gestartet werden (kein Button).
  await clickAddrInfo(page, 0);
  await page.waitForSelector('#filter-info:not(.hidden)', { timeout: 5000 });
  running = await page.evaluate(() => window.__stub.routingStatus.running);
  assert.strictEqual(running, true, 'Service nach Routen-Berechnung automatisch gestartet');
  await ctx.close();
});

// ============================================================================
// v0.8.25: CSV-Import mit Vorschau + Duplikat-Strategie (Punkt 6)
// ============================================================================

test('CSV-Import: Vorschau + Duplikate überspringen (v0.8.25)', async () => {
  // A1 existiert bereits (geocodet) -> Duplikat in der CSV.
  const state = {
    ...FIXTURE_ADDRESSES,
    csvPath: '/tmp/neo.csv',
    csvText: 'ID;Straße;PLZ;Ort\n' +
      'A1;Hauptstraße 99;12345;Beispiel\n' +  // Duplikat (A1)
      'A9;Neue Straße 9;99999;Neustadt\n',      // neu
  };
  const { ctx, page } = await newPage(state);
  const before = await page.evaluate(() => window.__stub.addresses.A.length);
  await page.click('#btn-import');
  // Vorschau-Dialog: Zeilen + Duplikate + ohne-PLZ zählen.
  await page.waitForSelector('#dlg-csv-preview[open]', { timeout: 5000 });
  const counts = await page.textContent('#csv-preview-counts');
  assert.ok(counts.includes('2'), '2 Zeilen: ' + counts);
  assert.ok(counts.includes('1'), '1 Duplikat: ' + counts);
  // Standard-Strategie = überspringen.
  const checked = await page.evaluate(() =>
    document.querySelector('#dlg-csv-preview input[name="csv-strategy"]:checked').value);
  assert.strictEqual(checked, 'skip', 'Standard: überspringen');
  await page.click('#csv-preview-import');
  await page.waitForTimeout(300);
  const after = await page.evaluate(() => window.__stub.addresses.A.length);
  assert.strictEqual(after, before + 1, 'nur die neue Adresse (A9) importiert, A1 übersprungen');
  const a1 = await page.evaluate(() => window.__stub.addresses.A.find((x) => x.ext_id === 'A1'));
  assert.strictEqual(a1.street, 'Hauptstraße 3', 'A1 unverändert (übersprungen)');
  await ctx.close();
});

test('CSV-Import: Duplikat überschreiben (v0.8.25)', async () => {
  const state = {
    ...FIXTURE_ADDRESSES,
    csvPath: '/tmp/neo.csv',
    csvText: 'ID;Straße;PLZ;Ort\nA1;Hauptstraße 99;12345;Beispiel\n',
  };
  const { ctx, page } = await newPage(state);
  await page.click('#btn-import');
  await page.waitForSelector('#dlg-csv-preview[open]', { timeout: 5000 });
  // Strategie „überschreiben" wählen.
  await page.click('#dlg-csv-preview input[name="csv-strategy"][value="overwrite"]');
  await page.click('#csv-preview-import');
  await page.waitForTimeout(300);
  const a1 = await page.evaluate(() => window.__stub.addresses.A.find((x) => x.ext_id === 'A1'));
  assert.strictEqual(a1.street, 'Hauptstraße 99', 'A1 überschrieben');
  assert.strictEqual(a1.geocode_status, 'pending', 'Status zurück auf offen');
  const count = await page.evaluate(() => window.__stub.addresses.A.length);
  assert.strictEqual(count, 2, 'keine zusätzliche Zeile');
  await ctx.close();
});

test('CSV-Import: Abbrechen ändert nichts (v0.8.25)', async () => {
  const state = {
    ...FIXTURE_ADDRESSES,
    csvPath: '/tmp/neo.csv',
    csvText: 'ID;Straße;PLZ;Ort\nA9;Neue Straße 9;99999;Neustadt\n',
  };
  const { ctx, page } = await newPage(state);
  const before = await page.evaluate(() => window.__stub.addresses.A.length);
  await page.click('#btn-import');
  await page.waitForSelector('#dlg-csv-preview[open]', { timeout: 5000 });
  await page.click('#csv-preview-cancel');
  await page.waitForTimeout(200);
  const after = await page.evaluate(() => window.__stub.addresses.A.length);
  assert.strictEqual(after, before, 'nach Abbrechen: nichts importiert');
  await ctx.close();
});

test('CSV-Import: 0 Duplikate -> keine Strategie-Auswahl, kompakter Dialog (v0.8.29)', async () => {
  // Set A ist leer (kein FIXTURE) -> alle CSV-Zeilen sind neu, 0 Duplikate.
  const state = {
    addresses: { A: [], B: [] },
    csvPath: '/tmp/neo.csv',
    csvText: 'ID;Straße;PLZ;Ort\n' +
      'N1;Neue Straße 1;11111;Neustadt\n' +
      'N2;Neue Straße 2;22222;Neustadt\n',
  };
  const { ctx, page } = await newPage(state);
  await page.click('#btn-import');
  await page.waitForSelector('#dlg-csv-preview[open]', { timeout: 5000 });
  // Zähler: 2 Zeilen, 0 Duplikate.
  const counts = await page.textContent('#csv-preview-counts');
  assert.ok(/2/.test(counts), '2 Zeilen: ' + counts);
  assert.ok(/0/.test(counts), '0 Duplikate: ' + counts);
  // Strategie-Auswahl + Duplikat-Hinweis sind VERSTECKT (sinnlos bei 0 Duplikaten).
  const strategyVisible = await page.evaluate(() => {
    const el = document.getElementById('csv-preview-strategy');
    return el && getComputedStyle(el).display !== 'none';
  });
  assert.strictEqual(strategyVisible, false, 'Strategie-Auswahl bei 0 Duplikaten versteckt');
  const hintVisible = await page.evaluate(() => {
    const el = document.getElementById('csv-preview-dup-hint');
    return getComputedStyle(el).display !== 'none';
  });
  assert.strictEqual(hintVisible, false, 'Duplikat-Hinweis bei 0 Duplikaten versteckt');
  // Import funktioniert direkt (Default-Strategie wird intern verwendet).
  await page.click('#csv-preview-import');
  await page.waitForTimeout(300);
  const after = await page.evaluate(() => window.__stub.addresses.A.length);
  assert.strictEqual(after, 2, 'beide Adressen importiert');
  await ctx.close();
});

test('CSV-Import: mit Duplikaten -> Strategie-Auswahl sichtbar (v0.8.29)', async () => {
  const state = {
    ...FIXTURE_ADDRESSES,
    csvPath: '/tmp/neo.csv',
    csvText: 'ID;Straße;PLZ;Ort\nA1;Hauptstraße 99;12345;Beispiel\n',
  };
  const { ctx, page } = await newPage(state);
  await page.click('#btn-import');
  await page.waitForSelector('#dlg-csv-preview[open]', { timeout: 5000 });
  // Strategie-Auswahl ist SICHTBAR (1 Duplikat).
  const strategyVisible = await page.evaluate(() => {
    const el = document.getElementById('csv-preview-strategy');
    return el && getComputedStyle(el).display !== 'none';
  });
  assert.strictEqual(strategyVisible, true, 'Strategie-Auswahl bei Duplikaten sichtbar');
  // v0.8.30-Regression: Die Radio-Buttons dürfen NICHT gestreckt sein.
  // "dialog input { width:100% }" trifft sonst auch die Radios -> jeder
  // Radio wird ein ~490px-Kasten und schubst den Optionstext zusammen
  // (Nutzer-Meldung: "Fehler mit dem Radio-Button gigantisch, Text
  // zusammengeschoben").
  const radioGeom = await page.evaluate(() => {
    const radios = [...document.querySelectorAll('#csv-preview-strategy input[type="radio"]')];
    return radios.map((r) => {
      const cs = getComputedStyle(r);
      return { width: r.getBoundingClientRect().width, padding: cs.paddingLeft, border: cs.borderLeftWidth };
    });
  });
  assert.strictEqual(radioGeom.length, 3, '3 Radio-Buttons');
  for (const g of radioGeom) {
    assert.ok(g.width < 30, 'Radio ist klein (nicht width:100%): ' + g.width + 'px');
    assert.strictEqual(g.padding, '0px', 'Radio ohne Padding');
    assert.strictEqual(g.border, '0px', 'Radio ohne Border');
  }
  // Und der Optionstext hat genug Platz (nicht zusammengeschoben):
  // die Radio-Labels sind breit (mindestens die Hälfte des Dialogs).
  const labelWidths = await page.evaluate(() =>
    [...document.querySelectorAll('#csv-preview-strategy .radio')].map((l) => l.getBoundingClientRect().width));
  for (const w of labelWidths) {
    assert.ok(w > 300, 'Radio-Label hat genug Breite: ' + w + 'px');
  }
  await page.click('#csv-preview-cancel');
  await ctx.close();
});

// v1.0.0-rc5 (Issue #5): Übersprungene Zeilen SICHTBAR machen. Bisher:
// Zeilen mit <4 Spalten wurden still verworfen -> "Import unvollständig,
// keine Fehlermeldung". Jetzt: Vorschau zeigt "N übersprungen" + Hinweis
// mit Zeilen-Nr. + Grund; der Import-Toast meldet es ebenfalls.
test('CSV-Import: übersprungene Zeilen werden sichtbar gemeldet (v1.0.0-rc5)', async () => {
  const state = {
    ...FIXTURE_ADDRESSES,
    csvPath: '/tmp/neo.csv',
    csvText: 'ID;Straße;PLZ;Ort\n' +
      'A9;Neue Straße 9;99999;Neustadt\n' +   // gültig
      'A10;Defekt\n',                          // 2 Spalten -> übersprungen
  };
  const { ctx, page } = await newPage(state);
  await page.click('#btn-import');
  await page.waitForSelector('#dlg-csv-preview[open]', { timeout: 5000 });
  // Vorschau: 1 Zeile + "1 übersprungen".
  const counts = await page.textContent('#csv-preview-counts');
  assert.ok(counts.includes('übersprungen'), 'Zähler zeigt "übersprungen": ' + counts);
  // Hinweis mit Zeilen-Nr. + Grund ist sichtbar.
  const hint = await page.evaluate(() => {
    const el = document.getElementById('csv-preview-skip-hint');
    return el ? { visible: getComputedStyle(el).display !== 'none', text: el.textContent } : null;
  });
  assert.ok(hint && hint.visible, 'Skip-Hinweis sichtbar');
  assert.ok(hint.text.includes('Zeile 3'), 'Zeilen-Nr. genannt: ' + hint.text);
  assert.ok(hint.text.includes('zu wenige Spalten'), 'Grund genannt: ' + hint.text);
  // Import: nur die gültige Zeile, Toast meldet die übersprungene.
  await page.click('#csv-preview-import');
  await page.waitForTimeout(300);
  const after = await page.evaluate(() => window.__stub.addresses.A.length);
  assert.strictEqual(after, 3, 'nur die gültige Adresse importiert (A9)');
  const toastText = await page.evaluate(() => document.getElementById('toast').textContent);
  assert.ok(toastText.includes('übersprungen'), 'Toast meldet übersprungene Zeile: ' + toastText);
  await ctx.close();
});

// v1.0.0-rc5 (Issue #5): Mehrzeilen-Felder (Zeilenumbruch in Anführungs-
// zeichen) werden NICHT zerhackt. Der alte zeilenweise Parser hat solche
// Datensätze still verworfen ("40 Datensätze, nur 25 importiert").
test('CSV-Import: Mehrzeilen-Feld wird vollständig importiert (v1.0.0-rc5)', async () => {
  const state = {
    ...FIXTURE_ADDRESSES,
    csvPath: '/tmp/neo.csv',
    csvText: 'ID;Straße;PLZ;Ort\n' +
      'A9;"Neue Straße 9\nHinterhof";99999;Neustadt\n' +   // 2 physische Zeilen, 1 Datensatz
      'A10;Musterweg 10;11111;Ort10\n',
  };
  const { ctx, page } = await newPage(state);
  await page.click('#btn-import');
  await page.waitForSelector('#dlg-csv-preview[open]', { timeout: 5000 });
  // Vorschau: 2 Zeilen (nicht 3 physische), 0 übersprungen.
  const counts = await page.textContent('#csv-preview-counts');
  assert.ok(counts.includes('2'), '2 Zeilen: ' + counts);
  await page.click('#csv-preview-import');
  await page.waitForTimeout(300);
  const a9 = await page.evaluate(() => window.__stub.addresses.A.find((x) => x.ext_id === 'A9'));
  assert.ok(a9, 'A9 importiert');
  assert.strictEqual(a9.street, 'Neue Straße 9\nHinterhof', 'Mehrzeilen-Feld bleibt zusammen');
  const count = await page.evaluate(() => window.__stub.addresses.A.length);
  assert.strictEqual(count, 4, 'beide Datensätze importiert');
  await ctx.close();
});

// ============================================================================
// v0.8.25: Backup + Restore (Punkt 4)
// ============================================================================

test('Backup: Status + Dialog + Erstellen (v0.8.25)', async () => {
  const state = {
    ...FIXTURE_ADDRESSES,
    backupStatus: { dbBytes: 2048, osmCount: 0, osmBytes: 0 },
    backupSavePath: '/tmp/backup.zip',
  };
  const { ctx, page } = await newPage(state);
  await page.click('[data-tab="daten"]');
  // Status-Zeile (Datenbank-Größe).
  await page.waitForSelector('#backup-status:not(:empty)', { timeout: 5000 });
  const status = await page.textContent('#backup-status');
  assert.ok(/Datenbank/i.test(status), 'Status nennt Datenbank: ' + status);
  // Backup-Dialog öffnen.
  await page.click('#btn-backup');
  // v0.8.32: Der „Speichern unter"-Dialog geht DIREKT auf (Nutzer-Wunsch).
  const saveCalls = await page.evaluate(() => window.__stub.saveBackupDialogCalls || 0);
  assert.strictEqual(saveCalls, 1, 'Speichern-unter-Dialog ging direkt auf');
  await page.waitForSelector('#dlg-backup[open]', { timeout: 5000 });
  // OSM-Checkbox deaktiviert (keine OSM-Daten im Status).
  const osmDisabled = await page.evaluate(() =>
    document.getElementById('backup-include-osm').disabled);
  assert.strictEqual(osmDisabled, true, 'OSM-Checkbox deaktiviert (keine OSM-Daten)');
  // v0.8.32: Pfad kommt aus dem Save-Dialog (kein relativer Standard mehr).
  const pathVal = await page.inputValue('#backup-path');
  assert.strictEqual(pathVal, '/tmp/backup.zip', 'Pfad aus Save-Dialog: ' + pathVal);
  // Erstellen.
  await page.click('#backup-ok');
  await page.waitForTimeout(300);
  const last = await page.evaluate(() => window.__stub.lastBackup);
  assert.ok(last, 'createBackup aufgerufen');
  assert.strictEqual(last.outPath, '/tmp/backup.zip', 'Pfad aus Save-Dialog: ' + last.outPath);
  assert.strictEqual(last.includeOsm, false, 'OSM nicht miteinbezogen');
  await ctx.close();
});

test('Backup: „Speichern unter" direkt, Abbrechen -> kein Dialog (v0.8.32)', async () => {
  const state = {
    ...FIXTURE_ADDRESSES,
    backupStatus: { dbBytes: 2048, osmCount: 0, osmBytes: 0 },
    // Save-Dialog abgebrochen (null) -> der App-Dialog bleibt geschlossen.
    backupSavePath: null,
  };
  const { ctx, page } = await newPage(state);
  await page.click('[data-tab="daten"]');
  await page.click('#btn-backup');
  await page.waitForTimeout(300);
  const saveCalls = await page.evaluate(() => window.__stub.saveBackupDialogCalls || 0);
  assert.strictEqual(saveCalls, 1, 'Speichern-unter-Dialog ging auf');
  const dlgOpen = await page.evaluate(() =>
    document.getElementById('dlg-backup').open);
  assert.strictEqual(dlgOpen, false, 'App-Dialog bleibt zu (Save abgebrochen)');
  const last = await page.evaluate(() => window.__stub.lastBackup);
  assert.ok(!last, 'createBackup NICHT aufgerufen');
  await ctx.close();
});

test('Restore: Validierung + Bestätigung + Ausführen (v0.8.25)', async () => {
  const state = {
    ...FIXTURE_ADDRESSES,
    backupOpenPath: '/tmp/backup.zip',
    // v0.8.32: Backup-Version = aktuelle App-Version (kompatibel, „ok").
    backupInfoVersion: '0.8.32',
    appVersion: '0.8.32',
  };
  const { ctx, page } = await newPage(state);
  await page.click('[data-tab="daten"]');
  await page.click('#btn-restore');
  // Bestätigungs-Dialog (Daten werden ERSETZT).
  await page.waitForSelector('#dlg-confirm[open]', { timeout: 5000 });
  const text = await page.textContent('#dlg-confirm-text');
  assert.ok(/backup\.zip/i.test(text), 'Text nennt die Datei: ' + text);
  assert.ok(/ERSETZT/i.test(text), 'Warnung „ersetzt“: ' + text);
  // v0.8.32: Versionszeile im Dialog.
  assert.ok(/Version: v0\.8\.32/.test(text), 'Versionszeile: ' + text);
  await page.click('#dlg-confirm-ok');
  await page.waitForTimeout(300);
  const last = await page.evaluate(() => window.__stub.lastRestore);
  assert.strictEqual(last, '/tmp/backup.zip', 'restoreBackup aufgerufen');
  await ctx.close();
});

test('Restore: Backup aus NEUER Version wird blockiert (v0.8.32)', async () => {
  const state = {
    ...FIXTURE_ADDRESSES,
    backupOpenPath: '/tmp/future.zip',
    // Backup ist NEUER als die App -> inkompatibel.
    backupInfoVersion: '9.9.9',
    appVersion: '0.8.32',
  };
  const { ctx, page } = await newPage(state);
  await page.click('[data-tab="daten"]');
  await page.click('#btn-restore');
  await page.waitForTimeout(300);
  // Kein Bestätigungs-Dialog (Kompatibilitäts-Check schlägt fehl).
  const confirmOpen = await page.evaluate(() =>
    document.getElementById('dlg-confirm').open);
  assert.strictEqual(confirmOpen, false, 'kein Bestätigungs-Dialog');
  const last = await page.evaluate(() => window.__stub.lastRestore);
  assert.ok(!last, 'restoreBackup NICHT aufgerufen');
  // Toast nennt die neuere Version.
  const toastText = await page.textContent('#toast');
  assert.match(toastText, /NEUEN Version|aktualisieren/i, 'Toast erklärt den Grund: ' + toastText);
  await ctx.close();
});

test('Restore: älteres Backup -> Hinweis auf Migration (v0.8.32)', async () => {
  const state = {
    ...FIXTURE_ADDRESSES,
    backupOpenPath: '/tmp/old.zip',
    // Backup ist ÄLTER -> kompatibel (Migration beim Restore).
    backupInfoVersion: '0.8.25',
    appVersion: '0.8.32',
  };
  const { ctx, page } = await newPage(state);
  await page.click('[data-tab="daten"]');
  await page.click('#btn-restore');
  await page.waitForSelector('#dlg-confirm[open]', { timeout: 5000 });
  const text = await page.textContent('#dlg-confirm-text');
  assert.ok(/Version: v0\.8\.25/.test(text), 'Versionszeile: ' + text);
  assert.match(text, /migriert/i, 'Hinweis auf Schema-Migration: ' + text);
  await page.click('#dlg-confirm-cancel');
  await ctx.close();
});

// v0.8.33: Nach dem Restore wird der Neubau der abgeleiteten Daten
// angeboten (der lokale Routing-Graph ist nicht im Backup).
test('Restore: Angebot „Abgeleitete Daten neu bauen" (v0.8.33)', async () => {
  const state = {
    ...FIXTURE_ADDRESSES,
    backupOpenPath: '/tmp/backup.zip',
    backupInfoVersion: '0.8.32',
    appVersion: '0.8.32',
  };
  const { ctx, page } = await newPage(state);
  await page.click('[data-tab="daten"]');
  await page.click('#btn-restore');
  // 1. Bestätigungs-Dialog (Restore).
  await page.waitForSelector('#dlg-confirm[open]', { timeout: 5000 });
  await page.click('#dlg-confirm-ok');
  await page.waitForTimeout(300);
  const lastRestore = await page.evaluate(() => window.__stub.lastRestore);
  assert.ok(lastRestore, 'Restore ausgeführt');
  // 2. Danach: Angebot, abgeleitete Daten neu zu bauen (2. Bestätigungs-Dialog).
  await page.waitForSelector('#dlg-confirm[open]', { timeout: 5000 });
  const text = await page.textContent('#dlg-confirm-text');
  assert.match(text, /Routing-Graph/i, 'Text nennt den Routing-Graph: ' + text);
  assert.match(text, /neu bauen/i, 'Text bietet den Neubau an: ' + text);
  // Abbrechen -> kein Neubau.
  await page.click('#dlg-confirm-cancel');
  await page.waitForTimeout(300);
  const rebuildCalls = await page.evaluate(() => window.__stub.rebuildCalls || 0);
  assert.strictEqual(rebuildCalls, 0, 'kein Neubau (abgebrochen)');
  await ctx.close();
});

test('Restore: Angebot akzeptiert -> rebuildDerived wird aufgerufen (v0.8.33)', async () => {
  const state = {
    ...FIXTURE_ADDRESSES,
    backupOpenPath: '/tmp/backup.zip',
    backupInfoVersion: '0.8.32',
    appVersion: '0.8.32',
  };
  const { ctx, page } = await newPage(state);
  await page.click('[data-tab="daten"]');
  await page.click('#btn-restore');
  await page.waitForSelector('#dlg-confirm[open]', { timeout: 5000 });
  await page.click('#dlg-confirm-ok'); // Restore
  await page.waitForTimeout(300);
  await page.waitForSelector('#dlg-confirm[open]', { timeout: 5000 }); // Angebot
  await page.click('#dlg-confirm-ok'); // Angebot akzeptieren
  await page.waitForTimeout(500);
  const rebuildCalls = await page.evaluate(() => window.__stub.rebuildCalls || 0);
  assert.strictEqual(rebuildCalls, 1, 'rebuildDerived aufgerufen');
  await ctx.close();
});

test('Button „Abgeleitete Daten neu bauen" (v0.8.33)', async () => {
  const state = { ...FIXTURE_ADDRESSES };
  const { ctx, page } = await newPage(state);
  await page.click('[data-tab="daten"]');
  await page.click('#btn-rebuild');
  // Bestätigungs-Dialog.
  await page.waitForSelector('#dlg-confirm[open]', { timeout: 5000 });
  const text = await page.textContent('#dlg-confirm-text');
  assert.match(text, /VORHANDENEN OSM-Daten/i, 'Text nennt vorhandene OSM-Daten: ' + text);
  await page.click('#dlg-confirm-ok');
  await page.waitForTimeout(500);
  const rebuildCalls = await page.evaluate(() => window.__stub.rebuildCalls || 0);
  assert.strictEqual(rebuildCalls, 1, 'rebuildDerived aufgerufen');
  await ctx.close();
});

// v0.8.34: Dauerhafter Pipeline-Indikator in der Statusleiste (jeder Tab).
// Nutzer-Report: Nach dem Restore-Neubau lief der Graph-Import im Hintergrund
// (Minuten) – auf dem Matrix-Tab sah der Nutzer nur „Graph: –" +
// „Service: Stop" und dachte, die App wäre fertig/defekt. Jetzt zeigt die
// Statusleiste, welche Operation läuft.
test('Pipeline-Indikator: sichtbar während Neubau (auch auf anderem Tab), danach ausgeblendet (v0.8.34)', async () => {
  const state = { ...FIXTURE_ADDRESSES, emitRebuildProgress: true, applyTickMs: 200 };
  const { ctx, page } = await newPage(state);
  const pill = page.locator('#pill-pipeline');
  // Initial: keine Operation -> Indikator ausgeblendet.
  assert.ok(await pill.evaluate((el) => el.classList.contains('hidden')), 'initial ausgeblendet');
  await page.click('[data-tab="daten"]');
  await page.click('#btn-rebuild');
  await page.waitForSelector('#dlg-confirm[open]', { timeout: 5000 });
  await page.click('#dlg-confirm-ok');
  // Der Punkt: Der Indikator ist auch auf ANDEREN Tabs sichtbar (z. B. Matrix).
  await page.click('[data-tab="matrix"]');
  await pill.waitFor({ state: 'visible', timeout: 3000 });
  const text = await pill.textContent();
  assert.match(text, /Neubau abgeleiteter Daten/, 'Text nennt die Operation: ' + text);
  // Nach Abschluss: Indikator ausgeblendet.
  await page.waitForFunction(
    () => document.getElementById('pill-pipeline').classList.contains('hidden'),
    { timeout: 5000 });
  await ctx.close();
});

test('Restore: ungültiges Backup wird abgelehnt (v0.8.25)', async () => {
  const state = {
    ...FIXTURE_ADDRESSES,
    backupOpenPath: '/tmp/bad.zip',
    backupInvalid: true,
  };
  const { ctx, page } = await newPage(state);
  await page.click('[data-tab="daten"]');
  await page.click('#btn-restore');
  await page.waitForTimeout(300);
  // Kein Bestätigungs-Dialog (Validierung schlägt fehl).
  const confirmOpen = await page.evaluate(() =>
    document.getElementById('dlg-confirm').open);
  assert.strictEqual(confirmOpen, false, 'kein Bestätigungs-Dialog');
  const last = await page.evaluate(() => window.__stub.lastRestore);
  assert.ok(!last, 'restoreBackup NICHT aufgerufen');
  await ctx.close();
});

// ============================================================================
// v0.8.26: Hilfe & Bedienung
// ============================================================================

test('Hilfe: Button öffnet Dialog mit Ablauf + Bereichen, Schließen funktioniert (v0.8.26)', async () => {
  const { ctx, page } = await newPage();
  // Hilfe-Button in der Topbar vorhanden.
  assert.strictEqual(await page.locator('#btn-help').count(), 1, 'Hilfe-Button vorhanden');
  // Dialog zu Beginn geschlossen.
  const initiallyOpen = await page.evaluate(() => document.getElementById('dlg-help').open);
  assert.strictEqual(initiallyOpen, false, 'Dialog zunächst geschlossen');
  // Öffnen.
  await page.click('#btn-help');
  await page.waitForSelector('#dlg-help[open]', { timeout: 5000 });
  // Regulärer Ablauf + alle Bereiche erklärt.
  const body = await page.textContent('#dlg-help .help-body');
  assert.ok(/Erster Start|Assistent/i.test(body), 'Erststart/Assistent erklärt');
  assert.ok(/CSV importieren/i.test(body), 'CSV-Import erklärt');
  assert.ok(/Matrix/i.test(body), 'Matrix erklärt');
  assert.ok(/manueller Pin/i.test(body), 'manueller Pin (🖐) erklärt');
  assert.ok(/Geocoden/i.test(body), 'Geocoden erklärt');
  assert.ok(/Einstellungen/i.test(body), 'Einstellungen erklärt');
  assert.ok(/Karte/i.test(body), 'Karte erklärt');
  assert.ok(/Backup/i.test(body), 'Backup erklärt');
  // Schließen per Button.
  await page.click('#help-close');
  await page.waitForTimeout(200);
  const closed = await page.evaluate(() => document.getElementById('dlg-help').open);
  assert.strictEqual(closed, false, 'Dialog nach Schließen zu');
  await ctx.close();
});
