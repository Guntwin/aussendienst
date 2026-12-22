'use strict';
// Smoke-Test des Service-Layers (reines Node.js, headless).
// Verifiziert die Geschäftslogik über die Core-Module:
// Einstellungen, Adressen (CRUD/CSV), Geocoding-Index + Suche,
// Geocoding eines Sets, Daten-Status.
const test = require('node:test');
const assert = require('node:assert');
const os = require('os');
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const { Service, BUNDESLAENDER, DEFAULTS } = require('../../src/main/services');
const ROOT = path.resolve(__dirname, '..', '..');
const FIXTURE = path.join(ROOT, 'test', 'fixtures', 'test-network.osm');
// v0.8.27: portabler Dev-Default ($HOME statt hartkodiertem Benutzername).
const LOCAL_ENV = process.env.OSRM_ENV_BIN || path.join(os.homedir(), '.local', 'miniforge3', 'envs', 'osrm', 'bin');
const OSMIUM = process.env.OSMIUM_BIN || path.join(LOCAL_ENV, 'osmium');

let workDir = null;
let svc = null;

test.before(() => {
  workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'svc-'));
  svc = new Service({
    dataDir: workDir,
    jarPath: path.join(ROOT, 'resources', 'osrm', 'graphhopper-web.jar'),
    javaPath: path.join(LOCAL_ENV, 'java'),
    osmiumPath: OSMIUM,
    onLog: () => {},
  });
});

test.after(() => {
  if (svc) svc.close();
  if (workDir) { try { fs.rmSync(workDir, { recursive: true, force: true }); } catch { } }
});

test('Einstellungen: Defaults + Set/Get', () => {
  const s = svc.getSettings();
  assert.strictEqual(s.tileUrl, DEFAULTS.tileUrl);
  assert.strictEqual(s.ghPort, DEFAULTS.ghPort);
  // v1.0.0-rc2 (Issue #1): Proxy-Default ist leer (Direktverbindung).
  assert.strictEqual(s.proxyUrl, '');
  assert.ok(Array.isArray(s.bundeslaender));

  svc.setSettings({ ghPort: 9000, tileUrl: 'https://example.org/{z}/{x}/{y}.png' });
  const s2 = svc.getSettings();
  assert.strictEqual(s2.ghPort, 9000);
  assert.strictEqual(s2.tileUrl, 'https://example.org/{z}/{x}/{y}.png');
  // v1.0.0-rc2: proxyUrl ist setzbar (Firewall-Proxy).
  svc.setSettings({ proxyUrl: 'http://proxy.firma.de:8080' });
  assert.strictEqual(svc.getSettings().proxyUrl, 'http://proxy.firma.de:8080');
  // Unbekannte Keys werden ignoriert.
  svc.setSettings({ bogus: 'x' });
  assert.strictEqual(svc.getSettings().bogus, undefined);
  // proxyUrl wieder auf Default (leer) setzen.
  svc.setSettings({ proxyUrl: '' });
});

// v0.8.18: „Standard wiederherstellen" – setzt ALLE nutzerseitig anpassbaren
// Einstellungen (Kartenkacheln, Geofabrik, Proxy, Port, Update-Intervall) auf
// die Standardwerte zurück.
test('resetSettings: setzt alle 5 Einstellungen auf Defaults (v0.8.18)', () => {
  // Alle 5 Werte anpassen.
  svc.setSettings({
    tileUrl: 'https://mein-tile-server.example/{z}/{x}/{y}.png',
    geofabrikUrl: 'https://meine-geofabrik.example',
    // v1.0.0-rc2 (Issue #1): Proxy anpassen (Reset muss ihn leeren).
    proxyUrl: 'http://alter-proxy.example:3128',
    ghPort: 9999,
    // v0.8.20: Standard ist 30 – Testwert muss abweichen, damit der Reset
    // wirklich geprüft wird.
    updateIntervalDays: 45,
  });
  const before = svc.getSettings();
  assert.strictEqual(before.tileUrl, 'https://mein-tile-server.example/{z}/{x}/{y}.png');
  assert.strictEqual(before.ghPort, 9999);
  assert.strictEqual(before.proxyUrl, 'http://alter-proxy.example:3128');
  // Reset.
  const after = svc.resetSettings();
  assert.strictEqual(after.tileUrl, DEFAULTS.tileUrl, 'tileUrl zurückgesetzt');
  assert.strictEqual(after.geofabrikUrl, DEFAULTS.geofabrikUrl, 'geofabrikUrl zurückgesetzt');
  assert.strictEqual(after.proxyUrl, '', 'proxyUrl zurückgesetzt (leer = Direktverbindung)');
  assert.strictEqual(after.ghPort, DEFAULTS.ghPort, 'ghPort zurückgesetzt');
  assert.strictEqual(after.updateIntervalDays, DEFAULTS.updateIntervalDays, 'updateIntervalDays zurückgesetzt');
  // Auch in der DB (getSettings neu lesen).
  const db = svc.getSettings();
  assert.strictEqual(db.tileUrl, DEFAULTS.tileUrl);
  assert.strictEqual(db.ghPort, DEFAULTS.ghPort);
  assert.strictEqual(db.proxyUrl, '');
});

test('Bundesländer-Metadaten', () => {
  assert.ok(BUNDESLAENDER.length >= 16);
  const slugs = BUNDESLAENDER.map((b) => b.slug);
  assert.ok(slugs.includes('bayern'));
  assert.ok(slugs.includes('berlin'));
});

test('Adressen: CSV-Import (Set A) + List', () => {
  const csv = 'ID;Straße;PLZ;Ort\n' +
    'A1;Hauptstraße 3;12345;Beispiel\n' +
    'A2;Musterweg 2;54321;Test\n' +
    'A3;Hauptstraße 1;12345;Beispiel\n';
  const res = svc.importCsv('A', csv);
  assert.strictEqual(res.imported, 3);
  assert.strictEqual(res.skipped, 0);
  assert.strictEqual(res.overwritten, 0);
  const list = svc.listAddresses('A');
  assert.strictEqual(list.length, 3);
  assert.strictEqual(list[0].ext_id, 'A1');
  assert.strictEqual(list[0].street, 'Hauptstraße 3');
});

test('Adressen: CRUD (Set B)', () => {
  const created = svc.createAddress('B', { ext_id: 'B1', street: 'Musterweg 4', plz: '54321', ort: 'Test' });
  assert.ok(created.id > 0);
  const updated = svc.updateAddress(created.id, { street: 'Musterweg 6' });
  assert.strictEqual(updated.street, 'Musterweg 6');
  assert.strictEqual(svc.listAddresses('B').length, 1);
  svc.deleteAddress(created.id);
  assert.strictEqual(svc.listAddresses('B').length, 0);
});

// v0.8.25: Backup + Restore (Punkt 4) – kompletter Service-Flow:
// Backup erstellen -> Daten ändern -> Restore -> alte Daten zurück.
test('Backup/Restore: Roundtrip über den Service (v0.8.25)', async () => {
  // Set A hat zu diesem Zeitpunkt 3 Adressen (s. CSV-Import-Test oben).
  const before = svc.listAddresses('A').length;
  assert.ok(before > 0);
  const zipPath = path.join(workDir, 'backup-test.zip');

  const res = await svc.createBackup(zipPath, false);
  assert.ok(res.bytes > 0);
  assert.ok(res.entries.includes('app.db'));

  // Daten ändern (neue Adresse + Einstellung).
  svc.createAddress('A', { ext_id: 'NEU', street: 'Neue Straße', plz: '11111', ort: 'Neu' });
  svc.setSettings({ ghPort: 9777 });

  // Restore (Routing läuft im Test nicht -> kein Neustart nötig).
  const r = await svc.restoreBackup(zipPath);
  assert.ok(r.entries.includes('app.db'));
  assert.strictEqual(r.routingRestarted, false);

  // Alte Daten sind zurück, die Änderungen weg.
  assert.strictEqual(svc.listAddresses('A').length, before, 'Adressen wiederhergestellt');
  assert.strictEqual(svc.listAddresses('A').find((a) => a.ext_id === 'NEU'), undefined);
  assert.strictEqual(svc.getSettings().ghPort, DEFAULTS.ghPort, 'Einstellung wiederhergestellt');
  // DB ist nach dem Restore nutzbar (neu geöffnet).
  assert.ok(svc.listAddresses('B').length >= 0);
  fs.rmSync(zipPath, { force: true });
});

