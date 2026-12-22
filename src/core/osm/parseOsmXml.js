'use strict';
const fs = require('fs');
// Kleiner OSM-XML-Parser (genug für Nodes + Ways + Relations mit Tags).
// Liefert osmium-JSON-ähnliche Objekte:
//   { type:'node',     id, lat, lon, tags }
//   { type:'way',      id, tags, nodes:[{lat, lon}] }
//   { type:'relation', id, tags, members:[{type, ref, role}] }
//
// Zwei Einträge:
//   parseOsmXml(text)        – parst einen kompletten XML-String (Tests, kleine Dateien).
//   parseOsmXmlStream(file)  – liest die Datei CHUNKWEISE und puffert nur das aktuelle
//                              Element. Damit wird die Datei NIE als ein großer String
//                              im V8-Hauptspeicher materialisiert (v0.8.5-Fix: der
//                              Geocoding-Index-Bau crash-te bei mehreren Bundesländern
//                              mit "Cannot create a string longer than 0x1fffffe8").

// osmium escaped alle 5 Standard-XML-Entities in Attributwerten.
function unescapeXml(s) {
  if (s.indexOf('&') === -1) return s;
  return s
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

function parseAttrs(s) {
  const out = {};
  const re = /(\w+)="([^"]*)"/g;
  let m;
  while ((m = re.exec(s)) !== null) out[m[1]] = unescapeXml(m[2]);
  return out;
}

