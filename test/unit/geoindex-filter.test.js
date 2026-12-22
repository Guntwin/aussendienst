'use strict';
// v0.8.7-Regression: Der osmium-Filter für den Geocoding-Index (extractAddressObjects)
// muss "name" verwenden, NICHT "highway".
//
// Hintergrund (Nutzer-Crash): "highway" matcht ALLE Straßen des Bundeslands
// (benannt + unbenannt). Der keep-Filter (keepForGeocodeIndex) behält alle Ways,
// also landet das komplette Straßennetz im V8-Heap -> OUT OF MEMORY -> der
// Main-Prozess crasht während "Geocoding-Index wird gebaut".
//
// osmium tags-filter kann kein logisches UND über Argumente (mehrere Argumente
// = ODER, "&" ist der Key=Wert-Trenner – "highway&name" findet nichts). Deshalb
// ist "name" das korrekte, engere Kriterium: es matcht nur benannte Straßen.
//
// Diese Test sichert: (1) der Filter verwirft die UNBENANNTEN, nicht-referenzierten
// Straße (Way 200) -> das ist der OOM-Trigger, (2) benannte Straßen (Way 100) +
// Adress-Ways (Way 300) + PLZ-Grenzen (Relation 900) + deren Member-Ways (Way 400)
// bleiben erhalten, (3) die benannte Straße erhält ihre PLZ über das umschließende
// PLZ-Gebiet (Cölestin-Szenario).
const test = require('node:test');
const assert = require('node:assert');
const os = require('os');
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..', '..');
const FIXTURE = path.join(ROOT, 'test', 'fixtures', 'geoindex-filter.osm');
// v0.8.27: portabler Dev-Default ($HOME statt hartkodiertem Benutzername).
const LOCAL_ENV = process.env.OSRM_ENV_BIN || path.join(os.homedir(), '.local', 'miniforge3', 'envs', 'osrm', 'bin');
const OSMIUM = process.env.OSMIUM_BIN || path.join(LOCAL_ENV, 'osmium');
const haveOsmium = fs.existsSync(OSMIUM) && fs.existsSync(FIXTURE);

// Zählt die Ways/Relations in einer OSM-XML-Datei (osmium-Ausgabe).
function countKinds(xml) {
  const ways = (xml.match(/<way\s+id="(\d+)"/g) || []).map((m) => m.match(/id="(\d+)"/)[1]);
  const rels = (xml.match(/<relation\s+id="(\d+)"/g) || []).map((m) => m.match(/id="(\d+)"/)[1]);
  return { ways, rels };
}