test('Restore: ungültiges Backup (ohne app.db) wird abgelehnt (v0.8.25)', async () => {
  const badZip = path.join(workDir, 'bad-backup.zip');
  const archiver = require('archiver');
  await new Promise((resolve, reject) => {
    const out = fs.createWriteStream(badZip);
    const a = archiver('zip', { zlib: { level: 6 } });
    a.pipe(out);
    a.append(Buffer.from('x'), { name: 'irgendwas.txt' });
    a.finalize();
    out.on('close', resolve);
    a.on('error', reject);
  });
  await assert.rejects(() => svc.restoreBackup(badZip), /app\.db fehlt/);
  // DB bleibt nutzbar (alte Daten).
  assert.ok(svc.listAddresses('A').length > 0);
  fs.rmSync(badZip, { force: true });
});

test('Geocoding-Index aus Fixture-PBF + Suche', { skip: !fs.existsSync(OSMIUM) }, async () => {
  // OSM-XML -> PBF
  const pbf = path.join(workDir, 'test.osm.pbf');
  const r = spawnSync(OSMIUM, ['cat', '-F', 'osm', FIXTURE, '-f', 'pbf', '-o', pbf], { encoding: 'utf8' });
  assert.strictEqual(r.status, 0, 'osmium: ' + r.stderr);

  const n = await svc.buildGeocodeIndex(pbf);
  assert.ok(n >= 2, 'mindestens 2 Straßen im Index');

  const hit = svc.searchAddress({ street: 'Hauptstraße 3', plz: '12345', ort: 'Beispiel' });
  assert.strictEqual(hit.status, 'exact');
  assert.ok(hit.results[0].lat != null);

  const hit2 = svc.searchAddress({ street: 'Musterweg 2', plz: '54321', ort: 'Test' });
  assert.strictEqual(hit2.status, 'exact');
});

test('Geocoding eines Sets (bestätigt exakte Treffer)', { skip: !fs.existsSync(OSMIUM) }, async () => {
  const res = await svc.geocodeSet('A');
  // A1 (Hauptstraße 3) und A2 (Musterweg 2) sind exakt, A3 (Hauptstraße 1)
  // ist evtl. interpoliert oder offen – Hauptsache: >= 2 erledigt.
  assert.ok(res.done >= 2, 'erwartet >= 2 geocodete, bekommen ' + res.done);
  const list = svc.listAddresses('A');
  const geocoded = list.filter((a) => a.geocode_status === 'confirmed' || a.geocode_status === 'interpolated');
  assert.ok(geocoded.length >= 2);
  for (const a of geocoded) {
    assert.ok(a.lat != null && a.lon != null, 'geocodete Adresse hat Koordinaten');
  }
});

// PUNKT 5: "confirmed" OHNE Koordinaten (veralteter Zustand, z. B. aus einer
// älteren Version) wurde von geocodeSet übersprungen -> Adresse blieb
// "geocodet", hatte aber keinen Pin und keine Route (Weimar-Fall).
// Jetzt muss geocodeSet solche Adressen neu geocoden.
test('Geocoding: "confirmed" ohne Koordinaten wird neu geocodet (Punkt 5)', { skip: !fs.existsSync(OSMIUM) }, async () => {
  const a = svc.createAddress('B', { ext_id: 'W1', street: 'Hauptstraße 3', plz: '12345', ort: 'Beispiel' });
  // Veralteten Zustand simulieren: Status confirmed, aber keine Koordinaten.
  svc.db.prepare(
    "UPDATE addresses SET geocode_status = 'confirmed', lat = NULL, lon = NULL WHERE id = ?"
  ).run(a.id);
  const res = await svc.geocodeSet('B');
  const after = svc.listAddresses('B')[0];
  assert.strictEqual(after.geocode_status, 'confirmed', 'neu geocodet -> confirmed');
  assert.ok(after.lat != null && after.lon != null, 'hat jetzt Koordinaten');
  assert.ok(res.done >= 1, 'zählt als erledigt');
  svc.deleteAddress(a.id);
});

test('Daten-Status', () => {
  const d = svc.dataStatus();
  assert.strictEqual(d.counts.a, 3);
  assert.strictEqual(d.counts.b, 0);
  assert.ok(typeof d.geoStreets === 'number');
  assert.ok(typeof d.hasMaster === 'boolean');
  assert.ok(typeof d.hasGraph === 'boolean');
});

// v0.8.14: ensureRoutingReady liefert bei gestopptem Service SOFORT eine
// klare Meldung (statt dass jeder /route-Request 30 s auf Timeout wartet –
// bei einer 6×5-Matrix ~90 s "Einfrieren" ohne CPU).
test('ensureRoutingReady: klare Meldung statt Timeout-Hang bei gestopptem Service (v0.8.14)', async () => {
  // Freier Port, damit garantiert KEIN Server erreichbar ist.
  svc.setSettings({ ghPort: 18999 });
  const start = Date.now();
  await assert.rejects(
    () => svc.ensureRoutingReady(),
    (e) => /Routing-Service läuft nicht/.test(e.message),
  );
  // Muss schnell sein (Prüfung ~2,5 s), NICHT der 30-s-Request-Timeout.
  assert.ok(Date.now() - start < 8000, 'schnelle Prüfung, kein 30-s-Hang');
});

// v0.8.22: Routing-Service startet AUTOMATISCH bei Bedarf (ensureRouting-
// Ready), wenn der Graph vorhanden ist. Der Nutzer muss den Service nie
// manuell starten. startRouting wird per Stub ersetzt (Dummy-HTTP-Server,
// der auf /health antwortet wie GraphHopper) – kein echter Java-Prozess.
test('ensureRoutingReady: Service startet automatisch bei Bedarf (v0.8.22)', async () => {
  const http = require('http');
  const PORT = 18997;
  // Graph "vorhanden" (properties.txt, wie ein echter GH-11.x-Import).
  const graphDir = path.join(workDir, 'graph');
  fs.mkdirSync(graphDir, { recursive: true });
  fs.writeFileSync(path.join(graphDir, 'properties.txt'), 'import_date=2026-01-01\n');
  svc.setSettings({ ghPort: PORT });
  assert.strictEqual(svc.dataStatus().hasGraph, true, 'Graph vorhanden');

  // 1) Pipeline läuft -> KEIN Auto-Start (kein 2. Java-Prozess), klare
  //    Meldung statt Start-Versuch.
  svc._pipelineBusy = 'Daten-Update (Test)';
  await assert.rejects(
    () => svc.ensureRoutingReady(),
    (e) => /läuft gerade/.test(e.message),
  );
  svc._pipelineBusy = null;

  // 2) Auto-Start: startRouting-Stub startet einen Dummy-Server.
  const srv = http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end('{"status":"ok"}');
  });
  const origStart = svc.startRouting.bind(svc);
  let startCalls = 0;
  svc.startRouting = async () => {
    startCalls++;
    await new Promise((r) => srv.listen(PORT, '127.0.0.1', r));
    return { port: PORT, alreadyRunning: false };
  };
  try {
    // Service nicht erreichbar -> AUTOMATISCH starten -> bereit.
    await svc.ensureRoutingReady();
    assert.strictEqual(startCalls, 1, 'genau 1× Auto-Start');
    // 3) Zweiter Aufruf: läuft schon -> kein weiterer Start.
    await svc.ensureRoutingReady();
    assert.strictEqual(startCalls, 1, 'kein 2. Start, wenn schon läuft');
  } finally {
    svc.startRouting = origStart;
    await new Promise((r) => srv.close(r));
    // Aufräumen: Graph entfernen (sonst beeinflusst er spätere Tests).
    fs.rmSync(graphDir, { recursive: true, force: true });
    svc.setSettings({ ghPort: 18999 });
  }
});

// v0.8.14: useCache=false umgeht den Cache wirklich. Relevant, wenn der
// Cache NULL-Werte enthält (Matrix wurde berechnet, während der
// Routing-Service gestoppt war -> alle Zellen "–" und der Cache gilt als
// "vollständig"). useCache=true liefert den Cache, useCache=false nicht.
test('computeMatrix: useCache=false umgeht den Cache (v0.8.14)', async () => {
  // Freier Port -> kein Server erreichbar.
  svc.setSettings({ ghPort: 18998 });
  const aList = [{ id: 9001, lat: 51.0, lon: 10.0, ext_id: 'CA', street: 'x', ort: 'y' }];
  const bList = [{ id: 9002, lat: 51.1, lon: 10.1, ext_id: 'CB', street: 'x', ort: 'y' }];
  // Cache mit NULL-Werten befüllen (wie nach einer Berechnung bei gestopptem
  // Service). loadMatrix erkennt das als "vollständig".
  const matrixmod = require('../../src/core/matrix');
  matrixmod.storeMatrix(svc.db, aList, bList, { distances: [[null]], times: [[null]] });
  const cached = matrixmod.loadMatrix(svc.db, aList, bList);
  assert.ok(cached, 'Cache gilt als vollständig (auch mit NULL)');

  // useCache=true -> liefert den gecachten NULL-Wert (kein Server nötig).
  const fromCache = await svc.computeMatrix(aList, bList, { useCache: true });
  assert.strictEqual(fromCache.fromCache, true, 'useCache=true -> Cache');
  assert.strictEqual(fromCache.distances[0][0], null, 'gecachter NULL-Wert');

  // useCache=false -> umgeht den Cache; ohne Server schlägt die Berechnung
  // fehl (Routing-Service läuft nicht) – beweist, dass NICHT der Cache kam.
  await assert.rejects(
    () => svc.computeMatrix(aList, bList, { useCache: false }),
    (e) => /Routing-Service läuft nicht/.test(e.message),
  );
  // Aufräumen.
  svc.db.prepare('DELETE FROM matrix_cache WHERE a_id = ? AND b_id = ?').run(9001, 9002);
});

