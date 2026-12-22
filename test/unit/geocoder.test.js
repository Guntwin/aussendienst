'use strict';
const test = require('node:test');
const assert = require('node:assert');
const os = require('os');
const fs = require('fs');
const path = require('path');
const { open } = require('../../src/core/db');
const geocoder = require('../../src/core/geocoder');

function tmpDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'geo-'));
  return open(dir);
}

// Beispiel-OSM-Adressdaten:
// - "Hauptstraße" in PLZ 12345, Ort "Beispiel" mit HN 1,3,5
// - "Hauptstraße" in PLZ 12345, Ort "Anders" mit HN 1  (uneindeutig!)
// - "Musterweg" in PLZ 54321, Ort "Test" mit HN 1,2,10
const OSM = [
  { name: 'Hauptstraße', plz: '12345', ort: 'Beispiel', wayId: 100,
    points: [
      { lat: 50.000, lon: 8.000, number: '1', nodeId: 1 },
      { lat: 50.001, lon: 8.001, number: '3', nodeId: 2 },
      { lat: 50.002, lon: 8.002, number: '5', nodeId: 3 },
    ] },
  { name: 'Hauptstraße', plz: '12345', ort: 'Anders', wayId: 200,
    points: [ { lat: 51.000, lon: 9.000, number: '1', nodeId: 4 } ] },
  { name: 'Musterweg', plz: '54321', ort: 'Test', wayId: 300,
    points: [
      { lat: 52.000, lon: 10.000, number: '1', nodeId: 5 },
      { lat: 52.001, lon: 10.001, number: '2', nodeId: 6 },
      { lat: 52.010, lon: 10.010, number: '10', nodeId: 7 },
    ] },
];

test('splitStreet trennt Name und Hausnummer', () => {
  assert.deepStrictEqual(geocoder.splitStreet('Hauptstraße 1'), { name: 'Hauptstraße', number: '1' });
  assert.deepStrictEqual(geocoder.splitStreet('Musterweg 12a'), { name: 'Musterweg', number: '12a' });
  assert.deepStrictEqual(geocoder.splitStreet('Bahnhof'), { name: 'Bahnhof', number: null });
});

test('normalize vereinheitlicht Umlaute und Groß/Klein', () => {
  assert.strictEqual(geocoder.normalize('Hauptstraße'), 'hauptstrasse');
  assert.strictEqual(geocoder.normalize('  MÜHLE  Weg '), 'muehle weg');
});

test('exakter Treffer: Straße + PLZ + Ort + Hausnummer', () => {
  const db = tmpDb();
  geocoder.buildIndex(db, OSM);
  const r = geocoder.search(db, { street: 'Hauptstraße 3', plz: '12345', ort: 'Beispiel' });
  assert.strictEqual(r.status, 'exact');
  assert.strictEqual(r.results.length, 1);
  assert.ok(Math.abs(r.results[0].lat - 50.001) < 1e-9);
  assert.strictEqual(r.results[0].interpolated, false);
});

test('uneindeutig: gleiche Straße+PLZ in zwei Orten -> multiple', () => {
  const db = tmpDb();
  geocoder.buildIndex(db, OSM);
  // PLZ 12345, aber Ort weggelassen -> beide "Hauptstraße 1" (Beispiel + Anders)
  const r = geocoder.search(db, { street: 'Hauptstraße 1', plz: '12345', ort: '' });
  assert.strictEqual(r.status, 'multiple');
  assert.strictEqual(r.results.length, 2);
});

test('uneindeutig: Ort angegeben -> eindeutiger Treffer', () => {
  const db = tmpDb();
  geocoder.buildIndex(db, OSM);
  const r = geocoder.search(db, { street: 'Hauptstraße 1', plz: '12345', ort: 'Anders' });
  assert.strictEqual(r.status, 'exact');
  assert.strictEqual(r.results[0].ort, 'Anders');
});

test('Interpolation: fehlende Hausnummer wird geschätzt', () => {
  const db = tmpDb();
  geocoder.buildIndex(db, OSM);
  // Musterweg 6 liegt zwischen 2 (52.001) und 10 (52.010)
  const r = geocoder.search(db, { street: 'Musterweg 6', plz: '54321', ort: 'Test' });
  assert.strictEqual(r.status, 'exact'); // ein interpolierter Punkt
  assert.strictEqual(r.results[0].interpolated, true);
  // 6 ist (6-2)/(10-2)=0.5 zwischen 2 und 10
  const expectedLat = 52.001 + (52.010 - 52.001) * 0.5;
  assert.ok(Math.abs(r.results[0].lat - expectedLat) < 1e-9);
});

test('nicht gefunden: unbekannte Straße', () => {
  const db = tmpDb();
  geocoder.buildIndex(db, OSM);
  const r = geocoder.search(db, { street: 'Keine Straße 5', plz: '00000', ort: 'Nirgendwo' });
  assert.strictEqual(r.status, 'not_found');
});

test('Umlaut-unabhängige Suche', () => {
  const db = tmpDb();
  geocoder.buildIndex(db, OSM);
  const r = geocoder.search(db, { street: 'Hauptstrasse 3', plz: '12345', ort: 'Beispiel' });
  assert.strictEqual(r.status, 'exact');
});

test('PLZ/Ort angegeben aber nicht geladen -> nicht gefunden (keine fremden Orte)', () => {
  // "Hauptstraße 3" gibt es im Index nur in PLZ 12345 (Beispiel/Anders).
  // Gesucht mit PLZ 99999 + Ort "Fremdort": Die Straße existiert dort NICHT
  // im geladenen Gebiet -> nicht gefunden. Früher wurde auf "nur Name"
  // zurückgefallen und lieferte die Hauptstraßen aus 12345 (falscher Ort).
  const db = tmpDb();
  geocoder.buildIndex(db, OSM);
  const r = geocoder.search(db, { street: 'Hauptstraße 3', plz: '99999', ort: 'Fremdort' });
  assert.strictEqual(r.status, 'not_found');
  assert.strictEqual(r.reason, 'street_not_found');
});

test('nur PLZ angegeben (keine im Index) -> nicht gefunden, keine fremden Orte', () => {
  const db = tmpDb();
  geocoder.buildIndex(db, OSM);
  const r = geocoder.search(db, { street: 'Hauptstraße 3', plz: '99999', ort: '' });
  assert.strictEqual(r.status, 'not_found');
  assert.strictEqual(r.reason, 'street_not_found');
});

test('nur Name (ohne PLZ/Ort) -> liefert alle Straßen mit diesem Namen', () => {
  // Ohne PLZ/Ort bleibt der Name-Only-Modus (bewusst, z. B. für Ortsnamen
  // ohne Hausnummer). "Hauptstraße" existiert in 2 Orten -> multiple.
  const db = tmpDb();
  geocoder.buildIndex(db, OSM);
  const r = geocoder.search(db, { street: 'Hauptstraße', plz: '', ort: '' });
  assert.strictEqual(r.status, 'multiple');
  assert.strictEqual(r.results.length, 2);
});

