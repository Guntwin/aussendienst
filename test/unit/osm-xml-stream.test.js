'use strict';
// v0.8.5: Regressionstests für den STREAMING-OSM-XML-Parser.
//
// Hintergrund: Der Geocoding-Index-Bau liest die extrahierte addresses.osm.
// Bei mehreren Bundesländern ist diese Datei größer als V8s Max-String-Länge
// (0x1fffffe8 ≈ 512 MiB) – readFileSync + parseOsmXml(text) crash-te mit
// "Cannot create a string longer than …". Der Streaming-Parser liest die Datei
// chunkweise und puffert nur das aktuelle Element.
//
// Diese Tests sichern: (1) Chunk-Grenzen (Elemente, die über Chunk-Grenzen
// brechen), (2) der keep-Filter (Geometrie-Nodes werden verworfen), (3)
// XML-Entity-Unescaping, (4) eine große Datei, die der alte Weg nicht
// verarbeiten könnte.
const test = require('node:test');
const assert = require('node:assert');
const os = require('os');
const fs = require('fs');
const path = require('path');

const {
  parseOsmXml, parseOsmXmlStream, createOsmXmlParser,
} = require('../../src/core/osm/parseOsmXml');

// OSM-XML mit Node (mit + ohne Tags), Way (nd inline), Relation (Member-Ways).
// Bewusst mit Sonderzeichen (XML-Entities) in Tag-Werten.
const XML = `<?xml version='1.0' encoding='UTF-8'?>
<osm version="0.6" generator="test">
  <node id="1" lat="50.5" lon="11"/>
  <node id="2" lat="50.501" lon="11.01"/>
  <node id="3" lat="51.13" lon="11.72">
    <tag k="addr:street" v="Bahnhofstraße"/>
    <tag k="addr:housenumber" v="3"/>
    <tag k="name" v="A &amp; B &lt;C&gt; &quot;D&quot;"/>
  </node>
  <way id="10">
    <nd ref="1" lat="50.5" lon="11"/>
    <nd ref="2" lat="50.501" lon="11.01"/>
    <tag k="highway" v="residential"/>
    <tag k="name" v="Teststraße"/>
  </way>
  <relation id="100">
    <member type="way" ref="10" role="outer"/>
    <tag k="boundary" v="postal_code"/>
    <tag k="postcode" v="99955"/>
  </relation>
</osm>`;

function writeTmp(content) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'osmxml-'));
  const f = path.join(dir, 'in.osm');
  fs.writeFileSync(f, content);
  return f;
}

test('Streaming-Parser: 1-Byte-Chunks == Text-Parser', () => {
  const ref = JSON.stringify(parseOsmXml(XML));
  const p = createOsmXmlParser();
  for (let i = 0; i < XML.length; i++) p.feed(XML.slice(i, i + 1));
  assert.strictEqual(JSON.stringify(p.finish()), ref, '1-Byte-Chunks identisch');
});

test('Streaming-Parser: 7-Byte-Chunks == Text-Parser', () => {
  const ref = JSON.stringify(parseOsmXml(XML));
  const p = createOsmXmlParser();
  for (let i = 0; i < XML.length; i += 7) p.feed(XML.slice(i, i + 7));
  assert.strictEqual(JSON.stringify(p.finish()), ref, '7-Byte-Chunks identisch');
});

test('Streaming-Parser: zufällige Chunk-Größen == Text-Parser (20 Durchgänge)', () => {
  const ref = JSON.stringify(parseOsmXml(XML));
  for (let t = 0; t < 20; t++) {
    const p = createOsmXmlParser();
    let i = 0;
    while (i < XML.length) {
      const sz = 1 + Math.floor(Math.random() * 40);
      p.feed(XML.slice(i, i + sz));
      i += sz;
    }
    assert.strictEqual(JSON.stringify(p.finish()), ref, 'Durchgang ' + t);
  }
});

test('Streaming-Parser: Datei lesen (parseOsmXmlStream) == Text-Parser', async () => {
  const f = writeTmp(XML);
  try {
    const stream = await parseOsmXmlStream(f);
    assert.strictEqual(JSON.stringify(stream), JSON.stringify(parseOsmXml(XML)));
  } finally { fs.rmSync(path.dirname(f), { recursive: true, force: true }); }
});