// v0.8.15: Pipeline-Sperre. Nur EINE lange Daten-Operation zur Zeit – ein
// zweiter paralleler Lauf (z. B. „Daten aktualisieren" während des
// Nachladens) würde in dieselben Dateien schreiben und den Graph
// beschädigen (Bad-Kösen-Fall: zwei parallele Graph-Importe -> OOM-Crash).
test('Pipeline-Sperre: paralleler Lauf wird abgelehnt (v0.8.15)', async () => {
  // Bundesländer setzen (sonst wirft updateData vorher "Keine Bundesländer").
  svc.setSettings({ bundeslaender: ['thueringen'] });
  // Sperre manuell setzen (simuliert eine laufende Operation).
  svc._pipelineBusy = 'Daten-Update';
  try {
    await assert.rejects(
      () => svc.updateData(),
      (e) => /läuft bereits/.test(e.message),
    );
    await assert.rejects(
      () => svc.buildMasterPbf(),
      (e) => /läuft bereits/.test(e.message),
    );
    await assert.rejects(
      () => svc.buildGeocodeIndex(),
      (e) => /läuft bereits/.test(e.message),
    );
    await assert.rejects(
      () => svc.importGraph(),
      (e) => /läuft bereits/.test(e.message),
    );
    await assert.rejects(
      () => svc.applyBundeslaender(['thueringen']),
      (e) => /läuft bereits/.test(e.message),
    );
  } finally {
    svc._pipelineBusy = null;
  }
  // Nach dem Freigeben: Sperre ist wieder frei.
  assert.strictEqual(svc._pipelineBusy, null, 'Sperre freigegeben');
});

// v0.8.34: Pipeline-Status wird an den Renderer gemeldet (onPipeline).
// Der Renderer zeigt daraus einen dauerhaften Indikator in der Statusleiste
// (sichtbar in JEDEM Tab) – sonst sieht der Nutzer bei langen Operationen
// (Graph-Import: Minuten) auf anderen Tabs nur „Graph: –" + „Service: Stop"
// und denkt, die App wäre fertig/defekt (Nutzer-Report nach Restore-Neubau).
test('Pipeline-Status: onPipeline meldet label beim Start, null bei Ende (v0.8.34)', () => {
  const calls = [];
  const orig = svc.onPipeline;
  svc.onPipeline = (label) => calls.push(label);
  try {
    const busy = svc._acquirePipeline('Neubau abgeleiteter Daten');
    assert.strictEqual(busy, null, 'Start erlaubt');
    assert.deepStrictEqual(calls, ['Neubau abgeleiteter Daten'], 'label gemeldet');
    svc._releasePipeline();
    assert.deepStrictEqual(calls, ['Neubau abgeleiteter Daten', null], 'null gemeldet');
    // Ein Fehler im Callback darf die Pipeline NICHT stören (best-effort).
    svc.onPipeline = () => { throw new Error('IPC weg'); };
    assert.doesNotThrow(() => {
      svc._acquirePipeline('Test');
      svc._releasePipeline();
    });
    assert.strictEqual(svc._pipelineBusy, null, 'Sperre trotz Fehler frei');
  } finally {
    svc.onPipeline = orig;
    svc._pipelineBusy = null;
  }
});

// v0.8.15: portInUse erkennt einen belegten vs. freien Port (Basis für die
// Orphan-Erkennung in startRouting).
test('portInUse: belegt vs. frei (v0.8.15)', async () => {
  const gh = require('../../src/core/routing/graphhopper');
  const net = require('net');
  // Freier Port -> false.
  assert.strictEqual(await gh.portInUse(18997), false, 'freier Port -> false');
  // Belegten Port anlegen -> true.
  const srv = new net.Server();
  await new Promise((r) => srv.listen(18996, '127.0.0.1', r));
  try {
    assert.strictEqual(await gh.portInUse(18996), true, 'belegter Port -> true');
  } finally {
    await new Promise((r) => srv.close(r));
  }
  assert.strictEqual(await gh.portInUse(18996), false, 'nach Close -> false');
});

// v0.8.13: Manueller Pin (Backup, falls Geocoding nicht klappt). Der Nutzer
// setzt die Koordinaten selbst; geocodeStatus wird auf 'manual' gesetzt, der
// Pin zählt als geocodet UND wird vom Geocoding nicht überschrieben.
test('manualPin: setzt lat/lon + Status manual, zählt als geocodet, bleibt beim Geocoding erhalten (v0.8.13)', { skip: !fs.existsSync(OSMIUM) }, async () => {
  const a = svc.createAddress('B', { ext_id: 'MP1', street: 'Fremde Straße 5', plz: '99999', ort: 'Nirgendwo' });
  // Straße ist NICHT im Index -> ohne manuellen Pin würde sie offen bleiben.
  const before = svc.dataStatus();
  const bGeoBefore = before.counts.bGeo;

  const updated = svc.manualPin(a.id, 51.5, 10.5);
  assert.strictEqual(updated.lat, 51.5);
  assert.strictEqual(updated.lon, 10.5);
  assert.strictEqual(updated.geocode_status, 'manual');
  assert.strictEqual(updated.osm_way_id, null, 'keine OSM-Referenz (manuell)');

  // Zählt in dataStatus als geocodet.
  const after = svc.dataStatus();
  assert.strictEqual(after.counts.bGeo, bGeoBefore + 1, 'manual zählt als geocodet');

  // Geocoding überschreibt den manuellen Pin NICHT (Straße fehlt im Index).
  const res = await svc.geocodeSet('B');
  const final = svc.listAddresses('B').find((x) => x.id === a.id);
  assert.strictEqual(final.geocode_status, 'manual', 'Pin bleibt manual (nicht überschrieben)');
  assert.strictEqual(final.lat, 51.5, 'Koordinaten unverändert');
  assert.strictEqual(final.lon, 10.5);
  assert.ok(res.done >= 1, 'zählt als erledigt');
  svc.deleteAddress(a.id);
});

// v0.8.13: hasGraph prüft properties.txt (GraphHopper 11.x erzeugt keine
// graph.info mehr). Ohne Graph-Dateien: false; mit properties.txt: true.
test('dataStatus.hasGraph: properties.txt als Marker (GraphHopper 11.x, v0.8.13)', () => {
  const graphDir = svc.graphDir;
  fs.mkdirSync(graphDir, { recursive: true });
  // Aufräumen: keine Marker-Dateien.
  for (const f of ['properties.txt', 'properties', 'graph.info']) {
    try { fs.rmSync(path.join(graphDir, f), { force: true }); } catch { }
  }
  assert.strictEqual(svc.dataStatus().hasGraph, false, 'ohne Graph-Dateien: fehlt');

  // properties.txt anlegen (wie ein echter GH-11.x-Import).
  fs.writeFileSync(path.join(graphDir, 'properties.txt'),
    'datareader.import.date=2026-12-05T00:00:00Z\nprofiles=car|123\n');
  assert.strictEqual(svc.dataStatus().hasGraph, true, 'properties.txt -> vorhanden');

  // Fallback: nur properties (binär) ohne properties.txt.
  fs.rmSync(path.join(graphDir, 'properties.txt'));
  fs.writeFileSync(path.join(graphDir, 'properties'), 'binär');
  assert.strictEqual(svc.dataStatus().hasGraph, true, 'properties (Fallback) -> vorhanden');

  // Aufräumen.
  fs.rmSync(path.join(graphDir, 'properties'), { force: true });
  assert.strictEqual(svc.dataStatus().hasGraph, false, 'nach Aufräumen: fehlt');
});