// --- Regressionstests: OSM-Parser + Abkürzungen + suburb (v0.7.0) ----------
// Diese Tests sichern die vier Fixes, die nötig waren, damit reale OSM-
// Adressen gefunden werden (Gebäude-Ways, selbstschließende Nodes,
// "Str."-Abkürzung, addr:suburb).

const { parseOsmXml } = require('../../src/core/osm/parseOsmXml');
const osm = require('../../src/core/osm');

test('Fix 1: selbstschließende Nodes (osmium-Format) werden geparst', () => {
  // osmium tags-filter schreibt Nodes als <node …/> (selbstschließend).
  // Früher: nur <node …>…</node> erkannt -> Ways verloren ihre Geometrie.
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<osm version="0.6">
<node id="1" lat="50.8279" lon="10.6641"/>
<node id="2" lat="50.8280" lon="10.6642"/>
<way id="100">
  <nd ref="1"/><nd ref="2"/>
  <tag k="addr:street" v="Testweg"/>
  <tag k="addr:housenumber" v="1"/>
</way>
</osm>`;
  const objs = parseOsmXml(xml);
  const nodes = objs.filter(o => o.type === 'node');
  const ways = objs.filter(o => o.type === 'way');
  assert.strictEqual(nodes.length, 2, 'beide Nodes geparst');
  assert.strictEqual(ways[0].nodes.length, 2, 'Way hat Geometrie');
});

test('Fix 2: Hausnummern an Gebäude-Ways werden gelesen', () => {
  // OSM trägt Adressen meist an Gebäuden (building=yes) als Ways, nicht an
  // Nodes. Früher: nur Node-Hausnummern gelesen -> Straße im Index, aber
  // 0 Punkte -> "nicht gefunden".
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<osm version="0.6">
<node id="1" lat="50.8279" lon="10.6641"/>
<node id="2" lat="50.8280" lon="10.6642"/>
<node id="3" lat="50.8281" lon="10.6643"/>
<node id="4" lat="50.8282" lon="10.6644"/>
<way id="100">
  <nd ref="1"/><nd ref="2"/><nd ref="3"/><nd ref="4"/>
  <tag k="addr:street" v="An der Klostermauer"/>
  <tag k="addr:housenumber" v="3"/>
  <tag k="addr:postcode" v="99887"/>
  <tag k="addr:city" v="Georgenthal"/>
  <tag k="building" v="yes"/>
</way>
</osm>`;
  const streets = osm.parseAddressObjects(xml);
  assert.strictEqual(streets.length, 1);
  assert.strictEqual(streets[0].name, 'An der Klostermauer');
  const hns = streets[0].points.filter(p => p.number != null).map(p => p.number);
  assert.deepStrictEqual(hns, ['3'], 'Hausnummer 3 am Gebäude-Way');
  // Position = Schwerpunkt der Gebäudekontur (zwischen den 4 Nodes).
  assert.ok(streets[0].points[0].lat >= 50.8279 && streets[0].points[0].lat <= 50.8282);
});

test('Fix 2 (End-to-End): Gebäude-Way-Adresse wird gefunden', () => {
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<osm version="0.6">
<node id="1" lat="50.8279" lon="10.6641"/>
<node id="2" lat="50.8280" lon="10.6642"/>
<node id="3" lat="50.8281" lon="10.6643"/>
<node id="4" lat="50.8282" lon="10.6644"/>
<way id="100">
  <nd ref="1"/><nd ref="2"/><nd ref="3"/><nd ref="4"/>
  <tag k="addr:street" v="An der Klostermauer"/>
  <tag k="addr:housenumber" v="3"/>
  <tag k="addr:postcode" v="99887"/>
  <tag k="addr:city" v="Georgenthal"/>
  <tag k="building" v="yes"/>
</way>
</osm>`;
  const db = tmpDb();
  geocoder.buildIndex(db, osm.parseAddressObjects(xml));
  const r = geocoder.search(db, { street: 'An der Klostermauer 3', plz: '99887', ort: 'Georgenthal' });
  assert.strictEqual(r.status, 'exact');
  assert.strictEqual(r.results[0].number, '3');
  assert.strictEqual(r.results[0].interpolated, false);
});

test('Fix 3: Straßentyp-Abkürzungen werden expandiert', () => {
  // "Str."/"Str" -> "Straße", "Wg." -> "Weg", "Pl." -> "Platz".
  assert.strictEqual(geocoder.normalize('Albert-Lindner-Str.'), 'albert-lindner-strasse');
  assert.strictEqual(geocoder.normalize('Albert-Lindner-Straße'), 'albert-lindner-strasse');
  assert.strictEqual(geocoder.normalize('Muster-Weg'), 'muster-weg');
  assert.strictEqual(geocoder.normalize('Muster-Wg.'), 'muster-weg');
  assert.strictEqual(geocoder.normalize('Haupt-Pl.'), 'haupt-platz');
  assert.strictEqual(geocoder.normalize('Garten-Gasse'), 'garten-gasse');
  assert.strictEqual(geocoder.normalize('Garten-Gstr.'), 'garten-gasse');
  // Vollständige Namen bleiben unverändert.
  assert.strictEqual(geocoder.normalize('Hauptstraße'), 'hauptstrasse');
});

test('Fix 3 (End-to-End): "Str." matcht "Straße" im Index', () => {
  const db = tmpDb();
  geocoder.buildIndex(db, [
    { name: 'Albert-Lindner-Straße', plz: '99518', ort: 'Bad Sulza', wayId: 1,
      points: [ { lat: 51.09, lon: 11.62, number: '13', nodeId: 1 } ] },
  ]);
  const r = geocoder.search(db, { street: 'Albert-Lindner-Str. 13', plz: '99518', ort: 'Bad Sulza' });
  assert.strictEqual(r.status, 'exact');
  assert.strictEqual(r.results[0].number, '13');
});

test('Fix 4: addr:suburb wird als Orts-Option gelesen (Bad Kösen)', () => {
  // Bad Kösen ist in OSM: city="Naumburg (Saale)" + suburb="Bad Kösen".
  // Der gesuchte Ort "Bad Kösen" muss gegen suburb matchen.
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<osm version="0.6">
<node id="5" lat="51.13" lon="11.72">
  <tag k="addr:street" v="Bahnhofstraße"/>
  <tag k="addr:housenumber" v="3"/>
  <tag k="addr:postcode" v="06628"/>
  <tag k="addr:city" v="Naumburg (Saale)"/>
  <tag k="addr:suburb" v="Bad Kösen"/>
</node>
</osm>`;
  const db = tmpDb();
  geocoder.buildIndex(db, osm.parseAddressObjects(xml));
  const r = geocoder.search(db, { street: 'Bahnhofstraße 3', plz: '06628', ort: 'Bad Kösen' });
  assert.strictEqual(r.status, 'exact');
  assert.strictEqual(r.results[0].number, '3');
  // Anzeigename: der gesuchte Ort (Bad Kösen), nicht city (Naumburg).
  assert.strictEqual(r.results[0].ort, 'Bad Kösen');
});

