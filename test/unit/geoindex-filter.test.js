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