// v0.8.8: Geocoding-Log-Datei (data/geocode.log). Der Index-Bau UND die
// Diagnose nicht geocodeter Adressen landen dort – damit der Nutzer bei
// "offen" ohne Dev-Console sieht, woran es scheitert. Diese Test sichert:
// (1) buildGeocodeIndex schreibt die Index-Statistik, (2) geocodeSet schreibt
// pro offener Adresse eine Diagnose (Suchstufen, Index-Statistik, Fazit).
test('Geocoding-Log: Index-Bau + Diagnose in data/geocode.log (v0.8.8)', { skip: !fs.existsSync(OSMIUM) }, async () => {
  const pbf = path.join(workDir, 'logtest.osm.pbf');
  const r = spawnSync(OSMIUM, ['cat', '-F', 'osm', FIXTURE, '-f', 'pbf', '-o', pbf], { encoding: 'utf8' });
  assert.strictEqual(r.status, 0, 'osmium: ' + r.stderr);

  const logPath = path.join(workDir, 'geocode.log');
  try { fs.rmSync(logPath, { force: true }); } catch { }

  // 1) Index-Bau schreibt die Statistik in die Log-Datei.
  await svc.buildGeocodeIndex(pbf);
  let log = fs.readFileSync(logPath, 'utf8');
  assert.ok(/Geocoding-Index gebaut: \d+ Straßen/.test(log), 'Index-Bau-Log: ' + log);

  // 2) Nicht gefundene Adresse -> Diagnose in der Log-Datei.
  const a = svc.createAddress('B', { ext_id: 'LOG1', street: 'Fremde Straße 5', plz: '99999', ort: 'Nirgendwo' });
  const res = await svc.geocodeSet('B');
  assert.ok(res.pending >= 1, 'mindestens eine offene Adresse');
  log = fs.readFileSync(logPath, 'utf8');
  assert.ok(/Geocoding offen: LOG1 · Fremde Straße 5/.test(log), 'Diagnose-Header: ' + log);
  assert.ok(/Index: \d+ Straßen/.test(log), 'Index-Statistik in der Diagnose');
  assert.ok(/Stufe "Name\+PLZ\+Ort": 0 Treffer/.test(log), 'Suchstufe Name+PLZ+Ort: 0');
  assert.ok(/NICHT im Index gefunden/.test(log), 'Fazit: nicht gefunden');
  svc.deleteAddress(a.id);
});

// v0.8.9: Diagnose EINER Adresse auf Abruf („Warum offen?"). Das Lauf-Log
// erklärt nur Adressen aus dem letzten Geocoding-Lauf; geocodeDiagnose führt
// die Diagnose für genau eine Adresse aus UND schreibt sie in geocode.log.
test('geocodeDiagnose: liefert Diagnose-Zeilen + schreibt in geocode.log (v0.8.9)', { skip: !fs.existsSync(OSMIUM) }, async () => {
  const pbf = path.join(workDir, 'diagtest.osm.pbf');
  const r = spawnSync(OSMIUM, ['cat', '-F', 'osm', FIXTURE, '-f', 'pbf', '-o', pbf], { encoding: 'utf8' });
  assert.strictEqual(r.status, 0, 'osmium: ' + r.stderr);
  await svc.buildGeocodeIndex(pbf);

  const logPath = path.join(workDir, 'geocode.log');
  const before = fs.readFileSync(logPath, 'utf8');

  // Adresse, die NICHT im Index ist (Fremde Straße).
  const a = svc.createAddress('B', { ext_id: 'DIAG1', street: 'Fremde Straße 5', plz: '99999', ort: 'Nirgendwo' });
  const res = svc.geocodeDiagnose(a.id);
  assert.strictEqual(res.found, false, 'Straße nicht im Index');
  assert.strictEqual(res.reason, 'street_not_found', 'Grund street_not_found');
  assert.ok(Array.isArray(res.lines) && res.lines.length >= 3, 'Diagnose-Zeilen geliefert');
  assert.strictEqual(res.address.id, a.id, 'Adresse mitgeliefert');
  const txt = res.lines.join('\n');
  assert.ok(/Suche: Straße="Fremde Straße 5"/.test(txt), 'Suche-zeile');
  assert.ok(/NICHT im Index gefunden/.test(txt), 'Fazit in den Zeilen');

  // Und die Diagnose steht jetzt in der Log-Datei (persistent, teilbar).
  const after = fs.readFileSync(logPath, 'utf8');
  assert.ok(after.length > before.length, 'Log-Datei wurde größer');
  assert.ok(/DIAG1 · Fremde Straße 5/.test(after), 'Diagnose-Header mit Adresse im Log');
  assert.ok(/Status: street_not_found/.test(after), 'Status im Log');

  // Gefundene Adresse: found=true, kein Fehler-Grund.
  const b = svc.createAddress('B', { ext_id: 'DIAG2', street: 'Hauptstraße 3', plz: '12345', ort: 'Beispiel' });
  const res2 = svc.geocodeDiagnose(b.id);
  assert.strictEqual(res2.found, true, 'Straße im Index');
  assert.strictEqual(res2.reason, null, 'kein Fehler-Grund');
  assert.ok(/Straße gefunden/.test(res2.lines.join('\n')), 'Fazit: gefunden');

  // Unbekannte ID -> Fehler (kein Crash).
  assert.throws(() => svc.geocodeDiagnose(999999), /Adresse nicht gefunden/);
  svc.deleteAddress(a.id);
  svc.deleteAddress(b.id);
});

test('Daten-Fläche: recompute + Cache + dataStatus (Karten-Begrenzung)', { skip: !fs.existsSync(OSMIUM) }, async () => {
  // Ohne PBF-Dateien: keine Fläche.
  const empty = svc.recomputeDataArea();
  assert.strictEqual(empty, null, 'keine PBF -> null');
  assert.strictEqual(svc.dataStatus().area, null);

  // PBF aus Fixture in osmDir legen (wie ein Bundesland-Download).
  const pbf = path.join(svc.osmDir, 'beispiel.osm.pbf');
  const r = spawnSync(OSMIUM, ['cat', '-F', 'osm', FIXTURE, '-f', 'pbf', '-o', pbf], { encoding: 'utf8' });
  assert.strictEqual(r.status, 0, 'osmium: ' + r.stderr);

  const area = svc.recomputeDataArea();
  assert.ok(area, 'Fläche berechnet');
  assert.ok(area.south < area.north, 'south < north');
  assert.ok(area.west < area.east, 'west < east');

  // dataStatus liefert die gecachte Fläche (gleiche Werte).
  const d = svc.dataStatus();
  assert.ok(d.area, 'dataStatus().area vorhanden');
  assert.strictEqual(d.area.south, area.south);
  assert.strictEqual(d.area.east, area.east);

  // Cache: cachedDataArea liefert dieselbe Fläche, ohne osmium.
  const cached = svc.cachedDataArea();
  assert.strictEqual(cached.south, area.south);
  assert.strictEqual(cached.west, area.west);

  // Aufräumen: PBF entfernen, Fläche zurück auf null.
  fs.rmSync(pbf, { force: true });
  assert.strictEqual(svc.recomputeDataArea(), null, 'nach Entfernen -> null');
});

test('Daten-Update: Intervall-Logik', () => {
  // Noch nie aktualisiert -> fällig.
  let info = svc.dataUpdateInfo();
  assert.strictEqual(info.last, null);
  assert.strictEqual(info.due, true);
  // v0.8.20: Standard-Intervall 30 Tage (vorher 7).
  assert.strictEqual(info.intervalDays, 30);

  // Vor 1 Tag -> nicht fällig.
  svc.db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ' +
    'ON CONFLICT(key) DO UPDATE SET value = excluded.value')
    .run('lastDataUpdate', new Date(Date.now() - 86400000).toISOString());
  info = svc.dataUpdateInfo();
  assert.strictEqual(info.due, false, 'vor 1 Tag (Intervall 30) nicht fällig');

  // Vor 10 Tagen -> nicht fällig (Intervall 30).
  svc.db.prepare('UPDATE settings SET value = ? WHERE key = ?')
    .run(new Date(Date.now() - 10 * 86400000).toISOString(), 'lastDataUpdate');
  info = svc.dataUpdateInfo();
  assert.strictEqual(info.due, false, 'vor 10 Tagen (Intervall 30) nicht fällig');

  // Vor 31 Tagen -> fällig.
  svc.db.prepare('UPDATE settings SET value = ? WHERE key = ?')
    .run(new Date(Date.now() - 31 * 86400000).toISOString(), 'lastDataUpdate');
  info = svc.dataUpdateInfo();
  assert.strictEqual(info.due, true, 'vor 31 Tagen fällig');
});