// --- v0.8.3: Straßen ohne Adressdaten (highway+name) + PLZ-Grenzen ---------
// Der Root Cause für die nicht gefundenen Thüringen-Adressen: In OSM liegen
// die meisten Straßen als highway-Ways mit name-Tag OHNE addr:street vor.
// Der alte Filter (nur addr:street) hat sie nie extrahiert -> "nicht
// gefunden", obwohl die Straße im geladenen Bundesland war.

// PLZ-Grenze (boundary=postal_code) als geschlossener Polygon-Way +
// benannte Straße (highway+name) innerhalb, OHNE Adress-Tags.
const HWAY_XML = `<?xml version="1.0" encoding="UTF-8"?>
<osm version="0.6">
<node id="1" lat="50.500" lon="11.000"/>
<node id="2" lat="50.500" lon="11.010"/>
<node id="3" lat="50.510" lon="11.010"/>
<node id="4" lat="50.510" lon="11.000"/>
<node id="5" lat="50.505" lon="11.002"/>
<node id="6" lat="50.505" lon="11.008"/>
<way id="10">
  <nd ref="1"/><nd ref="2"/><nd ref="3"/><nd ref="4"/><nd ref="1"/>
  <tag k="boundary" v="postal_code"/>
  <tag k="postcode" v="99955"/>
  <tag k="name" v="Bad Tennstedt"/>
</way>
<way id="20">
  <nd ref="5"/><nd ref="6"/>
  <tag k="highway" v="residential"/>
  <tag k="name" v="Cölestin-August-Just-Straße"/>
</way>
</osm>`;

test('v0.8.3: benannte Straße ohne Adressdaten wird gefunden (Centroid)', () => {
  // Cölestin-August-Just-Straße liegt in OSM nur als highway-Way mit name
  // (kein addr:street, keine Hausnummern). Ohne PLZ/Ort im Way -> PLZ/Ort
  // aus der umschließenden PLZ-Grenze (99955 Bad Tennstedt).
  const db = tmpDb();
  geocoder.buildIndex(db, osm.parseAddressObjects(HWAY_XML));
  const r = geocoder.search(db, { street: 'Cölestin-August-Just-Straße', plz: '99955', ort: 'Bad Tennstedt' });
  assert.strictEqual(r.status, 'exact', 'Status: ' + r.status + ' (reason: ' + (r.reason || '') + ')');
  assert.strictEqual(r.results.length, 1);
  // Position = Straßen-Centroid (zwischen den beiden Nodes).
  assert.ok(Math.abs(r.results[0].lat - 50.505) < 1e-9);
  assert.ok(Math.abs(r.results[0].lon - 11.005) < 1e-9);
  assert.strictEqual(r.results[0].interpolated, false);
});

test('v0.8.3: Hausnummer an Straße ohne HN-Daten -> Straßen-Centroid (interpoliert)', () => {
  // Richard-Wagner-Straße 2b: Straße vorhanden (highway+name, PLZ über
  // PLZ-Grenze 99423 Weimar), aber in OSM keine Hausnummern -> keine
  // Interpolation möglich. Fallback: Straßen-Centroid, als "interpoliert"
  // markiert (besser als "nicht gefunden").
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<osm version="0.6">
<node id="1" lat="50.970" lon="11.290"/>
<node id="2" lat="50.970" lon="11.300"/>
<node id="3" lat="50.980" lon="11.300"/>
<node id="4" lat="50.980" lon="11.290"/>
<node id="5" lat="50.978" lon="11.296"/>
<node id="6" lat="50.979" lon="11.297"/>
<way id="10">
  <nd ref="1"/><nd ref="2"/><nd ref="3"/><nd ref="4"/><nd ref="1"/>
  <tag k="boundary" v="postal_code"/>
  <tag k="postcode" v="99423"/>
  <tag k="name" v="Weimar"/>
</way>
<way id="20">
  <nd ref="5"/><nd ref="6"/>
  <tag k="highway" v="residential"/>
  <tag k="name" v="Richard-Wagner-Straße"/>
</way>
</osm>`;
  const db = tmpDb();
  geocoder.buildIndex(db, osm.parseAddressObjects(xml));
  const r = geocoder.search(db, { street: 'Richard-Wagner-Straße 2b', plz: '99423', ort: 'Weimar' });
  assert.strictEqual(r.status, 'exact', 'Status: ' + r.status + ' (reason: ' + (r.reason || '') + ')');
  assert.strictEqual(r.results[0].interpolated, true, 'als interpoliert markiert');
  assert.ok(Math.abs(r.results[0].lat - 50.9785) < 1e-9, 'Centroid der Straße');
});

test('v0.8.3: PLZ/Ort-Zuordnung über PLZ-Grenze (Point-in-Polygon)', () => {
  // Die Straße hat keine eigenen Adress-Tags; PLZ+Ort kommen aus der
  // PLZ-Grenze. Suche mit PLZ+Ort aus der Grenze muss matchen.
  const streets = osm.parseAddressObjects(HWAY_XML);
  assert.strictEqual(streets.length, 1);
  assert.strictEqual(streets[0].plz, '99955', 'PLZ aus PLZ-Grenze');
  assert.strictEqual(streets[0].ort, 'Bad Tennstedt', 'Ort aus PLZ-Grenze');
});

// v0.8.12: Regressionstest für den postal_code-Tag-Bug. In OSM tragen
// PLZ-Grenzen standardmäßig das Tag `postal_code` (mit Unterstrich) –
// `postcode` (ohne) ist die seltene Variante (HWAY_XML oben). Zuvor wurde
// NUR `postcode` gelesen -> in Thüringen (alle 317 PLZ-Relationen nutzen
// `postal_code`) wurden 0 PLZ-Polygone gebaut -> jede Straße OHNE eigenes
// addr:postcode-Tag bekam plz=null und war für den Geocoder unsichtbar
// (Cölestin-August-Just-Straße · 99955 Bad Tennstedt: im Index mit
// PLZ=NULL/Ort=NULL, obwohl sie auf osm.org gefunden wird).
test('v0.8.12: PLZ-Grenze mit standardmäßigem postal_code-Tag (mit Unterstrich)', () => {
  // Exakt wie die realen Thüringen-Daten: `postal_code` (nicht `postcode`),
  // kein name-Tag, aber note-Tag im Format "<PLZ> <Ort>".
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<osm version="0.6">
<node id="1" lat="51.150" lon="10.830"/>
<node id="2" lat="51.150" lon="10.840"/>
<node id="3" lat="51.160" lon="10.840"/>
<node id="4" lat="51.160" lon="10.830"/>
<node id="5" lat="51.157" lon="10.838"/>
<node id="6" lat="51.157" lon="10.839"/>
<way id="10">
  <nd ref="1"/><nd ref="2"/><nd ref="3"/><nd ref="4"/><nd ref="1"/>
  <tag k="boundary" v="postal_code"/>
  <tag k="postal_code" v="99955"/>
  <tag k="note" v="99955 Bad Tennstedt"/>
</way>
<way id="20">
  <nd ref="5"/><nd ref="6"/>
  <tag k="highway" v="residential"/>
  <tag k="name" v="Cölestin-August-Just-Straße"/>
</way>
</osm>`;
  const streets = osm.parseAddressObjects(xml);
  assert.strictEqual(streets.length, 1);
  assert.strictEqual(streets[0].plz, '99955', 'PLZ aus postal_code-Tag');
  assert.strictEqual(streets[0].ort, 'Bad Tennstedt', 'Ort aus note-Tag');
  // Suche mit PLZ+Ort findet die Straße (vorher: street_not_found).
  const db = tmpDb();
  geocoder.buildIndex(db, streets);
  const r = geocoder.search(db, { street: 'Cölestin-August-Just-Straße', plz: '99955', ort: 'Bad Tennstedt' });
  assert.strictEqual(r.status, 'exact', 'Status: ' + r.status + ' (reason: ' + (r.reason || '') + ')');
});