test('Geocoding-Index-Filter: verwirft unbenannte Straßen (kein OOM), behält benannte + PLZ', { skip: !haveOsmium }, async () => {
  const osm = require('../../src/core/osm');
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'geoindex-'));
  const pbf = path.join(workDir, 'g.osm.pbf');
  const xml = path.join(workDir, 'addresses.osm');
  try {
    // Fixture -> PBF (osmium cat).
    const r = spawnSync(OSMIUM, ['cat', '-F', 'osm', FIXTURE, '-f', 'pbf', '-o', pbf], { encoding: 'utf8' });
    assert.strictEqual(r.status, 0, 'osmium cat: ' + r.stderr);

    // Produktionspfad: Adress-Extraktion (tags-filter + add-locations-to-ways).
    await osm.extractAddressObjects(pbf, OSMIUM, xml);
    assert.ok(fs.existsSync(xml), 'addresses.osm existiert');
    const out = fs.readFileSync(xml, 'utf8');
    const { ways, rels } = countKinds(out);

    // DER BUG-TRIGGER: Way 200 (unbenannt, nicht referenziert) darf NICHT
    // extrahiert werden. Mit dem alten "highway"-Filter wäre sie dabei gewesen
    // -> Millionen solcher unbenannter Straßen -> OOM.
    assert.ok(!ways.includes('200'), 'unbenannte Straße (Way 200) wird verworfen, gefunden: ' + ways.join(','));

    // Benannte Straße (Way 100) + Adress-Way (Way 300) + PLZ-Mitglied (Way 400) bleiben.
    assert.ok(ways.includes('100'), 'benannte Straße (Way 100) extrahiert');
    assert.ok(ways.includes('300'), 'Adress-Way (Way 300) extrahiert');
    assert.ok(ways.includes('400'), 'PLZ-Mitglied (Way 400) als referenziert erhalten');
    // PLZ-Grenze (Relation 900) bleibt.
    assert.ok(rels.includes('900'), 'PLZ-Grenze (Relation 900) extrahiert');

    // Parser: benannte Straße + Adress-Way werden zu Straßen-Einträgen.
    const addrs = await osm.parseAddressObjectsStream(xml);
    const byName = new Map(addrs.map((a) => [a.name, a]));
    assert.ok(byName.has('Feldstraße'), 'Feldstraße (benannt) im Index');
    assert.ok(byName.has('Adressweg'), 'Adressweg (addr) im Index');
    // Cölestin-Szenario: benannte Straße OHNE eigene addr-Tags erhält PLZ/Ort
    // über das umschließende PLZ-Gebiet (Relation 900).
    const feld = byName.get('Feldstraße');
    assert.strictEqual(feld.plz, '12345', 'Feldstraße PLZ über PLZ-Grenze: ' + feld.plz);
    assert.strictEqual(feld.ort, 'Beispiel', 'Feldstraße Ort über PLZ-Grenze: ' + feld.ort);
    // Die unbenannte Straße taucht NICHT als Straßen-Eintrag auf (hat keinen Namen).
    assert.ok(addrs.every((a) => a.name), 'jeder Eintrag hat einen Namen');
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});