test('Kachel-Cache: Miss lädt + speichert, Treffer aus Datei, leeren', async () => {
  const http = require('http');
  // 1×1-PNG.
  const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
    'base64'
  );
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'image/png' });
    res.end(png);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  svc.setSettings({ tileUrl: `http://127.0.0.1:${port}/{z}/{x}/{y}.png` });
  try {
    // Miss: lädt vom Server, speichert lokal.
    const t1 = await svc.getTile(5, 10, 20);
    assert.ok(t1, 'Kachel verfügbar');
    assert.strictEqual(t1.fromCache, false);
    assert.ok(t1.dataUrl.startsWith('data:image/png;base64,'));
    assert.ok(fs.existsSync(path.join(workDir, 'tiles', '5', '10_20.png')), 'Datei gespeichert');
    // Treffer: aus der lokalen Datei (Server nicht mehr nötig).
    const t2 = await svc.getTile(5, 10, 20);
    assert.strictEqual(t2.fromCache, true, 'zweiter Aufruf aus Cache');
    assert.strictEqual(t2.dataUrl, t1.dataUrl);
    // Statistik + Index.
    const st = svc.tileStats();
    assert.strictEqual(st.count, 1);
    assert.ok(st.bytes > 0);
    const row = svc.db.prepare('SELECT * FROM tile_index WHERE z=5 AND x=10 AND y=20').get();
    assert.ok(row, 'tile_index-Eintrag');
    // Leeren.
    const cleared = svc.clearTiles();
    assert.strictEqual(cleared.count, 0);
    assert.ok(!fs.existsSync(path.join(workDir, 'tiles', '5', '10_20.png')));
  } finally {
    server.close();
    svc.setSettings({ tileUrl: DEFAULTS.tileUrl });
  }
});

test('Kachel-Download sendet einen User-Agent (OSM-Usage-Policy)', async () => {
  const http = require('http');
  const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
    'base64'
  );
  let seenUA = null;
  const server = http.createServer((req, res) => {
    seenUA = req.headers['user-agent'] || null;
    res.writeHead(200, { 'Content-Type': 'image/png' });
    res.end(png);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  svc.setSettings({ tileUrl: `http://127.0.0.1:${port}/{z}/{x}/{y}.png` });
  try {
    const t = await svc.getTile(6, 11, 21);
    assert.ok(t, 'Kachel verfügbar');
    // OSM verweigert Requests ohne identifizierbaren Client (403) –
    // der User-Agent muss gesetzt sein.
    assert.ok(seenUA && seenUA.length > 0, 'User-Agent gesendet, bekommen: ' + seenUA);
    assert.ok(/aussendienst/i.test(seenUA), 'User-Agent identifiziert die App: ' + seenUA);
  } finally {
    server.close();
    svc.setSettings({ tileUrl: DEFAULTS.tileUrl });
  }
});

// v1.0.0-rc3 (Issue #2): Kacheln laufen durch denselben Proxy wie der
// OSM-Download (proxyUrl). Auf Firewall-Systemen blockiert die Firewall die
// DIREKTE Verbindung zum Tile-Server -> leere Karte. Jetzt: Kacheln über den
// Proxy (hier: HTTP absolute-URI-Form).
test('Kachel-Download via Proxy (v1.0.0-rc3)', async () => {
  const http = require('http');
  const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
    'base64'
  );
  // Ziel-Server (Tile-Server).
  let directHits = 0;
  const target = http.createServer((req, res) => {
    directHits++;
    res.writeHead(200, { 'Content-Type': 'image/png' });
    res.end(png);
  });
  // Mock-Proxy: absolute-URI-Form (req.url = komplette Ziel-URL).
  const proxy = http.createServer((req, res) => {
    const u = new URL(req.url);
    const inner = http.request(
      { host: u.hostname, port: u.port, path: u.pathname, method: 'GET' },
      (ir) => { res.writeHead(ir.statusCode, ir.headers); ir.pipe(res); }
    );
    inner.on('error', () => { res.writeHead(502); res.end(); });
    inner.end();
  });
  await new Promise((r) => target.listen(0, '127.0.0.1', r));
  await new Promise((r) => proxy.listen(0, '127.0.0.1', r));
  svc.setSettings({
    tileUrl: `http://127.0.0.1:${target.address().port}/{z}/{x}/{y}.png`,
    proxyUrl: `http://127.0.0.1:${proxy.address().port}`,
  });
  try {
    const t = await svc.getTile(7, 12, 22);
    assert.ok(t, 'Kachel verfügbar (via Proxy)');
    assert.strictEqual(t.fromCache, false);
    assert.ok(t.dataUrl.startsWith('data:image/png;base64,'));
    // Das Ziel wurde ERREICHT (der Proxy hat den Request weitergeleitet).
    assert.strictEqual(directHits, 1, 'Ziel über den Proxy erreicht');
  } finally {
    target.close();
    proxy.close();
    svc.setSettings({ tileUrl: DEFAULTS.tileUrl, proxyUrl: '' });
    svc.clearTiles();
  }
});

// v1.0.0-rc3 (Issue #2): Kachel-Fehler werden GELOGGT (Fehlersammler).
// Bisher: getTile gab bei einem Fehler STILLE null zurück -> leere Karte,
// keine Diagnose ("Karte wird nicht angezeigt", diag/crash-log unauffällig).
// Jetzt: der Fehler (Code, Ziel-URL, Proxy) wird in das Log geschrieben.
test('Kachel-Fehler wird geloggt (Fehlersammler, v1.0.0-rc3)', async () => {
  const logs = [];
  const oldLog = svc.onLog;
  svc.onLog = (m) => logs.push(m);
  svc._tileErr = {}; // Rate-Limiter frisch (sonst könnte ein früherer
                     // Fehler im selben Fenster die Meldung unterdrücken).
  // Verbindung verweigert: kein Server auf Port 1 (Firewall-Block-Simulation).
  svc.setSettings({ tileUrl: 'http://127.0.0.1:1/{z}/{x}/{y}.png', proxyUrl: '' });
  try {
    const t = await svc.getTile(8, 13, 23);
    assert.strictEqual(t, null, 'keine Kachel (Fehler)');
    // Der Fehler wurde mit den relevanten Faktoren geloggt.
    const errLog = logs.find((l) => l.includes('Kachel-Download FEHLER'));
    assert.ok(errLog, 'Fehler geloggt, bekommen: ' + JSON.stringify(logs));
    assert.ok(errLog.includes('Ziel:'), 'Ziel-URL im Log: ' + errLog);
    assert.ok(errLog.includes('Proxy'), 'Proxy-Info im Log: ' + errLog);
  } finally {
    svc.onLog = oldLog;
    svc.setSettings({ tileUrl: DEFAULTS.tileUrl });
  }
});

// v0.8.4: Offline PLZ-Vorsilben -> Bundesland-Erkennung.
// planBundeslaender() klassifiziert die NICHT geocodeten Adressen (beide
// Sets) offline per PLZ-Vorsilbe und schlägt nur FEHLENDE Bundesländer vor.
// P-Adressen sind Testdaten (pending); sie werden vor jedem Test entfernt.
// Alle übrigen Adressen (A1–A3 aus dem CSV-Import) werden als bestätigt
// markiert, damit sie den Plan nicht stören – unabhängig davon, ob der
// Geocoding-Test (osmium) gelaufen ist.
function cleanupP() {
  const rows = svc.db.prepare("SELECT id FROM addresses WHERE ext_id LIKE 'P%'").all();
  for (const r of rows) svc.deleteAddress(r.id);
  svc.db.prepare("UPDATE addresses SET geocode_status = 'confirmed'").run();
}

test('planBundeslaender: fehlendes Bundesland wird vorgeschlagen, geladene nicht (v0.8.4)', () => {
  cleanupP();
  // PLZ 06628 (Bad Kösen) -> 06xxx = Sachsen-Anhalt.
  svc.createAddress('A', { ext_id: 'P1', street: 'Bahnhofstraße 3', plz: '06628', ort: 'Bad Kösen' });
  // Thüringen ist "geladen" (Setting), Sachsen-Anhalt nicht.
  svc.setSettings({ bundeslaender: ['thueringen'] });
  const plan = svc.planBundeslaender();
  assert.strictEqual(plan.suggest.length, 1, 'genau ein Vorschlag: ' + JSON.stringify(plan.suggest));
  assert.strictEqual(plan.suggest[0].slug, 'sachsen-anhalt');
  assert.strictEqual(plan.suggest[0].name, 'Sachsen-Anhalt');
  assert.strictEqual(plan.suggest[0].count, 1);
  assert.deepStrictEqual(plan.nohelp, [], 'keine nohelp-Adressen');
});