test('v0.8.3: Straße außerhalb aller PLZ-Grenzen bleibt ohne PLZ (nur Name-Suche)', () => {
  // Highway-Way ohne PLZ-Grenze: plz/ort bleiben null. Suche mit PLZ/Ort
  // findet sie NICHT (bewusst: keine falsche Zuordnung), Name-only schon.
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<osm version="0.6">
<node id="1" lat="50.978" lon="11.296"/>
<node id="2" lat="50.979" lon="11.297"/>
<way id="20">
  <nd ref="1"/><nd ref="2"/>
  <tag k="highway" v="residential"/>
  <tag k="name" v="Unbekannte Straße"/>
</way>
</osm>`;
  const db = tmpDb();
  geocoder.buildIndex(db, osm.parseAddressObjects(xml));
  const withPlz = geocoder.search(db, { street: 'Unbekannte Straße 1', plz: '99423', ort: 'Weimar' });
  assert.strictEqual(withPlz.status, 'not_found', 'PLZ/Ort nicht zugeordnet -> nicht gefunden');
  const nameOnly = geocoder.search(db, { street: 'Unbekannte Straße', plz: '', ort: '' });
  assert.strictEqual(nameOnly.status, 'exact', 'Name-only findet die Straße');
});

test('v0.8.3: verschachtelte PLZ-Grenzen -> innerstes Gebiet gewinnt', () => {
  // Große PLZ 99999 (außen) + kleine PLZ 99998 (innen). Straße in der
  // inneren -> PLZ 99998.
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<osm version="0.6">
<node id="1" lat="50.500" lon="11.000"/>
<node id="2" lat="50.500" lon="11.020"/>
<node id="3" lat="50.520" lon="11.020"/>
<node id="4" lat="50.520" lon="11.000"/>
<node id="5" lat="50.505" lon="11.005"/>
<node id="6" lat="50.505" lon="11.015"/>
<node id="7" lat="50.515" lon="11.015"/>
<node id="8" lat="50.515" lon="11.005"/>
<node id="9" lat="50.510" lon="11.008"/>
<node id="10" lat="50.510" lon="11.012"/>
<way id="10">
  <nd ref="1"/><nd ref="2"/><nd ref="3"/><nd ref="4"/><nd ref="1"/>
  <tag k="boundary" v="postal_code"/>
  <tag k="postcode" v="99999"/>
</way>
<way id="11">
  <nd ref="5"/><nd ref="6"/><nd ref="7"/><nd ref="8"/><nd ref="5"/>
  <tag k="boundary" v="postal_code"/>
  <tag k="postcode" v="99998"/>
</way>
<way id="20">
  <nd ref="9"/><nd ref="10"/>
  <tag k="highway" v="residential"/>
  <tag k="name" v="Innere Straße"/>
</way>
</osm>`;
  const streets = osm.parseAddressObjects(xml);
  assert.strictEqual(streets.length, 1);
  assert.strictEqual(streets[0].plz, '99998', 'innerstes PLZ-Gebiet');
});