// --- v1.0.0-rc9: Zwei-Pass-Streaming (OOM-Fix) -----------------------------
// parseAddressObjectsStream darf NICHT mehr alle Ways im Array halten
// (OOM bei mehreren Bundesländern). Der Zwei-Pass-Streaming-Pfad muss
// EXAKT dieselben Straßen-Einträge liefern wie der Array-Pfad
// (parseAddressObjects). Fixture: add-locations-to-ways-Ausgabe
// (inline lat/lon an <nd>), PLZ-Relation + geschlossener Polygon-Way.
test('Streaming-Pfad liefert dieselben Einträge wie Array-Pfad (v1.0.0-rc9)', async () => {
  const osm = require('../../src/core/osm');
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<osm version="0.6" generator="test">
  <node id="1" lat="51.005" lon="10.005"/>
  <node id="2" lat="51.005" lon="10.015"/>
  <node id="3" lat="51.015" lon="10.005"/>
  <node id="4" lat="51.015" lon="10.015"/>
  <node id="5" lat="51.020" lon="10.010"/>
  <node id="40" lat="51.000" lon="10.000"/>
  <node id="41" lat="51.000" lon="10.030"/>
  <node id="42" lat="51.030" lon="10.030"/>
  <node id="43" lat="51.030" lon="10.000"/>
  <node id="50" lat="52.000" lon="11.000"/>
  <node id="51" lat="52.000" lon="11.030"/>
  <node id="52" lat="52.030" lon="11.030"/>
  <node id="53" lat="52.030" lon="11.000"/>
  <!-- Way 100: benannte Straße (highway+name), PLZ über Relation 900. -->
  <way id="100">
    <nd ref="1" lat="51.005" lon="10.005"/>
    <nd ref="2" lat="51.005" lon="10.015"/>
    <tag k="highway" v="residential"/>
    <tag k="name" v="Feldstraße"/>
  </way>
  <!-- Way 300: Adress-Way mit Hausnummer (Gebäude). -->
  <way id="300">
    <nd ref="3" lat="51.015" lon="10.005"/>
    <nd ref="4" lat="51.015" lon="10.015"/>
    <tag k="addr:street" v="Adressweg"/>
    <tag k="addr:housenumber" v="7"/>
    <tag k="addr:postcode" v="12345"/>
    <tag k="addr:city" v="Beispiel"/>
  </way>
  <!-- Way 301: Adress-Way ohne Hausnummer (Straßenzug). -->
  <way id="301">
    <nd ref="3" lat="51.015" lon="10.005"/>
    <nd ref="4" lat="51.015" lon="10.015"/>
    <tag k="addr:street" v="Zugweg"/>
    <tag k="addr:postcode" v="12345"/>
    <tag k="addr:city" v="Beispiel"/>
  </way>
  <!-- Way 400: PLZ-Polygon (Mitglied der Relation 900). -->
  <way id="400">
    <nd ref="40" lat="51.000" lon="10.000"/>
    <nd ref="41" lat="51.000" lon="10.030"/>
    <nd ref="42" lat="51.030" lon="10.030"/>
    <nd ref="43" lat="51.030" lon="10.000"/>
    <nd ref="40" lat="51.000" lon="10.000"/>
  </way>
  <!-- Way 500: geschlossener Polygon-Way mit boundary=postal_code (Way-Form). -->
  <way id="500">
    <nd ref="50" lat="52.000" lon="11.000"/>
    <nd ref="51" lat="52.000" lon="11.030"/>
    <nd ref="52" lat="52.030" lon="11.030"/>
    <nd ref="53" lat="52.030" lon="11.000"/>
    <nd ref="50" lat="52.000" lon="11.000"/>
    <tag k="boundary" v="postal_code"/>
    <tag k="postcode" v="54321"/>
    <tag k="name" v="Weitort"/>
  </way>
  <!-- Way 600: benannte Straße im zweiten PLZ-Gebiet (Way-Form). -->
  <way id="600">
    <nd ref="50" lat="52.010" lon="11.010"/>
    <nd ref="51" lat="52.010" lon="11.020"/>
    <tag k="highway" v="residential"/>
    <tag k="name" v="Weitstraße"/>
  </way>
  <!-- Node 5: Adress-Node mit Hausnummer. -->
  <node id="5" lat="51.020" lon="10.010">
    <tag k="addr:street" v="Nodeweg"/>
    <tag k="addr:housenumber" v="3"/>
    <tag k="addr:postcode" v="12345"/>
    <tag k="addr:city" v="Beispiel"/>
  </node>
  <!-- PLZ-Grenze (Relation 900), Mitglied = Way 400. -->
  <relation id="900">
    <member type="way" ref="400" role="outer"/>
    <tag k="boundary" v="postal_code"/>
    <tag k="postcode" v="12345"/>
    <tag k="name" v="Beispiel"/>
  </relation>
</osm>`;
  const byName = (arr) => new Map(arr.map((a) => [a.name, a]));
  const fromArray = byName(osm.parseAddressObjects(xml));
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'geo-stream-'));
  const xmlPath = path.join(workDir, 'addresses.osm');
  try {
    fs.writeFileSync(xmlPath, xml);
    const phases = [];
    const fromStream = byName(await osm.parseAddressObjectsStream(xmlPath, {
      onPhase: (p) => phases.push(p),
    }));
    // v1.0.0-rc10: Phasen-Callbacks feuern in Reihenfolge (Diagnose-Logs).
    assert.deepStrictEqual(phases, ['pass1', 'pass2', 'polys', 'pass3']);
    // Gleiche Straßen-Einträge (Name, PLZ, Ort, Punkte).
    assert.deepStrictEqual([...fromStream.keys()].sort(), [...fromArray.keys()].sort(),
      'gleiche Straßen-Namen');
    for (const [name, a] of fromArray) {
      const b = fromStream.get(name);
      assert.ok(b, name + ' im Streaming-Pfad vorhanden');
      assert.strictEqual(b.plz, a.plz, name + ': PLZ');
      assert.strictEqual(b.ort, a.ort, name + ': Ort');
      assert.deepStrictEqual(b.points, a.points, name + ': Punkte');
    }
    // Cölestin-Szenario: Feldstraße PLZ über Relation 900.
    assert.strictEqual(fromStream.get('Feldstraße').plz, '12345', 'Feldstraße PLZ über Relation');
    // Way-Form: Weitstraße PLZ über geschlossenen Polygon-Way 500.
    assert.strictEqual(fromStream.get('Weitstraße').plz, '54321', 'Weitstraße PLZ über Polygon-Way');
    assert.strictEqual(fromStream.get('Weitstraße').ort, 'Weitort', 'Weitstraße Ort über Polygon-Way');
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});

// --- v1.0.0-rc11: Vor-Filter (prefilter) -----------------------------------
// prefilter darf elementToObj() überspringen, muss aber eine ÜBERMENGE
// von keep() sein: kein Objekt, das keep() behalten würde, darf vom
// Vor-Filter abgelehnt werden. Hier: boundary-Vor-Filter über den
// Rohtext (k="boundary") + keep() auf dem geparsten Objekt.
test('prefilter überspringt nur sicher verworfene Elemente (v1.0.0-rc11)', () => {
  const { createOsmXmlParser } = require('../../src/core/osm/parseOsmXml');
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<osm version="0.6">
  <node id="1" lat="51.0" lon="10.0"/>
  <way id="100">
    <nd ref="1" lat="51.0" lon="10.0"/>
    <tag k="highway" v="residential"/>
    <tag k="name" v="Normale Straße"/>
  </way>
  <way id="400">
    <nd ref="1" lat="51.0" lon="10.0"/>
    <tag k="boundary" v="postal_code"/>
    <tag k="postcode" v="12345"/>
  </way>
  <relation id="900">
    <member type="way" ref="400" role="outer"/>
    <tag k="boundary" v="postal_code"/>
    <tag k="postcode" v="12345"/>
  </relation>
</osm>`;
  const keep = (o) => o.tags && o.tags.boundary === 'postal_code';
  const prefilter = (_tag, _open, raw) => raw.includes('k="boundary"');
  const withPre = createOsmXmlParser(keep, null, prefilter);
  withPre.feed(xml);
  const withoutPre = createOsmXmlParser(keep);
  withoutPre.feed(xml);
  assert.deepStrictEqual(withPre.finish(), withoutPre.finish(),
    'Vor-Filter liefert exakt dieselben Objekte wie ohne Vor-Filter');
  assert.strictEqual(withPre.finish().length, 2, 'Way 400 + Relation 900 behalten');
});