test('planBundeslaender: Grenze-PLZ liefert mehrere Kandidaten (v0.8.4)', () => {
  cleanupP();
  // v0.8.10: 079xx (Pausa-Mühltroff/Elsterberg) ist eine ECHTE Grenze-PLZ
  // (nicht in der 3-stelligen Verfeinerungstabelle) -> beide Kandidaten.
  // (07545 Gera wäre jetzt rein Thüringen -> nur ein Kandidat.)
  svc.createAddress('A', { ext_id: 'P2', street: 'Bahnhofstraße 1', plz: '07937', ort: 'Pausa-Mühltroff' });
  // Beide Bundesländer fehlen -> beide werden vorgeschlagen.
  svc.setSettings({ bundeslaender: [] });
  const plan = svc.planBundeslaender();
  const slugs = plan.suggest.map((s) => s.slug).sort();
  assert.deepStrictEqual(slugs, ['sachsen', 'thueringen'], 'beide Grenzkandidaten: ' + slugs.join(','));
});

test('planBundeslaender: bereits geladene Bundesländer werden gefiltert (v0.8.4)', () => {
  cleanupP();
  // v0.8.10: 079xx = Thüringen + Sachsen (echte Grenze); Thüringen geladen
  // -> nur Sachsen.
  svc.createAddress('A', { ext_id: 'P2', street: 'Bahnhofstraße 1', plz: '07937', ort: 'Pausa-Mühltroff' });
  svc.setSettings({ bundeslaender: ['thueringen'] });
  const plan = svc.planBundeslaender();
  assert.deepStrictEqual(plan.suggest.map((s) => s.slug), ['sachsen'],
    'nur das fehlende Bundesland: ' + JSON.stringify(plan.suggest));
});

test('planBundeslaender: 3-stellige Verfeinerung löst Mehrdeutigkeit auf (v0.8.10)', () => {
  cleanupP();
  // Nutzer-Report 04.12.2026: 07646 Laasdorf (Thüringen) triggerte das
  // Nachladen von SACHSEN, weil 07xxx auf beide Bundesländer mappte.
  // Mit der 3-stelligen Verfeinerung ist 076 rein Thüringen -> nur Thüringen
  // wird vorgeschlagen (nicht Sachsen).
  svc.createAddress('A', { ext_id: 'P5', street: 'Im kleinen Dorf 13', plz: '07646', ort: 'Laasdorf' });
  svc.setSettings({ bundeslaender: [] });
  const plan = svc.planBundeslaender();
  assert.deepStrictEqual(plan.suggest.map((s) => s.slug), ['thueringen'],
    '07646 -> nur Thüringen (nicht Sachsen): ' + JSON.stringify(plan.suggest));
  // Und wenn Thüringen geladen ist, wird NICHTS vorgeschlagen (nicht Sachsen).
  svc.setSettings({ bundeslaender: ['thueringen'] });
  const plan2 = svc.planBundeslaender();
  assert.deepStrictEqual(plan2.suggest, [],
    'Thüringen geladen -> kein Vorschlag (Sachsen wird NICHT nachgeladen): ' + JSON.stringify(plan2.suggest));
});

test('planBundeslaender: keine/ungültige PLZ -> nohelp (v0.8.4)', () => {
  cleanupP();
  svc.createAddress('A', { ext_id: 'P3', street: 'Ohne PLZ 1', plz: null, ort: 'Unbekannt' });
  svc.createAddress('A', { ext_id: 'P4', street: 'Kurz PLZ 2', plz: '123', ort: 'Kurz' });
  svc.setSettings({ bundeslaender: ['thueringen'] });
  const plan = svc.planBundeslaender();
  assert.strictEqual(plan.suggest.length, 0, 'kein Vorschlag');
  assert.strictEqual(plan.nohelp.length, 2, 'zwei nohelp-Adressen: ' + JSON.stringify(plan.nohelp));
  assert.ok(plan.nohelp.every((n) => n.reason === 'no_plz'), 'Grund no_plz');
});

test('planBundeslaender: geocodete Adressen zählen nicht mit (v0.8.4)', () => {
  cleanupP();
  // Alle Adressen sind bestätigt/geocodet -> nichts offen, kein Plan.
  svc.setSettings({ bundeslaender: ['thueringen'] });
  const plan = svc.planBundeslaender();
  assert.deepStrictEqual(plan.suggest, [], 'kein Vorschlag');
  assert.deepStrictEqual(plan.nohelp, [], 'kein nohelp');
});

test('Tile-Migration: tile.openstreetmap.org wird auf .de umgestellt (403-Problem)', () => {
  // Bestehende Installationen haben die alte OSM.org-URL gespeichert, die
  // von vielen Clients mit 403 blockiert wird. Beim Start muss sie
  // automatisch auf OSM.de umgestellt werden.
  svc.setSettings({ tileUrl: 'https://tile.openstreetmap.org/{z}/{x}/{y}.png' });
  assert.strictEqual(svc.getSettings().tileUrl, 'https://tile.openstreetmap.org/{z}/{x}/{y}.png');
  // Migration neu auslösen (wie beim App-Start).
  svc._migrateSettings();
  const migrated = svc.getSettings().tileUrl;
  assert.strictEqual(migrated, 'https://tile.openstreetmap.de/{z}/{x}/{y}.png',
    'OSM.org-URL wurde auf OSM.de umgestellt, bekommen: ' + migrated);
  // Idempotent: zweiter Lauf ändert nichts.
  svc._migrateSettings();
  assert.strictEqual(svc.getSettings().tileUrl, 'https://tile.openstreetmap.de/{z}/{x}/{y}.png');
  // Eigene (nicht-OSM.org) URLs bleiben unverändert.
  svc.setSettings({ tileUrl: 'https://mein-tile-server.example/{z}/{x}/{y}.png' });
  svc._migrateSettings();
  assert.strictEqual(svc.getSettings().tileUrl, 'https://mein-tile-server.example/{z}/{x}/{y}.png');
  // Aufräumen: Default wiederherstellen.
  svc.setSettings({ tileUrl: DEFAULTS.tileUrl });
});

// v0.8.6: buildMasterPbf muss die Ausgabe-Datei (master.osm.pbf) NICHT als
// Eingabe mitmerge-n. Zuvor wurde sie mit aufgenommen (endet auf .osm.pbf):
//   - osmium merge ohne -O brach am 2. Build ab ("File exists") -> Master
//     konnte nie neu gebaut werden (Nutzer-Fehlermeldung).
//   - Selbst mit -O: Beim Entfernen eines Bundeslands (PBF gelöscht) würden
//     die alten Objekte aus dem alten Master wieder mitgemergt -> veraltete
//     Daten im Master.
// Diese Tests sichern beide Punkte mit echtem osmium.
const FIX3 = path.join(ROOT, 'test', 'fixtures', 'third-region.osm');
// Zählt OSM-Objekte (nodes+ways+relations) in einer PBF via osmium show.
function countOsmObjects(pbf) {
  const r = spawnSync(OSMIUM, ['show', '-f', 'osm', pbf], { encoding: 'utf8' });
  if (r.status !== 0) return -1;
  const m = r.stdout.match(/<(node|way|relation)\s/g);
  return m ? m.length : 0;
}