test('Streaming-Parser: Way-Geometrie + Relation-Member + Entities', () => {
  const objs = parseOsmXml(XML);
  const way = objs.find((o) => o.type === 'way');
  assert.strictEqual(way.nodes.length, 2, 'Way hat 2 Punkte (nd inline)');
  assert.strictEqual(way.nodes[0].lat, 50.5);
  const rel = objs.find((o) => o.type === 'relation');
  assert.strictEqual(rel.members.length, 1);
  assert.strictEqual(rel.members[0].ref, '10');
  // XML-Entities werden unescaped.
  const addrNode = objs.find((o) => o.type === 'node' && o.tags['addr:street']);
  assert.strictEqual(addrNode.tags.name, 'A & B <C> "D"');
});

test('keep-Filter: Geometrie-Nodes werden verworfen, Adress-Nodes + Ways + Relations behalten', () => {
  const keep = (o) => {
    const t = o.tags || {};
    if (o.type === 'way' || o.type === 'relation') return true;
    return Boolean(t['addr:street']);
  };
  const all = parseOsmXml(XML);
  const kept = parseOsmXml(XML, keep);
  // 3 Nodes im XML (1,2 = Geometrie, 3 = Adresse) -> nur Node 3 bleibt.
  assert.strictEqual(all.filter((o) => o.type === 'node').length, 3);
  assert.strictEqual(kept.filter((o) => o.type === 'node').length, 1);
  assert.strictEqual(kept.filter((o) => o.type === 'node')[0].id, '3');
  // Ways + Relations bleiben.
  assert.strictEqual(kept.filter((o) => o.type === 'way').length, 1);
  assert.strictEqual(kept.filter((o) => o.type === 'relation').length, 1);
});

test('keep-Filter: Streaming-Parser respektiert keep()', async () => {
  const f = writeTmp(XML);
  try {
    const keep = (o) => {
      const t = o.tags || {};
      if (o.type === 'way' || o.type === 'relation') return true;
      return Boolean(t['addr:street']);
    };
    const kept = await parseOsmXmlStream(f, { keep });
    assert.strictEqual(kept.filter((o) => o.type === 'node').length, 1);
  } finally { fs.rmSync(path.dirname(f), { recursive: true, force: true }); }
});

// Große Datei: der alte Weg (readFileSync -> ein String) würde bei >512 MiB
// crash-en. Hier erzeugen wir eine Datei, die der Streaming-Parser problemlos
// in kleinen Chunks verarbeitet (und der Text-Parser nur, weil sie unter dem
// Limit liegt – der Punkt ist: der Streaming-Parser ist nicht an die Größe
// gebunden). Wir prüfen, dass viele Elemente über viele Chunk-Grenzen korrekt
// geparst werden.
test('Streaming-Parser: große Datei (viele Elemente, winzige Chunks)', async () => {
  const N = 20000;
  let xml = "<?xml version='1.0' encoding='UTF-8'?>\n<osm version=\"0.6\">\n";
  for (let i = 1; i <= N; i++) {
    xml += `  <node id="${i}" lat="50.${i % 1000}" lon="11.${i % 1000}"/>\n`;
  }
  for (let i = 1; i <= N; i += 2) {
    xml += `  <way id="${i}">\n    <nd ref="${i}" lat="50.${i % 1000}" lon="11.${i % 1000}"/>\n    <nd ref="${i + 1}" lat="50.${(i + 1) % 1000}" lon="11.${(i + 1) % 1000}"/>\n    <tag k="highway" v="residential"/>\n  </way>\n`;
  }
  xml += '</osm>';

  const f = writeTmp(xml);
  try {
    const ref = parseOsmXml(xml);
    const stream = await parseOsmXmlStream(f, { highWaterMark: 64 }); // 64-Byte-Chunks
    assert.strictEqual(stream.length, ref.length, 'Elementanzahl stimmt');
    assert.strictEqual(JSON.stringify(stream), JSON.stringify(ref), 'Inhalt identisch');
  } finally { fs.rmSync(path.dirname(f), { recursive: true, force: true }); }
});
