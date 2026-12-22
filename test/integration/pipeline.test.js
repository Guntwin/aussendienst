'use strict';
// End-to-End: OSM-XML -> PBF -> Adress-Extraktion -> Geocoding-Index
//              -> GraphHopper-Import -> Server -> Matrix.
// Benötigt: osmium (conda-Env), java (conda-Env), graphhopper-web.jar.
const test = require('node:test');
const assert = require('node:assert');
const os = require('os');
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

// Pfade aus der Umgebung (CI) oder lokale Defaults (Miniforge-Env,
// v0.8.27: $HOME-basiert statt hartkodiertem Benutzername).
const LOCAL_ENV = process.env.OSRM_ENV_BIN || path.join(os.homedir(), '.local', 'miniforge3', 'envs', 'osrm', 'bin');
const OSMIUM = process.env.OSMIUM_BIN || path.join(LOCAL_ENV, 'osmium');
const JAVA = process.env.JAVA_BIN || path.join(LOCAL_ENV, 'java');
const ROOT = path.resolve(__dirname, '..', '..');
const JAR = process.env.GH_JAR || path.join(ROOT, 'resources', 'osrm', 'graphhopper-web.jar');
const FIXTURE = path.join(__dirname, '..', 'fixtures', 'test-network.osm');

const haveTools =
  fs.existsSync(OSMIUM) && fs.existsSync(JAVA) && fs.existsSync(JAR) && fs.existsSync(FIXTURE);
const FIX2 = path.join(__dirname, '..', 'fixtures', 'street-no-addr.osm');
const haveOsmium = fs.existsSync(OSMIUM) && fs.existsSync(FIX2);

let workDir = null;
let pbfPath = null;
let serverChild = null;
const PORT = 8991;

test('Pipeline (nur wenn Tools verfügbar)', { skip: !haveTools }, async (t) => {
  workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-'));
  pbfPath = path.join(workDir, 'test.osm.pbf');
  const graphLocation = path.join(workDir, 'graph');

  // 1) OSM-XML -> PBF (osmium cat wandelt das Format um)
  let r = spawnSync(OSMIUM, ['cat', '-F', 'osm', FIXTURE, '-f', 'pbf', '-o', pbfPath], { encoding: 'utf8' });
  assert.strictEqual(r.status, 0, 'osmium cat: ' + r.stderr);
  assert.ok(fs.existsSync(pbfPath) && fs.statSync(pbfPath).size > 0);

  // 2) Adress-Extraktion (osmium tags-filter -> OSM-XML -> Parser)
  const addrXml = path.join(workDir, 'addresses.osm');
  const osm = require('../../src/core/osm');
  await osm.extractAddressObjects(pbfPath, OSMIUM, addrXml);
  // v0.8.5: Streaming-Parser (Produktionspfad) – liest die XML chunkweise.
  const osmAddresses = await osm.parseAddressObjectsStream(addrXml);
  assert.ok(osmAddresses.length >= 2, 'mindestens 2 Straßen erwartet');

  // 3) Geocoding-Index + Suche
  const { open } = require('../../src/core/db');
  const geocoder = require('../../src/core/geocoder');
  const db = open(workDir);
  geocoder.buildIndex(db, osmAddresses);
  const hit = geocoder.search(db, { street: 'Hauptstraße 3', plz: '12345', ort: 'Beispiel' });
  assert.strictEqual(hit.status, 'exact');
  const hit2 = geocoder.search(db, { street: 'Musterweg 2', plz: '54321', ort: 'Test' });
  assert.strictEqual(hit2.status, 'exact');

  // 4) GraphHopper-Import (YAML-Config + Custom-Model)
  const gh = require('../../src/core/routing/graphhopper');
  const configDir = path.join(workDir, 'ghconfig');
  gh.writeConfig(configDir, {
    osmFile: pbfPath, graphLocation, port: PORT, adminPort: PORT + 1,
  });
  const imp = await gh.importGraph({ jarPath: JAR, javaPath: JAVA, configDir, heap: '2g' });
  assert.ok(imp.ok, 'GraphHopper-Import fehlgeschlagen');

  // 5) Server starten
  const srv = await gh.startServer({ jarPath: JAR, javaPath: JAVA, configDir, port: PORT, heap: '1g' });
  serverChild = srv.child || null;

  // 6) Matrix: Hauptstraße 3 -> Musterweg 2
  const from = { lat: hit.results[0].lat, lon: hit.results[0].lon };
  const to = { lat: hit2.results[0].lat, lon: hit2.results[0].lon };
  const m = await gh.matrix(PORT, [from], [to], 'car');
  assert.ok(m.distances[0][0] > 0, 'Distanz > 0 erwartet');
  assert.ok(m.times[0][0] > 0, 'Zeit > 0 erwartet');

  // 7) Route (Geometrie)
  const route = await gh.route(PORT, from, to, 'car');
  assert.ok(route.points.length >= 2, 'Route hat Punkte');
  assert.ok(route.distance > 0);
});