test('buildMasterPbf: 2. Build über existierende Datei gelingt (-O) + kein Stale-Data', { skip: !fs.existsSync(OSMIUM) }, async () => {
  const osmDir = svc.osmDir;
  const a = path.join(osmDir, 'region-a.osm.pbf');
  const b = path.join(osmDir, 'region-b.osm.pbf');
  const c = path.join(osmDir, 'region-c.osm.pbf');
  const master = path.join(osmDir, 'master.osm.pbf');
  // osmium merge erwartet SORTIERTE Eingaben (nodes, ways, relations). Die
  // Fixtures haben Nodes und Ways gemischt -> erst sortieren (echte
  // Geofabrik-Extrakte sind bereits sortiert; das ist nur ein Test-Artefakt).
  const mk = (src, dst) => {
    const r = spawnSync(OSMIUM, ['cat', '-F', 'osm', src, '-f', 'pbf', '-o', dst], { encoding: 'utf8' });
    assert.strictEqual(r.status, 0, 'osmium cat: ' + r.stderr);
    const s = spawnSync(OSMIUM, ['sort', dst, '-f', 'pbf', '-o', dst + '.s', '-O'], { encoding: 'utf8' });
    assert.strictEqual(s.status, 0, 'osmium sort: ' + s.stderr);
    fs.renameSync(dst + '.s', dst);
  };
  try {
    mk(FIXTURE, a);
    mk(path.join(ROOT, 'test', 'fixtures', 'street-no-addr.osm'), b);
    mk(FIX3, c);
    const nA = countOsmObjects(a), nB = countOsmObjects(b), nC = countOsmObjects(c);
    assert.ok(nA > 0 && nB > 0 && nC > 0, 'Fixtures haben Objekte');

    // 1. Build: Master aus a+b+c.
    await svc.buildMasterPbf();
    assert.ok(fs.existsSync(master), 'Master existiert nach 1. Build');
    const n1 = countOsmObjects(master);
    assert.ok(n1 > 0, 'Master hat Objekte');

    // 2. Build über die EXISTIERENDE Datei (osmium merge -O). Ohne -O würde
    // hier "File exists" -> reject. Das ist der Nutzer-Fehler.
    await svc.buildMasterPbf();
    assert.strictEqual(countOsmObjects(master), n1, '2. Build: gleich viele Objekte');

    // 3. Bundesland entfernen (c löschen) + Rebuild. Der Master darf die
    // Objekte von c NICHT mehr enthalten (sonst Stale-Data).
    fs.rmSync(c, { force: true });
    await svc.buildMasterPbf();
    const nAfter = countOsmObjects(master);
    // c ist weg: Master = a+b (ohne c). osmium dedupliziert nach Objekt-ID,
    // daher nAfter < n1 (c's Objekte sind verschwunden).
    assert.ok(nAfter < n1, 'nach Entfernen von c: weniger Objekte (' + nAfter + ' < ' + n1 + ')');
    // Und: die Objekte von c sind konkret weg (nicht mehr im Master).
    const show = spawnSync(OSMIUM, ['show', '-f', 'osm', master], { encoding: 'utf8' });
    assert.ok(!/Dritter Weg/.test(show.stdout), 'Objekte von c sind aus dem Master entfernt');
  } finally {
    for (const f of [a, b, c, master]) fs.rmSync(f, { force: true });
  }
});

// v0.8.16: Verschachtelte Memory-Wächter deduplizieren. applyBundeslaender
// hält einen äußeren Wächter ("Bundesländer laden"), der innere
// _buildGeocodeIndexCore startet einen zweiten ("Geocoding-Index"). Bisher
// liefen beide 30-s-Intervalle parallel mit unterschiedlichen Startzeiten
// -> sie ALTERNIERTEN im crash.log (Nutzer-Frage: "warum wechselt es
// ständig zwischen Bundesländer laden und Geocoding?"). Jetzt loggt nur
// der ÄUßERE Wächter; innere sind No-Op-Handles.
test('watch: verschachtelte Wächter deduplizieren (v0.8.16)', () => {
  assert.strictEqual(svc._watchCount, 0, 'vorher: kein Wächter');
  const outer = svc.watch('Bundesländer laden');
  assert.strictEqual(svc._watchCount, 1, 'äußerer Wächter aktiv');
  const activeOuter = svc._activeWatcher;
  assert.ok(activeOuter, 'äußerer Wächter ist der aktive');
  // Innerer Wächter (verschachtelt): No-Op-Handle, kein zweites Intervall.
  const inner = svc.watch('Geocoding-Index');
  assert.strictEqual(svc._watchCount, 2, 'Zähler = 2 (verschachtelt)');
  assert.strictEqual(svc._activeWatcher, activeOuter, 'aktiver Wächter bleibt der äußere');
  // Inneren stoppen: Zähler runter, aber äußerer läuft weiter.
  inner.stop();
  assert.strictEqual(svc._watchCount, 1, 'nach innerem stop: Zähler = 1');
  assert.strictEqual(svc._activeWatcher, activeOuter, 'äußerer Wächter läuft weiter');
  // Äußeren stoppen: alles aufgeräumt.
  outer.stop();
  assert.strictEqual(svc._watchCount, 0, 'nach äußerem stop: Zähler = 0');
  assert.strictEqual(svc._activeWatcher, null, 'aktiver Wächter aufgeräumt');
});

// v0.8.17: _clearGraphDir löscht das graph/-Verzeichnis (GraphHopper
// überspringt den Import, wenn es existiert: "Graph already imported" –
// die Root Cause für "keine Routen ins Nachbar-Bundesland").
test('_clearGraphDir: löscht das graph/-Verzeichnis (v0.8.17)', async () => {
  // graph/-Verzeichnis mit Inhalt anlegen.
  fs.mkdirSync(svc.graphDir, { recursive: true });
  fs.writeFileSync(path.join(svc.graphDir, 'properties.txt'), 'datareader.import.date=x');
  fs.writeFileSync(path.join(svc.graphDir, 'nodes'), 'binär');
  assert.ok(fs.existsSync(svc.graphDir), 'graph/ existiert vorher');
  await svc._clearGraphDir();
  assert.ok(!fs.existsSync(svc.graphDir), 'graph/ ist gelöscht');
});

// v0.8.17: clearMatrixCache leert den Matrix-Cache (nach einem
// Graph-Neubau enthält der Cache die ALTEN Werte, z. B. n/a für das neue
// Bundesland).
test('clearMatrixCache: leert den Matrix-Cache (v0.8.17)', () => {
  const matrix = require('../../src/core/matrix');
  const aList = [{ id: 9010, lat: 50, lon: 10, ext_id: 'A1', street: 's', ort: 'o' }];
  const bList = [{ id: 9011, lat: 51, lon: 11, ext_id: 'B1', street: 's', ort: 'o' }];
  matrix.storeMatrix(svc.db, aList, bList, {
    distances: [[12345]], times: [[1800]],
  });
  assert.ok(matrix.loadMatrix(svc.db, aList, bList), 'Cache gefüllt (vorher)');
  svc.clearMatrixCache();
  assert.strictEqual(matrix.loadMatrix(svc.db, aList, bList), null, 'Cache leer (nachher)');
});