function parseTags(inner) {
  const out = {};
  const re = /<tag\s+k="([^"]*)"\s+v="([^"]*)"\s*\/>/g;
  let m;
  while ((m = re.exec(inner)) !== null) out[m[1]] = unescapeXml(m[2]);
  return out;
}

// Ein komplettes Element (von <node>/<way>/<relation> bis zum passenden
// Schließtag bzw. bis zum selbstschließenden />) -> Objekt.
function elementToObj(tag, element) {
  // Öffnendes Tag: bis zum ersten '>' (osmium escaped '>' in Attributwerten,
  // daher ist das erste '>' garantiert das Ende des öffnenden Tags).
  const gt = element.indexOf('>');
  const openingTag = element.slice(0, gt + 1);
  const attrs = parseAttrs(openingTag);
  const inner = openingTag.endsWith('/>') ? '' : element.slice(gt + 1, -1);

  if (tag === 'node') {
    return {
      type: 'node',
      id: attrs.id,
      lat: attrs.lat != null ? parseFloat(attrs.lat) : null,
      lon: attrs.lon != null ? parseFloat(attrs.lon) : null,
      tags: parseTags(inner),
    };
  }
  if (tag === 'way') {
    const nodes = [];
    const ndRe = /<nd\s+([^>]*)\/?>/g;
    let nm;
    while ((nm = ndRe.exec(inner)) !== null) {
      const na = parseAttrs(nm[1]);
      // add-locations-to-ways schreibt die Koordinaten direkt an das nd-Element.
      // (Ohne add-locations wären es nur ref-Attribute – die brauchen wir hier
      // nicht, weil die Pipeline sie inline auflöst.)
      if (na.lat != null && na.lon != null) {
        nodes.push({ lat: parseFloat(na.lat), lon: parseFloat(na.lon) });
      }
    }
    return { type: 'way', id: attrs.id, tags: parseTags(inner), nodes };
  }
  if (tag === 'relation') {
    const members = [];
    const memRe = /<member\s+([^>]*)\/?>/g;
    let mm;
    while ((mm = memRe.exec(inner)) !== null) {
      const ma = parseAttrs(mm[1]);
      members.push({ type: ma.type, ref: ma.ref, role: ma.role || '' });
    }
    return { type: 'relation', id: attrs.id, tags: parseTags(inner), members };
  }
  return null;
}

// Findet den nächsten Element-Start (<node / <way / <relation) ab `from`.
// -> { index, tag } oder null.
function findNextStart(buf, from = 0) {
  let best = -1, bestTag = null;
  for (const tag of ['node', 'way', 'relation']) {
    const i = buf.indexOf('<' + tag, from);
    if (i !== -1 && (best === -1 || i < best)) { best = i; bestTag = tag; }
  }
  return best === -1 ? null : { index: best, tag: bestTag };
}

// Kompletter XML-String -> Objekt-Array. (Bestand, für Tests + kleine Dateien.)
// keep(obj): optionaler Filter (wie bei parseOsmXmlStream).
function parseOsmXml(text, keep) {
  const nodes = new Map();
  // Nodes kommen in zwei Formen: selbstschließend <node …/> (osmium-Ausgabe)
  // und mit Schließtag <node …>…</node>. Beide müssen geparst werden –
  // sonst verlieren Ways ihre Geometrie (nd-Referenzen finden kein Node).
  const nodeRe = /<node\s+([^>]*?)(?:\/>|>([\s\S]*?)<\/node>)/g;
  let m;
  while ((m = nodeRe.exec(text)) !== null) {
    const attrs = parseAttrs(m[1]);
    if (!attrs.id) continue;
    nodes.set(attrs.id, {
      id: attrs.id,
      lat: parseFloat(attrs.lat),
      lon: parseFloat(attrs.lon),
      tags: parseTags(m[2] || ''),
    });
  }

  const result = [];
  for (const n of nodes.values()) {
    const obj = { type: 'node', id: n.id, lat: n.lat, lon: n.lon, tags: n.tags };
    if (!keep || keep(obj)) result.push(obj);
  }

  const wayRe = /<way\s+([^>]*)>([\s\S]*?)<\/way>/g;
  while ((m = wayRe.exec(text)) !== null) {
    const attrs = parseAttrs(m[1]);
    const inner = m[2];
    const nodeObjs = [];
    const ndRe = /<nd\s+([^>]*)\/?>/g;
    let nm;
    while ((nm = ndRe.exec(inner)) !== null) {
      const na = parseAttrs(nm[1]);
      if (na.lat != null && na.lon != null) {
        // Koordinaten direkt am nd-Element (statt nur ref).
        nodeObjs.push({ lat: parseFloat(na.lat), lon: parseFloat(na.lon) });
      } else if (na.ref) {
        const n = nodes.get(na.ref);
        if (n) nodeObjs.push({ lat: n.lat, lon: n.lon });
      }
    }
    const wayObj = { type: 'way', id: attrs.id, tags: parseTags(inner), nodes: nodeObjs };
    if (!keep || keep(wayObj)) result.push(wayObj);
  }

  // v0.8.3: Relations (z. B. PLZ-Grenzen boundary=postal_code). osmium gibt
  // sie als <relation>…<member …/>…<tag …/>…</relation> aus. Die Member-
  // Ways + Nodes werden von osmium mitgeliefert (referenzierte Objekte).
  const relRe = /<relation\s+([^>]*)>([\s\S]*?)<\/relation>/g;
  while ((m = relRe.exec(text)) !== null) {
    const attrs = parseAttrs(m[1]);
    const inner = m[2];
    const members = [];
    const memRe = /<member\s+([^>]*)\/?>/g;
    let mm;
    while ((mm = memRe.exec(inner)) !== null) {
      const ma = parseAttrs(mm[1]);
      members.push({ type: ma.type, ref: ma.ref, role: ma.role || '' });
    }
    const relObj = { type: 'relation', id: attrs.id, tags: parseTags(inner), members };
    if (!keep || keep(relObj)) result.push(relObj);
  }

  return result;
}

// CHUNK-Prozessor: feed(chunk) speist Textstücke ein (beliebige Größe, auch
// mitten im Element), finish() liefert das Objekt-Array. Puffert nur den
// unvollständigen Rest des aktuellen Elements – nie die ganze Datei.
// keep(obj): optionaler Filter – nur Objekte, für die keep() true liefert,
// werden gesammelt (sonst alle). Wichtig für große Dateien: die Geometrie-
// Nodes (referenziert von Ways, aber selbst keine Adressobjekte) können so
// verworfen werden, statt im Speicher zu bleiben.
// onObj(obj): optionaler Callback – wenn gesetzt, wird jedes gefilterte
// Objekt SOFORT geliefert (statt ins result-Array zu wandern). Damit kann
// der Aufrufer Objekte verarbeiten und verwerfen, ohne das komplette
// Straßennetz im Speicher zu halten (OOM-Schutz, v1.0.0-rc9).
// prefilter(tag, openingTag, rawText): optionaler BILLIGER Vor-Filter
// (v1.0.0-rc11). Liefert er false, wird elementToObj() für dieses Element
// GAR NICHT aufgerufen (kein <nd>-Scan, kein Tag-Parsing). Muss eine
// ÜBERMENGE von keep() sein (nur ablehnen, was keep() sicher ablehnen
// würde). Damit kosten Pass 1/2 (nur PLZ-Grenzen) nicht mehr drei
// Voll-Parses der mehrfachen GB großen XML (Phase 1 dauerte 1,5 h).
// (Gefactored, damit Chunk-Grenzen in Tests mit 1-Byte-Stücken geprüft werden.)
function createOsmXmlParser(keep, onObj, prefilter) {
  const result = [];
  let buf = '';
  // v1.0.0-rc12: Offset-Index statt buf.slice() pro Element. Bisher wurde
  // der Rest-Puffer bei JEDEM Element kopiert (O(n²) über 1-MB-Chunks) –
  // Phase 1 dauerte 32+ Min. bei nur ~25 MB Heap (reine CPU). Jetzt wird
  // nur noch `pos` vorgerückt; der Puffer wird erst bei >64 KB verarbeitetem
  // Rest einmal kompaktiert.
  let pos = 0; // Start des noch nicht verarbeiteten Restes in buf

  function feed(chunk) {
    buf += chunk;
    // Solange ein komplettes Element im Puffer liegt, verarbeiten.
    for (;;) {
      const start = findNextStart(buf, pos);
      if (!start) {
        // Kein Element-Start: alles bis zum letzten '<' verwerfen (das könnte
        // der Anfang eines noch unvollständigen Tags sein), Rest behalten.
        // Nur '<' ab `pos` zählen – ein '<' vor pos gehört zu einem bereits
        // verarbeiteten Element (sonst würde es erneut geparst).
        const lt = buf.lastIndexOf('<');
        pos = (lt >= pos) ? lt : buf.length;
        break;
      }
      const gt = buf.indexOf('>', start.index);
      if (gt === -1) break; // öffnendes Tag noch unvollständig
      const openingTag = buf.slice(start.index, gt + 1);
      let end; // letzter Index des Elements (inklusiv)
      if (openingTag.endsWith('/>')) {
        end = gt;
      } else {
        const closeTag = '</' + start.tag + '>';
        const closeIdx = buf.indexOf(closeTag, gt);
        if (closeIdx === -1) break; // Element noch unvollständig
        end = closeIdx + closeTag.length - 1;
      }
      if (prefilter && !prefilter(start.tag, openingTag, buf.slice(start.index, end + 1))) {
        pos = end + 1;
        continue;
      }
      const obj = elementToObj(start.tag, buf.slice(start.index, end + 1));
      if (obj && (!keep || keep(obj))) {
        if (onObj) onObj(obj); else result.push(obj);
      }
      pos = end + 1;
    }
    // Puffer kompaktieren, sobald genug verarbeitet wurde.
    if (pos === buf.length) { buf = ''; pos = 0; }
    else if (pos > 65536) { buf = buf.slice(pos); pos = 0; }
  }

  function finish() {
    return result;
  }

  return { feed, finish };
}

// Datei CHUNKWEISE lesen -> Objekt-Array. Puffert nur das aktuelle Element
// (max. die Größe eines einzelnen Elements), nie die ganze Datei.
// -> Promise<Array> (gleiche Struktur wie parseOsmXml).
// keep(obj): optionaler Filter (siehe createOsmXmlParser).
// onObj(obj): optionaler Callback – Objekte werden einzeln geliefert
// (kein Array im Speicher, v1.0.0-rc9). Ein Throw im Callback wird zum
// Reject (keine uncaught Exception).
// prefilter(tag, openingTag, rawText): billiger Vor-Filter (v1.0.0-rc11).
function parseOsmXmlStream(filePath, { highWaterMark = 1 << 20, keep, onObj, prefilter } = {}) {
  return new Promise((resolve, reject) => {
    const stream = fs.createReadStream(filePath, { encoding: 'utf8', highWaterMark });
    const parser = createOsmXmlParser(keep, onObj, prefilter);
    let closed = false;
    const done = (fn) => { if (!closed) { closed = true; fn(); } };
    stream.on('data', (c) => {
      try { parser.feed(c); }
      catch (e) { done(() => reject(e)); stream.destroy(); }
    });
    stream.on('end', () => done(() => resolve(parser.finish())));
    stream.on('close', () => done(() => resolve(parser.finish())));
    stream.on('error', (e) => done(() => reject(e)));
  });
}

module.exports = { parseOsmXml, parseOsmXmlStream, createOsmXmlParser };