test.after(() => {
  if (serverChild) { try { serverChild.kill(); } catch { } }
  if (workDir) { try { fs.rmSync(workDir, { recursive: true, force: true }); } catch { } }
});

// v0.8.3: Der neue osmium-Filter (addr:street OR highway OR
// boundary=postal_code) muss benannte Straßen OHNE Adress-Tags extrahieren.
// Der alte Filter (nur addr:street) hat sie nie gefunden -> die Thüringen-
// Adressen blieben "offen". End-to-End mit echtem osmium:
//   Fixture -> PBF -> extractAddressObjects -> parseAddressObjects -> Index -> Suche.
test('Pipeline v0.8.3: Straße ohne Adressdaten wird über highway+PLZ-Grenze gefunden', { skip: !haveOsmium }, async () => {
  const osm = require('../../src/core/osm');
  const { open } = require('../../src/core/db');
  const geocoder = require('../../src/core/geocoder');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-hw-'));
  try {
    const pbf = path.join(dir, 'street.osm.pbf');
    let r = spawnSync(OSMIUM, ['cat', '-F', 'osm', FIX2, '-f', 'pbf', '-o', pbf], { encoding: 'utf8' });
    assert.strictEqual(r.status, 0, 'osmium cat: ' + r.stderr);

    const addrXml = path.join(dir, 'addresses.osm');
    await osm.extractAddressObjects(pbf, OSMIUM, addrXml);
    // v0.8.5: Streaming-Parser (Produktionspfad) – liest die XML chunkweise.
    const streets = await osm.parseAddressObjectsStream(addrXml);

    // Die benannte Straße (ohne Adress-Tags) ist im Index, PLZ/Ort aus der
    // PLZ-Grenze (99955 Bad Tennstedt).
    const celine = streets.find((s) => s.name === 'Cölestin-August-Just-Straße');
    assert.ok(celine, 'Cölestin-August-Just-Straße im Index');
    assert.strictEqual(celine.plz, '99955', 'PLZ aus PLZ-Grenze');
    assert.strictEqual(celine.ort, 'Bad Tennstedt', 'Ort aus PLZ-Grenze');

    // Die alte Straße mit Adress-Tags funktioniert weiterhin.
    const bahn = streets.find((s) => s.name === 'Bahnhofstraße');
    assert.ok(bahn, 'Bahnhofstraße (mit Adress-Tags) im Index');

    const db = open(dir);
    geocoder.buildIndex(db, streets);
    // Straße ohne Hausnummer -> Straßen-Centroid.
    const r1 = geocoder.search(db, { street: 'Cölestin-August-Just-Straße', plz: '99955', ort: 'Bad Tennstedt' });
    assert.strictEqual(r1.status, 'exact', 'Status: ' + r1.status + ' (reason: ' + (r1.reason || '') + ')');
    // Straße mit Hausnummer, aber ohne HN-Daten -> Centroid (interpoliert).
    const r2 = geocoder.search(db, { street: 'Cölestin-August-Just-Straße 5', plz: '99955', ort: 'Bad Tennstedt' });
    assert.strictEqual(r2.status, 'exact');
    assert.strictEqual(r2.results[0].interpolated, true);
    // Straße mit Adress-Tags: exakte Hausnummer.
    const r3 = geocoder.search(db, { street: 'Bahnhofstraße 3', plz: '99955', ort: 'Bad Tennstedt' });
    assert.strictEqual(r3.status, 'exact');
    assert.strictEqual(r3.results[0].interpolated, false);
    db.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// v1.0.0-rc4 (Issue #4): SELF-HEALING der GraphHopper-Config nach dem
// VERSCHIEBEN des Programm-Ordners (portable App).
//
// Bug: Die config.yml enthält ABSOLUTE Pfade (datareader.file,
// graph.location), die nur bei einem echten Graph-Import neu geschrieben
// werden. Der Import wird übersprungen, wenn sich die Daten nicht geändert
// haben (SHA-256 identisch + Graph vorhanden) – dann bleibt die Config mit
// dem ALTEN Pfad stehen. Nach dem Verschieben des Ordners zeigt die Config
// auf einen Ort, an dem die Datei nicht existiert -> GraphHopper:
// "Your specified OSM file does not exist" -> Routing-Service startet nie.
//
// Fix: startRouting() schreibt die Config vor dem Server-Start immer auf
// die aktuellen Pfade (osmDir/graphDir werden beim App-Start aus dataDir
// neu aufgelöst). Dieser Test simuliert das Verschieben:
//   1) Service in dirA: PBF + Graph-Import (Config enthält dirA-Pfade).
//   2) "Verschieben": dataDir nach dirB kopieren (inkl. graph/ + osm/),
//      Service NEU in dirB öffnen (wie App-Start am neuen Ort).
//   3) startRouting() in dirB: OHNE Fix würde GraphHopper die dirA-Config
//      lesen und mit "OSM file does not exist" abbrechen. MIT Fix wird die
//      Config auf dirB-Pfade gesetzt -> Server startet, Route funktioniert.
test('Issue #4: Routing-Start nach Ordner-Verschieben (Config-Self-Healing)', { skip: !haveTools }, async () => {
  const { Service } = require('../../src/main/services');
  const PORT = 8993;
  const dirA = fs.mkdtempSync(path.join(os.tmpdir(), 'gh-move-a-'));
  const dirB = path.join(path.dirname(dirA), 'gh-move-b-' + Date.now());
  let svcA = null, svcB = null;
  try {
    // 1) Service in dirA: PBF erzeugen + Graph importieren.
    svcA = new Service({ dataDir: dirA, jarPath: JAR, javaPath: JAVA, osmiumPath: OSMIUM, autoStartRouting: false });
    svcA.setSettings({ ghPort: PORT });
    const pbfA = path.join(dirA, 'osm', 'master.osm.pbf');
    let r = spawnSync(OSMIUM, ['cat', '-F', 'osm', FIXTURE, '-f', 'pbf', '-o', pbfA], { encoding: 'utf8' });
    assert.strictEqual(r.status, 0, 'osmium cat: ' + r.stderr);
    const imp = await svcA._importGraphCore();
    assert.ok(imp.ok, 'Graph-Import in dirA fehlgeschlagen');
    assert.ok(fs.existsSync(path.join(dirA, 'graph', 'properties.txt')), 'Graph vorhanden (properties.txt)');
    // Die Config enthält jetzt die dirA-Pfade (absolut).
    const cfgA = fs.readFileSync(path.join(dirA, 'ghconfig', 'config.yml'), 'utf8');
    assert.ok(cfgA.includes(dirA), 'Config enthält dirA-Pfade');
    svcA.close();

    // 2) "Verschieben": dataDir nach dirB kopieren (inkl. graph/ + osm/ +
    //    ghconfig/ mit der dirA-Config). Service NEU in dirB öffnen, wie
    //    ein App-Start am neuen Ort (osmDir/graphDir werden neu aufgelöst).
    fs.cpSync(dirA, dirB, { recursive: true });
    svcB = new Service({ dataDir: dirB, jarPath: JAR, javaPath: JAVA, osmiumPath: OSMIUM, autoStartRouting: false });
    svcB.setSettings({ ghPort: PORT });
    // Vor dem Start: die Config zeigt noch auf dirA (stale).
    const cfgStale = fs.readFileSync(path.join(dirB, 'ghconfig', 'config.yml'), 'utf8');
    assert.ok(cfgStale.includes(dirA) && !cfgStale.includes(dirB), 'Config vor Start zeigt noch auf dirA (stale)');

    // 3) startRouting() in dirB: self-healt die Config auf dirB-Pfade.
    //    OHNE den Fix würde GraphHopper hier mit "Your specified OSM file
    //    does not exist: <dirA>/osm/master.osm.pbf" abbrechen.
    await svcB.startRouting();
    const cfgHealed = fs.readFileSync(path.join(dirB, 'ghconfig', 'config.yml'), 'utf8');
    assert.ok(cfgHealed.includes(dirB), 'Config nach Start zeigt auf dirB (self-geheilt)');
    assert.ok(!cfgHealed.includes(dirA), 'Config enthält keine dirA-Pfade mehr');
    // Der Server läuft und liefert eine Route (Graph aus dirB geladen).
    const route = await svcB.route({ lat: 50.0, lon: 8.0 }, { lat: 50.002, lon: 8.002 });
    assert.ok(route.distance > 0, 'Route funktioniert nach dem Verschieben');
  } finally {
    if (svcB) { try { svcB.close(); } catch { } }
    if (svcA) { try { svcA.close(); } catch { } }
    for (const d of [dirA, dirB]) {
      if (d) { try { fs.rmSync(d, { recursive: true, force: true }); } catch { } }
    }
  }
});