// v0.8.18: Migration tile_index.bytes — bestehende Zeilen (bytes NULL)
// werden beim Öffnen der DB einmalig von der Platte nachgereicht.
// tileStats() liest die Größe jetzt aus der DB (SUM(bytes)) statt den
// Kachel-Cache synchron zu walken (das blockierte den Main-Event-Loop).
test('tile_index.bytes: Migration füllt bytes für alte Zeilen (v0.8.18)', () => {
  const dbmod = require('../../src/core/db');
  const Database = require('better-sqlite3');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tile-migrate-'));
  try {
    // ALTES Schema (ohne bytes) + eine Zeile, die auf eine echte Datei zeigt.
    const file = path.join(dir, 'tiles', '5', '10_20.png');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const content = 'PNG-Daten-fuer-den-test-1234567890';
    fs.writeFileSync(file, content);
    const oldDb = new Database(path.join(dir, 'app.db'));
    oldDb.exec(
      'CREATE TABLE tile_index (' +
      'z INTEGER, x INTEGER, y INTEGER, file TEXT, updated_at TEXT, ' +
      'PRIMARY KEY(z, x, y))'
    );
    oldDb.prepare('INSERT INTO tile_index (z, x, y, file, updated_at) VALUES (5, 10, 20, ?, datetime(\'now\'))')
      .run(path.relative(dir, file));
    oldDb.close();

    // open() läuft Schema + Migrationen -> bytes-Spalte + Backfill.
    const db = dbmod.open(dir);
    const row = db.prepare('SELECT bytes FROM tile_index WHERE z=5 AND x=10 AND y=20').get();
    assert.ok(row, 'Zeile existiert');
    assert.strictEqual(row.bytes, content.length, 'bytes = Dateigröße (Backfill)');
    db.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// v0.8.18: tileStats() ohne FS-Walk — die Größe kommt aus der DB.
test('tileStats: liest bytes aus tile_index (kein FS-Walk, v0.8.18)', () => {
  // Kachel mit bytes in der DB, ABER ohne Datei auf der Platte:
  // ein FS-Walk würde 0 Bytes liefern, die DB-Abfrage die gespeicherte Größe.
  const dir = path.join(svc.dataDir, 'tiles', '9');
  fs.mkdirSync(dir, { recursive: true });
  svc.db.prepare(
    'INSERT INTO tile_index (z, x, y, file, bytes, updated_at) VALUES (9, 1, 2, ?, 4242, datetime(\'now\')) ' +
    'ON CONFLICT(z, x, y) DO UPDATE SET bytes = excluded.bytes'
  ).run('tiles/9/1_2.png');
  try {
    const st = svc.tileStats();
    assert.ok(st.count >= 1);
    assert.ok(st.bytes >= 4242, 'bytes aus DB (>= 4242): ' + st.bytes);
  } finally {
    svc.db.prepare('DELETE FROM tile_index WHERE z=9 AND x=1 AND y=2').run();
  }
});

// v0.8.23: SHA-256-Datei-Hash (für den Import-Skip).
test('_sha256File: korrekter Hash (v0.8.23)', async () => {
  const crypto = require('crypto');
  const f = path.join(workDir, 'hash-test.bin');
  const content = Buffer.from('aussendienst-test-content-1234567890');
  fs.writeFileSync(f, content);
  try {
    const h = await svc._sha256File(f);
    assert.strictEqual(h, crypto.createHash('sha256').update(content).digest('hex'));
  } finally {
    fs.rmSync(f, { force: true });
  }
});

// v0.8.23: Import-Skip. Wenn master.osm.pbf unverändert ist (gleicher SHA-256)
// und der Graph vorhanden ist, wird der Import übersprungen (kein Java-Prozess,
// kein 10-GB-Heap). Geänderte Daten -> Import + Hash wird gespeichert.
// force=true -> Skip wird übersprungen (bewusster Re-Import).
test('_importGraphCore: überspringt Import bei unveränderten Daten (v0.8.23)', async () => {
  const ghmod = require('../../src/core/routing/graphhopper');
  const dbmod = require('../../src/core/db');
  const master = path.join(svc.osmDir, 'master.osm.pbf');
  const graphDir = path.join(svc.dataDir, 'graph');
  fs.mkdirSync(svc.osmDir, { recursive: true });
  fs.writeFileSync(master, 'master-daten-v1');
  fs.mkdirSync(graphDir, { recursive: true });
  fs.writeFileSync(path.join(graphDir, 'properties.txt'), 'import_date=2026-01-01\n');
  const hashV1 = await svc._sha256File(master);
  try {
    // 1) Gleicher Hash + Graph vorhanden -> SKIP (gh.importGraph NICHT aufgerufen).
    dbmod.setSetting(svc.db, 'graphMasterHash', hashV1);
    const orig = ghmod.importGraph;
    let calls = 0;
    ghmod.importGraph = async () => { calls++; throw new Error('sollte nicht aufgerufen werden'); };
    try {
      const res = await svc._importGraphCore();
      assert.strictEqual(res.skipped, true, 'Import übersprungen');
      assert.strictEqual(calls, 0, 'gh.importGraph nicht aufgerufen');
    } finally { ghmod.importGraph = orig; }

    // 2) Geänderte Daten (anderer Hash) -> Import WIRD aufgerufen + Hash gespeichert.
    fs.writeFileSync(master, 'master-daten-v2');
    const orig2 = ghmod.importGraph;
    let calls2 = 0;
    ghmod.importGraph = async () => { calls2++; return { ok: true, log: 'test' }; };
    try {
      const res2 = await svc._importGraphCore();
      assert.strictEqual(res2.skipped, undefined, 'kein Skip bei geänderten Daten');
      assert.strictEqual(calls2, 1, 'gh.importGraph 1× aufgerufen');
      const hashV2 = await svc._sha256File(master);
      assert.strictEqual(dbmod.getSetting(svc.db, 'graphMasterHash'), hashV2, 'neuer Hash gespeichert');
    } finally { ghmod.importGraph = orig2; }

    // 3) force=true -> Skip wird übersprungen (Import trotz gleichem Hash).
    const orig3 = ghmod.importGraph;
    let calls3 = 0;
    ghmod.importGraph = async () => { calls3++; return { ok: true, log: 'test' }; };
    try {
      const res3 = await svc._importGraphCore({ force: true });
      assert.strictEqual(res3.skipped, undefined, 'force: kein Skip');
      assert.strictEqual(calls3, 1, 'force: gh.importGraph 1× aufgerufen');
    } finally { ghmod.importGraph = orig3; }
  } finally {
    fs.rmSync(master, { force: true });
    fs.rmSync(graphDir, { recursive: true, force: true });
    svc.db.prepare("DELETE FROM settings WHERE key = 'graphMasterHash'").run();
  }
});

// v0.8.23: Paar-Cache. Nur die FEHLENDEN (a,b)-Paare werden neu berechnet,
// der Rest kommt aus dem Cache. Bisher: eine neue Adresse in Set B ->
// kompletter Re-Compute (M×N Requests).
test('computeMatrix: Paar-Cache (nur fehlende Paare neu, v0.8.23)', async () => {
  const ghmod = require('../../src/core/routing/graphhopper');
  const matrixmod = require('../../src/core/matrix');
  const http = require('http');
  const PORT = 18995;
  svc.setSettings({ ghPort: PORT });
  const aList = [
    { id: 7001, lat: 51.0, lon: 10.0, ext_id: 'PA', street: 'x', ort: 'y' },
    { id: 7002, lat: 51.5, lon: 10.5, ext_id: 'PB', street: 'x', ort: 'y' },
  ];
  const bList = [
    { id: 7101, lat: 52.0, lon: 11.0, ext_id: 'PB1', street: 'x', ort: 'y' },
  ];
  // (a1,b1) vor-cachen (1000 m / 60 s).
  matrixmod.storeMatrix(svc.db, [aList[0]], [bList[0]], { distances: [[1000]], times: [[60]] });
  // Dummy-Server (ensureRoutingReady findet ihn -> kein Start nötig).
  const srv = http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end('{"status":"ok"}');
  });
  await new Promise((r) => srv.listen(PORT, '127.0.0.1', r));
  // gh.matrix mocken: liefert 5000 m / 300 s pro Paar + zeichnet die
  // Argumente auf (damit die Paar-Gruppierung geprüft werden kann).
  const origMatrix = ghmod.matrix;
  const matrixCalls = [];
  ghmod.matrix = async (port, from, to, profile) => {
    matrixCalls.push({ from, to });
    return {
      distances: from.map(() => to.map(() => 5000)),
      times: from.map(() => to.map(() => 300)),
    };
  };
  try {
    const res = await svc.computeMatrix(aList, bList, { useCache: true });
    assert.strictEqual(res.fromCache, false, 'nicht komplett gecacht');
    assert.strictEqual(res.distances[0][0], 1000, 'a1->b1 aus Cache');
    assert.strictEqual(res.distances[1][0], 5000, 'a2->b1 neu berechnet');
    assert.strictEqual(matrixCalls.length, 1, 'nur 1 gh.matrix-Aufruf');
    assert.strictEqual(matrixCalls[0].from.length, 1, 'nur 1 Ursprung (a2)');
    assert.strictEqual(matrixCalls[0].to.length, 1, 'nur 1 Ziel (b1)');
    assert.strictEqual(matrixCalls[0].from[0].lat, 51.5, 'Ursprung = a2 (lat 51.5)');
    assert.strictEqual(res.computed, 1, 'computed=1');
    // Zweiter Aufruf: jetzt komplett gecacht -> fromCache, keine Matrix-Calls.
    const res2 = await svc.computeMatrix(aList, bList, { useCache: true });
    assert.strictEqual(res2.fromCache, true, 'zweiter Aufruf aus Cache');
    assert.strictEqual(matrixCalls.length, 1, 'keine weiteren Matrix-Calls');
  } finally {
    ghmod.matrix = origMatrix;
    await new Promise((r) => srv.close(r));
    svc.db.prepare('DELETE FROM matrix_cache WHERE a_id IN (7001,7002)').run();
    svc.setSettings({ ghPort: 18999 });
  }
});

// --- v1.0.0-rc8 (Issue #7, Folge 2): Heap an Systemspeicher anpassen -----
// Bisher hartcodiert (Import 10g, Server 6g) -> OOM-Kill des Hauptprozesses
// auf Maschinen mit wenig RAM ("Programm ist einfach weg"). safeHeap()
// begrenzt den Heap auf einen Anteil des Gesamtspeichers (Minimum 2g).
test('safeHeap: Heap wird an den Systemspeicher begrenzt (v1.0.0-rc8)', () => {
  const gh = require('../../src/core/routing/graphhopper');
  const os = require('os');
  const totalGB = os.totalmem() / 1073741824;
  const importHeap = parseInt(gh.safeHeap(10, 0.5), 10);
  const serverHeap = parseInt(gh.safeHeap(6, 0.4), 10);
  assert.ok(gh.safeHeap(10, 0.5).endsWith('g'), 'Format "Ng"');
  assert.ok(importHeap >= 2 && importHeap <= 10, 'Import-Heap 2..10g: ' + importHeap);
  assert.ok(serverHeap >= 2 && serverHeap <= 6, 'Server-Heap 2..6g: ' + serverHeap);
  assert.ok(importHeap <= Math.max(2, Math.floor(totalGB * 0.5)),
    'Import-Heap <= 50% Systemspeicher (' + totalGB.toFixed(1) + ' GB)');
  assert.ok(serverHeap <= Math.max(2, Math.floor(totalGB * 0.4)),
    'Server-Heap <= 40% Systemspeicher');
});