// --- v1.0.0-rc12: onFlush liefert dieselben Straßen wie der Array-Pfad -----
test('onFlush-Batches entsprechen dem Array-Pfad (v1.0.0-rc12)', async () => {
  const osm = require('../../src/core/osm');
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<osm version="0.6">
  <way id="100">
    <nd ref="1" lat="51.005" lon="10.005"/>
    <nd ref="2" lat="51.005" lon="10.015"/>
    <tag k="highway" v="residential"/>
    <tag k="name" v="Feldstraße"/>
  </way>
  <way id="300">
    <nd ref="3" lat="51.015" lon="10.005"/>
    <tag k="addr:street" v="Adressweg"/>
    <tag k="addr:housenumber" v="7"/>
    <tag k="addr:postcode" v="12345"/>
    <tag k="addr:city" v="Beispiel"/>
  </way>
</osm>`;
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'geo-flush-'));
  const xmlPath = path.join(workDir, 'addresses.osm');
  try {
    fs.writeFileSync(xmlPath, xml);
    const fromArray = osm.parseAddressObjects(xml);
    const batches = [];
    const total = await osm.parseAddressObjectsStream(xmlPath, {
      onFlush: (streets) => batches.push(...streets),
    });
    assert.strictEqual(total, fromArray.length, 'gelieferte Gesamtzahl');
    const byName = (arr) => new Map(arr.map((a) => [a.name, a]));
    const a = byName(fromArray);
    const b = byName(batches);
    assert.deepStrictEqual([...b.keys()].sort(), [...a.keys()].sort(), 'gleiche Straßen');
    for (const [name, entry] of a) {
      assert.deepStrictEqual(b.get(name).points, entry.points, name + ': Punkte');
    }
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});