test('v0.8.3: vorhandene addr:street-Daten haben Vorrang vor highway-Way', () => {
  // Gleiche Straße als addr:street-Gebäude (mit HN) UND highway-Way.
  // Die exakte Hausnummer aus den Adressdaten muss gewonnen, nicht der
  // Centroid des highway-Ways.
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<osm version="0.6">
<node id="1" lat="50.500" lon="11.000"/>
<node id="2" lat="50.501" lon="11.001"/>
<node id="3" lat="50.502" lon="11.002"/>
<node id="4" lat="50.503" lon="11.003"/>
<way id="100">
  <nd ref="1"/><nd ref="2"/>
  <tag k="highway" v="residential"/>
  <tag k="name" v="Hauptstraße"/>
</way>
<way id="200">
  <nd ref="3"/><nd ref="4"/>
  <tag k="addr:street" v="Hauptstraße"/>
  <tag k="addr:housenumber" v="3"/>
  <tag k="addr:postcode" v="99955"/>
  <tag k="addr:city" v="Bad Tennstedt"/>
  <tag k="building" v="yes"/>
</way>
</osm>`;
  const db = tmpDb();
  geocoder.buildIndex(db, osm.parseAddressObjects(xml));
  const r = geocoder.search(db, { street: 'Hauptstraße 3', plz: '99955', ort: 'Bad Tennstedt' });
  assert.strictEqual(r.status, 'exact');
  // Exakte HN-Position (Schwerpunkt Gebäude-Way), nicht der highway-Centroid.
  assert.ok(Math.abs(r.results[0].lat - 50.5025) < 1e-9, 'exakte HN-Position');
  assert.strictEqual(r.results[0].interpolated, false);
});

// --- v0.8.8: diagnose() – Log-Diagnose für nicht geocodete Adressen --------
// diagnose() liefert eine menschenlesbare Diagnose (Suchstufen,
// Index-Statistik, ähnliche Straßen), die der Service in data/geocode.log
// schreibt. Damit sieht der Nutzer bei "offen", woran es scheitert.

test('diagnose: Straße nicht im Index -> street_not_found + ähnliche Straßen', () => {
  const db = tmpDb();
  geocoder.buildIndex(db, OSM);
  // "Fremde Straße" gibt es nicht. "Hauptstraße" (gleiche PLZ 12345)
  // sollte als ähnliche Straße auftauchen (Name-Teil "frem" matcht aber
  // NICHT – daher hier: keine ähnliche Straße, aber Index-Statistik + Stufen).
  const d = geocoder.diagnose(db, { street: 'Fremde Straße 5', plz: '12345', ort: 'Beispiel' });
  assert.strictEqual(d.found, false, 'Straße nicht im Index');
  assert.ok(Array.isArray(d.lines) && d.lines.length >= 3, 'mehrere Diagnose-Zeilen');
  const txt = d.lines.join('\n');
  assert.ok(/Suche: Straße="Fremde Straße 5"/.test(txt), 'Suche-zeile: ' + txt);
  assert.ok(/Normalisiert: name="fremde strasse"/.test(txt), 'Normalisiert-zeile');
  assert.ok(/Index: 3 Straßen/.test(txt), 'Index-Statistik (3 Straßen im OSM-Fixture)');
  assert.ok(/Stufe "Name\+PLZ\+Ort": 0 Treffer/.test(txt), 'Suchstufe Name+PLZ+Ort: 0');
  assert.ok(/NICHT im Index gefunden/.test(txt), 'Fazit: nicht gefunden');
});

test('diagnose: Straße gefunden, aber keine Hausnummern -> no_house_number + HN-Info', () => {
  const db = tmpDb();
  // Straße mit Centroid, aber OHNE Hausnummern (wie Richard-Wagner-Straße).
  geocoder.buildIndex(db, [
    { name: 'Richard-Wagner-Straße', plz: '99423', ort: 'Weimar', wayId: 1,
      points: [ { lat: 50.978, lon: 11.296 }, { lat: 50.979, lon: 11.297 } ] },
  ]);
  const d = geocoder.diagnose(db, { street: 'Richard-Wagner-Straße 2b', plz: '99423', ort: 'Weimar' });
  assert.strictEqual(d.found, true, 'Straße im Index');
  const txt = d.lines.join('\n');
  assert.ok(/Stufe "Name\+PLZ\+Ort": 1 Treffer/.test(txt), 'Straße gefunden (1 Treffer)');
  assert.ok(/Straße gefunden/.test(txt), 'Fazit: gefunden');
  assert.ok(/Hausnummern im Index: 0/.test(txt), '0 Hausnummern (Centroid-Fall)');
  assert.ok(/Centroid vorhanden/.test(txt), 'Centroid vorhanden');
  assert.ok(/Gesuchte Hausnummer "2b": nicht exakt vorhanden/.test(txt), 'HN 2b nicht exakt');
});

test('diagnose: Straße gefunden mit exakter Hausnummer -> exakt vorhanden', () => {
  const db = tmpDb();
  geocoder.buildIndex(db, OSM);
  // Hauptstraße 3 (HN 3 vorhanden) in PLZ 12345, Ort Beispiel.
  const d = geocoder.diagnose(db, { street: 'Hauptstraße 3', plz: '12345', ort: 'Beispiel' });
  assert.strictEqual(d.found, true, 'Straße im Index');
  const txt = d.lines.join('\n');
  assert.ok(/Straße gefunden/.test(txt), 'Straße gefunden');
  assert.ok(/Hausnummern im Index: 3/.test(txt), '3 Hausnummern');
  assert.ok(/Gesuchte Hausnummer "3": exakt vorhanden/.test(txt), 'HN 3 exakt vorhanden');
});

// --- v0.8.9: PLZ-Zuordnung per Majority-Vote (plzForStreet) -----------------
// Root Cause Cölestin-August-Just-Straße: Die PLZ-Zuordnung lief nur über den
// Straßen-Centroid. Kreuzt die Straße die PLZ-Grenze, liegt der Centroid auf
// der falschen Seite -> plz=null -> Straße unsichtbar für den Geocoder.
// plzForStreet testet ALLE Straßenpunkte (Majority-Vote).

const osmmod = require('../../src/core/osm');

// PLZ-Polygon wie postalCodePolygons() es aufbaut (Quadrat 50.50–50.51 / 11.00–11.01).
const POLY = {
  plz: '99955', name: 'Bad Tennstedt',
  pts: [
    { lat: 50.500, lon: 11.000 }, { lat: 50.500, lon: 11.010 },
    { lat: 50.510, lon: 11.010 }, { lat: 50.510, lon: 11.000 },
  ],
  bbox: { s: 50.500, w: 11.000, n: 50.510, e: 11.010 }, area: 0.0001,
};

test('plzForStreet: Straße kreuzt PLZ-Grenze, Mehrheit innen -> PLZ vergeben (Cölestin-Fall)', () => {
  // 2 Punkte weit außen (westlich), 2 innen. Der Centroid liegt außen
  // (alter Bug: plz=null), aber die INNEN-Punkte liefern die Stimmen.
  const pts = [
    { lat: 50.505, lon: 10.980 }, // außen
    { lat: 50.505, lon: 10.990 }, // außen
    { lat: 50.505, lon: 11.005 }, // innen
    { lat: 50.505, lon: 11.008 }, // innen
  ];
  // Centroid: lon = (10.980+10.990+11.005+11.008)/4 = 10.99575 -> außen!
  const centroid = {
    lat: pts.reduce((s, p) => s + p.lat, 0) / pts.length,
    lon: pts.reduce((s, p) => s + p.lon, 0) / pts.length,
  };
  assert.strictEqual(osmmod.plzForPoint(centroid.lat, centroid.lon, [POLY]).plz, null,
    'Centroid liegt außen (Reproduktion des alten Bugs)');
  const r = osmmod.plzForStreet(pts, [POLY]);
  assert.strictEqual(r.plz, '99955', 'Majority-Vote vergibt PLZ');
  assert.strictEqual(r.ort, 'Bad Tennstedt', 'Majority-Vote vergibt Ort');
});

test('plzForStreet: Straße komplett außerhalb -> null (keine Zuordnung)', () => {
  const pts = [
    { lat: 50.505, lon: 10.980 },
    { lat: 50.505, lon: 10.990 },
  ];
  assert.deepStrictEqual(osmmod.plzForStreet(pts, [POLY]), { plz: null, ort: null });
});

test('plzForStreet: Straße komplett innen -> PLZ (Normalfall unverändert)', () => {
  const pts = [
    { lat: 50.505, lon: 11.002 },
    { lat: 50.505, lon: 11.008 },
  ];
  assert.deepStrictEqual(osmmod.plzForStreet(pts, [POLY]), { plz: '99955', ort: 'Bad Tennstedt' });
});

test('plzForStreet: leere Punkte-Liste -> null (kein Crash)', () => {
  assert.deepStrictEqual(osmmod.plzForStreet([], [POLY]), { plz: null, ort: null });
  assert.deepStrictEqual(osmmod.plzForStreet(null, [POLY]), { plz: null, ort: null });
});

test('plzForStreet: zwei PLZ-Gebiete -> Gebiet mit meisten Punkten gewinnt', () => {
  const poly2 = {
    plz: '99956', name: 'Nachbar',
    pts: [
      { lat: 50.520, lon: 11.000 }, { lat: 50.520, lon: 11.010 },
      { lat: 50.530, lon: 11.010 }, { lat: 50.530, lon: 11.000 },
    ],
    bbox: { s: 50.520, w: 11.000, n: 50.530, e: 11.010 }, area: 0.0001,
  };
  // 1 Punkt in 99955, 3 Punkte in 99956 -> 99956 gewinnt.
  const pts = [
    { lat: 50.505, lon: 11.005 },
    { lat: 50.525, lon: 11.002 },
    { lat: 50.525, lon: 11.005 },
    { lat: 50.525, lon: 11.008 },
  ];
  assert.deepStrictEqual(osmmod.plzForStreet(pts, [POLY, poly2]), { plz: '99956', ort: 'Nachbar' });
});

// --- v0.8.9: diagnose() erkennt "Straße im Index, aber ohne PLZ/Ort" --------
// Der Cölestin-Fall: Straße wurde extrahiert, aber die PLZ-Grenz-Zuordnung
// lieferte NULL (alle Punkte außerhalb). Alle Suchstufen matchen 0 – die
// Diagnose muss jetzt unterscheiden zwischen "Straße fehlt komplett" und
// "Straße da, aber ohne PLZ/Ort".

test('diagnose: Straße im Index OHNE PLZ/Ort -> found + no_plz_assignment', () => {
  const db = tmpDb();
  // Straße mit plz=null/ort=null (wie nach fehlgeschlagener PLZ-Zuordnung).
  geocoder.buildIndex(db, [
    { name: 'Cölestin-August-Just-Straße', plz: null, ort: null, wayId: 1,
      points: [ { lat: 50.505, lon: 10.980 } ] },
  ]);
  const d = geocoder.diagnose(db, { street: 'Cölestin-August-Just-Straße', plz: '99955', ort: 'Bad Tennstedt' });
  assert.strictEqual(d.found, true, 'Straße IST im Index (nur nach Name)');
  assert.strictEqual(d.reason, 'no_plz_assignment', 'Grund: keine PLZ-Zuordnung');
  const txt = d.lines.join('\n');
  assert.ok(/Stufe "Name\+PLZ\+Ort": 0 Treffer/.test(txt), 'alle Stufen 0 Treffer');
  assert.ok(/Straße IST im Index, aber OHNE passende PLZ\/Ort/.test(txt), 'klare Unterscheidung');
  assert.ok(/PLZ=NULL/.test(txt), 'zeigt PLZ=NULL aus dem Index');
  assert.ok(/PLZ-Grenz-Zuordnung lieferte/.test(txt), 'Ursache erklärt');
});

test('diagnose: Straße komplett fehlt -> found=false (wie bisher)', () => {
  const db = tmpDb();
  geocoder.buildIndex(db, [
    { name: 'Andere Straße', plz: '99955', ort: 'Bad Tennstedt', wayId: 1,
      points: [ { lat: 50.505, lon: 11.005 } ] },
  ]);
  const d = geocoder.diagnose(db, { street: 'Fremde Straße', plz: '99955', ort: 'Bad Tennstedt' });
  assert.strictEqual(d.found, false, 'Straße nicht im Index');
  assert.strictEqual(d.reason, 'street_not_found', 'Grund street_not_found (kein no_plz_assignment)');
  const txt = d.lines.join('\n');
  assert.ok(/Straße NICHT im Index gefunden/.test(txt), 'Fazit: nicht gefunden');
});

// v0.8.23: Hausnummern werden NORMALISIERT gespeichert (klein, kein
// Leerzeichen). Die Exakt-Suche matcht dann Schreibvarianten, ohne pro Zeile
// normalize() zu müssen (OSM-Adressen schreiben z. B. "12 A" oder " 12").
test('Hausnummern normalisiert speichern + Exakt-Suche (v0.8.23)', () => {
  const db = tmpDb();
  geocoder.buildIndex(db, [
    { name: 'Normweg', plz: '12345', ort: 'Beispiel', wayId: 1,
      points: [
        { lat: 50.000, lon: 8.000, number: ' 12 ', nodeId: 1 },   // Leerzeichen
        { lat: 50.001, lon: 8.001, number: '14A', nodeId: 2 },    // Großbuchstabe
      ] },
  ]);
  // Gespeichert: normalisiert ("12", "14a").
  const stored = db.prepare('SELECT number FROM geo_house_numbers ORDER BY number').all().map((r) => r.number);
  assert.deepStrictEqual(stored, ['12', '14a'], 'normalisiert gespeichert');
  // Exakt-Suche matcht die Varianten (normalisiert verglichen).
  const r1 = geocoder.search(db, { street: 'Normweg 12', plz: '12345', ort: 'Beispiel' });
  assert.strictEqual(r1.status, 'exact');
  const r2 = geocoder.search(db, { street: 'Normweg 14a', plz: '12345', ort: 'Beispiel' });
  assert.strictEqual(r2.status, 'exact');
  assert.strictEqual(r2.results[0].lat, 50.001, 'richtiger Punkt (14a)');
});

// --- v1.0.0-rc6 (Issue #7): Cluster-Mittelwert -----------------------------
// Viele Geocoding-Treffer liegen im selben Gebäude (mehrere OSM-Knoten für
// dieselbe Hausnummer). Wenn ALLE Kandidaten in einem 50m-Radius um ihren
// Mittelpunkt liegen, wird der Mittelwert als einziger Treffer geliefert
// (Status "exact") statt "multiple" -> kein manuelles Auswählen nötig.

test('Cluster: alle Treffer im selben Gebäude (≤50m) -> Mittelwert (v1.0.0-rc6)', () => {
  const db = tmpDb();
  // "Gebäudestraße" mit 3 OSM-Knoten für HN 1, alle ~10m auseinander
  // (typisch: dieselbe Hausnummer, mehrere Knoten am Gebäude).
  geocoder.buildIndex(db, [
    { name: 'Gebäudestraße', plz: '12345', ort: 'Beispiel', wayId: 1,
      points: [
        { lat: 50.000000, lon: 8.000000, number: '1', nodeId: 1 },
        { lat: 50.000080, lon: 8.000000, number: '1', nodeId: 2 },  // ~8.9m
        { lat: 50.000160, lon: 8.000000, number: '1', nodeId: 3 },  // ~17.8m
      ] },
  ]);
  const r = geocoder.search(db, { street: 'Gebäudestraße 1', plz: '12345', ort: 'Beispiel' });
  assert.strictEqual(r.status, 'exact', 'Cluster wird als exact geliefert');
  assert.strictEqual(r.clustered, true, 'als Cluster markiert');
  assert.strictEqual(r.results.length, 1, 'ein einziger Treffer (Mittelwert)');
  // Mittelwert: lat = (50.000000+50.000080+50.000160)/3 = 50.000080
  assert.ok(Math.abs(r.results[0].lat - 50.000080) < 1e-9, 'Mittelwert-Latitude');
  assert.ok(Math.abs(r.results[0].lon - 8.000000) < 1e-9, 'Mittelwert-Längengrad');
  assert.strictEqual(r.results[0].interpolated, true, 'als interpoliert markiert');
});

test('Cluster: Treffer >50m auseinander -> multiple (manuelle Auswahl) (v1.0.0-rc6)', () => {
  const db = tmpDb();
  // Gleiche Straße+PLZ in zwei ORTEN (km auseinander) -> kein Cluster.
  geocoder.buildIndex(db, OSM);
  const r = geocoder.search(db, { street: 'Hauptstraße 1', plz: '12345', ort: '' });
  assert.strictEqual(r.status, 'multiple', 'keine Clusterung über Orte hinweg');
  assert.strictEqual(r.clustered, undefined, 'nicht als Cluster markiert');
  assert.strictEqual(r.results.length, 2);
});

test('Cluster: 2 Punkte exakt 50m am Rand -> noch exact (v1.0.0-rc6)', () => {
  // 50m auf der Breite 50°N ≈ 0.000449° Latitude.
  const db = tmpDb();
  geocoder.buildIndex(db, [
    { name: 'Randweg', plz: '12345', ort: 'Beispiel', wayId: 1,
      points: [
        { lat: 50.000000, lon: 8.000000, number: '1', nodeId: 1 },
        { lat: 50.000449, lon: 8.000000, number: '1', nodeId: 2 },  // ~50m
      ] },
  ]);
  const r = geocoder.search(db, { street: 'Randweg 1', plz: '12345', ort: 'Beispiel' });
  // Mittelpunkt ist 25m von beiden Punkten entfernt -> beide ≤50m -> Cluster.
  assert.strictEqual(r.status, 'exact', 'am 50m-Rand noch Cluster');
  assert.strictEqual(r.clustered, true);
});

test('Cluster: haversineMeters liefert plausible Distanzen (v1.0.0-rc6)', () => {
  // ~111m pro 0.001° Latitude.
  const d = geocoder.haversineMeters(50.0, 8.0, 50.001, 8.0);
  assert.ok(d > 109 && d < 113, '0.001° Latitude ≈ 111m: ' + d);
  // Gleicher Punkt -> 0.
  assert.strictEqual(geocoder.haversineMeters(50.0, 8.0, 50.0, 8.0), 0);
});

test('Cluster: clusterMean liefert null bei >50m (v1.0.0-rc6)', () => {
  const close = [
    { lat: 50.0, lon: 8.0, number: '1', street: 'S', plz: 'P', ort: 'O' },
    { lat: 50.0001, lon: 8.0, number: '1', street: 'S', plz: 'P', ort: 'O' },  // ~11m
  ];
  assert.ok(geocoder.clusterMean(close), 'nahe Punkte -> Cluster');
  const far = [
    { lat: 50.0, lon: 8.0, number: '1', street: 'S', plz: 'P', ort: 'O' },
    { lat: 50.01, lon: 8.0, number: '1', street: 'S', plz: 'P', ort: 'O' },   // ~1.1km
  ];
  assert.strictEqual(geocoder.clusterMean(far), null, 'ferne Punkte -> kein Cluster');
  assert.strictEqual(geocoder.clusterMean([close[0]]), null, 'ein Punkt -> kein Cluster');
});

// --- v1.0.0-rc7 (Issue #7, Folge): Exakte Treffer bevorzugen -------------
// Interpolierte Treffer nur zur Auswahl stellen, wenn es NUR interpolierte
// gibt. Gibt es einen exakten Treffer, wird er automatisch gewählt.

test('Exakt + interpoliert -> exakter Treffer wird automatisch gewählt (v1.0.0-rc7)', () => {
  const db = tmpDb();
  // "Beispiel" hat HN 2 exakt; "Anders" nur HN 1 + 3 (HN 2 -> interpoliert).
  geocoder.buildIndex(db, [
    { name: 'Hauptstraße', plz: '12345', ort: 'Beispiel', wayId: 1,
      points: [
        { lat: 50.000, lon: 8.000, number: '1', nodeId: 1 },
        { lat: 50.001, lon: 8.001, number: '2', nodeId: 2 },
        { lat: 50.002, lon: 8.002, number: '3', nodeId: 3 },
      ] },
    { name: 'Hauptstraße', plz: '12345', ort: 'Anders', wayId: 2,
      points: [
        { lat: 51.000, lon: 9.000, number: '1', nodeId: 4 },
        { lat: 51.002, lon: 9.002, number: '3', nodeId: 5 },
      ] },
  ]);
  // Ohne Ort: beide Straßen matchen (Name+PLZ) -> 1 exakter + 1 interpolierter.
  const r = geocoder.search(db, { street: 'Hauptstraße 2', plz: '12345', ort: '' });
  assert.strictEqual(r.status, 'exact', 'exakter Treffer wird automatisch gewählt');
  assert.strictEqual(r.results.length, 1, 'nur der exakte Treffer');
  assert.strictEqual(r.results[0].interpolated, false, 'nicht interpoliert');
  assert.strictEqual(r.results[0].ort, 'Beispiel', 'exakter Treffer aus "Beispiel"');
  assert.strictEqual(r.results[0].lat, 50.001, 'exakte Koordinaten');
});

test('Nur interpolierte Treffer -> multiple (Auswahl) (v1.0.0-rc7)', () => {
  const db = tmpDb();
  // Beide Orte haben nur HN 1 + 3 -> HN 2 wird in beiden interpoliert.
  geocoder.buildIndex(db, [
    { name: 'Hauptstraße', plz: '12345', ort: 'Beispiel', wayId: 1,
      points: [
        { lat: 50.000, lon: 8.000, number: '1', nodeId: 1 },
        { lat: 50.002, lon: 8.002, number: '3', nodeId: 2 },
      ] },
    { name: 'Hauptstraße', plz: '12345', ort: 'Anders', wayId: 2,
      points: [
        { lat: 51.000, lon: 9.000, number: '1', nodeId: 3 },
        { lat: 51.002, lon: 9.002, number: '3', nodeId: 4 },
      ] },
  ]);
  const r = geocoder.search(db, { street: 'Hauptstraße 2', plz: '12345', ort: '' });
  assert.strictEqual(r.status, 'multiple', 'nur interpolierte -> manuelle Auswahl');
  assert.strictEqual(r.results.length, 2, 'beide interpolierten Treffer zur Auswahl');
  assert.ok(r.results.every((x) => x.interpolated), 'alle Treffer interpoliert');
});

test('Mehrere exakte Treffer -> multiple (nur exakte zur Auswahl) (v1.0.0-rc7)', () => {
  const db = tmpDb();
  geocoder.buildIndex(db, [
    { name: 'Hauptstraße', plz: '12345', ort: 'Beispiel', wayId: 1,
      points: [ { lat: 50.000, lon: 8.000, number: '2', nodeId: 1 } ] },
    { name: 'Hauptstraße', plz: '12345', ort: 'Anders', wayId: 2,
      points: [ { lat: 51.000, lon: 9.000, number: '2', nodeId: 2 } ] },
  ]);
  const r = geocoder.search(db, { street: 'Hauptstraße 2', plz: '12345', ort: '' });
  assert.strictEqual(r.status, 'multiple', 'zwei exakte Treffer -> Auswahl');
  assert.strictEqual(r.results.length, 2);
  assert.ok(r.results.every((x) => !x.interpolated), 'nur exakte Treffer zur Auswahl');
});

// --- v1.0.0-rc8 (Issue #7, Folge 2): Cluster NACH Entfernen interpolierter
// Treffer. Ein ferner interpolierter Treffer darf den Cluster der exakten
// Treffer nicht brechen (Nutzer-Report: "Punkte alle eng beieinander,
// trotzdem Dialog").

test('Cluster: ferner interpolierter Treffer bricht Cluster der exakten nicht (v1.0.0-rc8)', () => {
  const db = tmpDb();
  // A + B: HN 1 exakt, ~11m auseinander (gleiches Gebäude).
  // C: nur HN 3 + 5 -> HN 1 wird interpoliert (weit entfernt, ~1.2 km).
  geocoder.buildIndex(db, [
    { name: 'Hauptstraße', plz: '12345', ort: 'Beispiel', wayId: 1,
      points: [
        { lat: 50.0000, lon: 8.0000, number: '1', nodeId: 1 },
        { lat: 50.0020, lon: 8.0020, number: '3', nodeId: 2 },
      ] },
    { name: 'Hauptstraße', plz: '12345', ort: 'Anders', wayId: 2,
      points: [
        { lat: 50.0001, lon: 8.0000, number: '1', nodeId: 3 },
        { lat: 50.0100, lon: 8.0100, number: '3', nodeId: 4 },
      ] },
    { name: 'Hauptstraße', plz: '12345', ort: 'Weit', wayId: 3,
      points: [
        { lat: 50.0200, lon: 8.0200, number: '3', nodeId: 5 },
        { lat: 50.0300, lon: 8.0300, number: '5', nodeId: 6 },
      ] },
  ]);
  const r = geocoder.search(db, { street: 'Hauptstraße 1', plz: '12345', ort: '' });
  assert.strictEqual(r.status, 'exact', 'Cluster der exakten Treffer (kein Dialog)');
  assert.strictEqual(r.clustered, true, 'als Cluster markiert');
  assert.strictEqual(r.results.length, 1, 'ein einziger Treffer (Mittelwert)');
  // Mittelwert der beiden EXAKTEN Punkte (nicht der interpolierten):
  assert.ok(Math.abs(r.results[0].lat - 50.00005) < 1e-9, 'Mittelwert der exakten Punkte');
  assert.ok(Math.abs(r.results[0].lon - 8.0000) < 1e-9, 'Mittelwert-Längengrad');
});

// --- v1.0.0-rc12: createStreetWriter (streamendes Schreiben) ---------------
// Segmente derselben Straße über MEHRERE Batches hinweg müssen in EINER
// Zeile landen (BBox erweitert, Centroid gewichtet, Hausnummern komplett).
test('createStreetWriter führt Segmente über Batches zusammen', () => {
  const db = tmpDb();
  const w = geocoder.createStreetWriter(db);
  // Batch 1: Hauptstraße (Beispiel) mit HN 1, 3 (Punkte lat 50.000/50.001).
  w.write([{ name: 'Hauptstraße', plz: '12345', ort: 'Beispiel', wayId: 100,
    points: [
      { lat: 50.000, lon: 8.000, number: '1', nodeId: 1 },
      { lat: 50.001, lon: 8.001, number: '3', nodeId: 2 },
    ] }]);
  // Batch 2: weiteres Segment derselben Straße (HN 5, lat 50.002) + andere Straße.
  w.write([
    { name: 'Hauptstraße', plz: '12345', ort: 'Beispiel', wayId: 101,
      points: [{ lat: 50.002, lon: 8.002, number: '5', nodeId: 3 }] },
    { name: 'Musterweg', plz: '54321', ort: 'Test', wayId: 300,
      points: [{ lat: 52.000, lon: 10.000, number: '1', nodeId: 5 }] },
  ]);
  const streets = db.prepare('SELECT * FROM geo_streets ORDER BY name').all();
  assert.strictEqual(streets.length, 2, 'zwei Straßen-Zeilen (nicht drei)');
  const hs = streets.find((s) => s.display_name === 'Hauptstraße');
  assert.strictEqual(hs.min_lat, 50.000, 'BBox min_lat über Segmente');
  assert.strictEqual(hs.max_lat, 50.002, 'BBox max_lat über Segmente');
  assert.ok(Math.abs(hs.centroid_lat - 50.001) < 1e-9, 'Centroid gewichtet über 3 Punkte');
  const hns = db.prepare('SELECT number FROM geo_house_numbers WHERE street_id = ? ORDER BY number')
    .all(hs.id).map((r) => r.number);
  assert.deepStrictEqual(hns, ['1', '3', '5'], 'alle Hausnummern der Segmente');
  // Suche findet die Straße mit allen Nummern.
  const res = geocoder.search(db, { street: 'Hauptstraße 5', plz: '12345', ort: 'Beispiel' });
  assert.strictEqual(res.status, 'exact', 'HN 5 aus dem zweiten Batch auffindbar');
});

// --- v1.0.0-rc13: Interpolation mit doppelten Zahlenwerten ---------------
// "12" und "12a" haben beide parseFloat -> 12. Ohne Guard ergab
// t = (target - lo.n) / (hi.n - lo.n) = NaN -> NaN-Koordinaten in der DB
// -> Leaflet-Absturz ("Invalid LatLng object: (lat, NaN)").
test('interpolate: gleiche Zahlenwerte (12 und 12a) -> null statt NaN', () => {
  const hn = [
    { number: '12', lat: 50.0, lon: 11.0 },
    { number: '12a', lat: 50.001, lon: 11.001 },
    { number: '14', lat: 50.002, lon: 11.002 },
  ];
  const ip = geocoder.interpolate(hn, '13');
  assert.ok(ip && Number.isFinite(ip.lat) && Number.isFinite(ip.lon),
    'Interpolation zwischen 12a und 14 liefert endliche Koordinaten');
  // Nur doppelte Werte vorhanden -> null (kein NaN).
  const only = geocoder.interpolate(hn.slice(0, 2), '12');
  assert.strictEqual(only, null, 'nur doppelte Zahlenwerte -> null');
});

test('search: liefert keine Treffer mit nicht-endlichen Koordinaten', () => {
  const db = tmpDb();
  geocoder.buildIndex(db, [
    { name: 'Teststraße', plz: '12345', ort: 'Beispiel', wayId: 1,
      points: [
        { lat: 50.0, lon: 11.0, number: '1', nodeId: 1 },
        { lat: 50.001, lon: 11.001, number: '3', nodeId: 2 },
      ] },
  ]);
  // Hausnummern-Zeile mit NULL-Koordinaten manuell einfügen (simuliert
  // defekte Index-Zeile): darf kein Treffer mit NaN/NULL werden.
  const st = db.prepare('SELECT id FROM geo_streets').get();
  db.prepare('INSERT INTO geo_house_numbers (street_id, number, lat, lon, osm_node_id, interpolated) VALUES (?, ?, NULL, NULL, NULL, 0)')
    .run(st.id, '99');
  const res = geocoder.search(db, { street: 'Teststraße 99', plz: '12345', ort: 'Beispiel' });
  for (const r of res.results) {
    assert.ok(Number.isFinite(r.lat) && Number.isFinite(r.lon), 'kein NaN/NULL-Treffer');
  }
});
