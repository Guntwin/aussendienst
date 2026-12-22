'use strict';
// Offline-Geocoder: baut einen Index aus OSM-Adressdaten und liefert
// Suchergebnisse mit Status (exakt / mehrere / interpoliert / nicht gefunden).
// Reines Node.js, kein Electron → headless testbar.

// --- Normalisierung -------------------------------------------------------
// Deutsche Straßentyp-Abkürzungen (OSM und Adresslisten schreiben beide
// Varianten): "Str."/"Str" -> "Straße", "Gstr." -> "Gasse", "Wg." -> "Weg"
// usw. Ohne das matcht "Albert-Lindner-Str." nicht "Albert-Lindner-Straße".
// Wird NACH der Umlaut-Expansion angewendet (daher "strasse" etc.).
// Reihenfolge wichtig: längere Muster zuerst ("gstr" vor "str").
const STREET_ABBREVIATIONS = [
  [/gstr\.?\s*$/, 'gasse'],   // Gasse
  [/str\.?\s*$/, 'strasse'],  // Straße
  [/wg\.?\s*$/, 'weg'],       // Weg
  [/pl\.?\s*$/, 'platz'],     // Platz
  [/hf\.?\s*$/, 'hof'],       // Hof
];

function normalize(s) {
  if (s == null) return '';
  let out = String(s)
    .toLowerCase()
    .replace(/ä/g, 'ae').replace(/ö/g, 'oe')
    .replace(/ü/g, 'ue').replace(/ß/g, 'ss')
    .replace(/\s+/g, ' ')
    .trim();
  // Abkürzungen am Wortende expandieren ("str." -> "strasse").
  for (const [re, rep] of STREET_ABBREVIATIONS) {
    if (re.test(out)) { out = out.replace(re, rep); break; }
  }
  return out;
}

// "Hauptstraße 1" -> { name: "Hauptstraße", number: "1" }
// "Musterweg 12a" -> { name: "Musterweg", number: "12a" }
// "Bahnhof"       -> { name: "Bahnhof", number: null }
function splitStreet(street) {
  const m = String(street || '').trim().match(/^(.*?)(?:\s+([0-9]+[a-zA-Z]?))$/);
  if (m) return { name: m[1].trim(), number: m[2] };
  return { name: String(street || '').trim(), number: null };
}

// --- Index-Aufbau ---------------------------------------------------------
// osmAddresses: Array von
//   { name, plz, ort, wayId, points: [{ lat, lon, number?, nodeId? }] }
// Punkte mit `number` sind exakte Hausnummern (addr:street+addr:housenumber).
// Punkte ohne `number` sind Straßenpunkte (für Interpolation).
function buildIndex(db, osmAddresses) {
  const insStreet = db.prepare(
    'INSERT INTO geo_streets (name, display_name, plz, display_plz, ort, display_ort, ort2, display_ort2, min_lat, max_lat, min_lon, max_lon, centroid_lat, centroid_lon, way_ids) ' +
    'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
  );
  const insHn = db.prepare(
    'INSERT INTO geo_house_numbers (street_id, number, lat, lon, osm_node_id, interpolated) ' +
    'VALUES (?, ?, ?, ?, ?, 0)'
  );
  const tx = db.transaction((items) => {
    for (const a of items) {
      const pts = a.points || [];
      if (pts.length === 0) continue;
      let minLat = Infinity, maxLat = -Infinity, minLon = Infinity, maxLon = -Infinity;
      let sumLat = 0, sumLon = 0;
      for (const p of pts) {
        if (p.lat < minLat) minLat = p.lat;
        if (p.lat > maxLat) maxLat = p.lat;
        if (p.lon < minLon) minLon = p.lon;
        if (p.lon > maxLon) maxLon = p.lon;
        sumLat += p.lat;
        sumLon += p.lon;
      }
      // v0.8.3: Straßen-Centroid (Mittelpunkt aller Punkte der Straße).
      // Fallback für Straßen OHNE Hausnummern-Daten (siehe search).
      const centroidLat = sumLat / pts.length;
      const centroidLon = sumLon / pts.length;
      const info = insStreet.run(
        normalize(a.name), a.name,
        a.plz ? normalize(a.plz) : null, a.plz || null,
        a.ort ? normalize(a.ort) : null, a.ort || null,
        a.ort2 ? normalize(a.ort2) : null, a.ort2 || null,
        minLat, maxLat, minLon, maxLon, centroidLat, centroidLon,
        JSON.stringify(a.wayId ? [a.wayId] : [])
      );
      const streetId = info.lastInsertRowid;
      for (const p of pts) {
        if (p.number != null && p.number !== '') {
          // v0.8.23: Hausnummer NORMALISIERT speichern (klein, kein
          // Leerzeichen). Die Exakt-Suche in search() vergleicht dann ohne
          // normalize() pro Zeile (bisher: normalize() auf jede Hausnummer
          // jeder Straße pro Suchanfrage).
          insHn.run(streetId, normalize(String(p.number)), p.lat, p.lon, p.nodeId || null);
        }
      }
    }
  });
  tx(osmAddresses);
}

// v1.0.0-rc12: Streamender Index-Schreiber (statt buildIndex über ein
// komplettes Array). Straßen werden in Batches geschrieben, sobald der
// Parser sie liefert – der Akkumulator muss nie das ganze Straßennetz
// halten (Pass 3 wuchs in rc10 auf ~4 GB Heap). Semantik wie buildIndex:
// eine Zeile pro (Name, PLZ, Ort); Segmente derselben Straße werden
// zusammengeführt (BBox erweitert, Centroid gewichtet, Hausnummern
// angehängt). -> { write(streets) } (jede write() = eine Transaktion).
function createStreetWriter(db) {
  const insStreet = db.prepare(
    'INSERT INTO geo_streets (name, display_name, plz, display_plz, ort, display_ort, ort2, display_ort2, min_lat, max_lat, min_lon, max_lon, centroid_lat, centroid_lon, way_ids) ' +
    'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
  );
  const insHn = db.prepare(
    'INSERT INTO geo_house_numbers (street_id, number, lat, lon, osm_node_id, interpolated) ' +
    'VALUES (?, ?, ?, ?, ?, 0)'
  );
  const updStreet = db.prepare(
    'UPDATE geo_streets SET min_lat = ?, max_lat = ?, min_lon = ?, max_lon = ?, ' +
    'centroid_lat = ?, centroid_lon = ? WHERE id = ?'
  );
  // key -> { id, count, minLat, maxLat, minLon, maxLon, sumLat, sumLon }
  const seen = new Map();
  const keyOf = (a) => `${normalize(a.name)}|${a.plz ? normalize(a.plz) : ''}|${a.ort ? normalize(a.ort) : ''}`;

  function statsOf(pts) {
    let minLat = Infinity, maxLat = -Infinity, minLon = Infinity, maxLon = -Infinity;
    let sumLat = 0, sumLon = 0;
    for (const p of pts) {
      if (p.lat < minLat) minLat = p.lat;
      if (p.lat > maxLat) maxLat = p.lat;
      if (p.lon < minLon) minLon = p.lon;
      if (p.lon > maxLon) maxLon = p.lon;
      sumLat += p.lat;
      sumLon += p.lon;
    }
    return { minLat, maxLat, minLon, maxLon, sumLat, sumLon, count: pts.length };
  }

  function insertHouseNumbers(id, pts) {
    for (const p of pts) {
      if (p.number != null && p.number !== '') {
        insHn.run(id, normalize(String(p.number)), p.lat, p.lon, p.nodeId || null);
      }
    }
  }

  const tx = db.transaction((items) => {
    for (const a of items) {
      const pts = a.points || [];
      if (pts.length === 0) continue;
      const s = statsOf(pts);
      const key = keyOf(a);
      const prev = seen.get(key);
      if (prev) {
        // Segment einer bereits geschriebenen Straße: BBox erweitern,
        // Centroid gewichtet mitteln, Hausnummern anhängen.
        prev.count += s.count;
        prev.sumLat += s.sumLat;
        prev.sumLon += s.sumLon;
        prev.minLat = Math.min(prev.minLat, s.minLat);
        prev.maxLat = Math.max(prev.maxLat, s.maxLat);
        prev.minLon = Math.min(prev.minLon, s.minLon);
        prev.maxLon = Math.max(prev.maxLon, s.maxLon);
        updStreet.run(prev.minLat, prev.maxLat, prev.minLon, prev.maxLon,
          prev.sumLat / prev.count, prev.sumLon / prev.count, prev.id);
        insertHouseNumbers(prev.id, pts);
      } else {
        const info = insStreet.run(
          normalize(a.name), a.name,
          a.plz ? normalize(a.plz) : null, a.plz || null,
          a.ort ? normalize(a.ort) : null, a.ort || null,
          a.ort2 ? normalize(a.ort2) : null, a.ort2 || null,
          s.minLat, s.maxLat, s.minLon, s.maxLon,
          s.sumLat / s.count, s.sumLon / s.count,
          JSON.stringify(a.wayId ? [a.wayId] : [])
        );
        seen.set(key, {
          id: info.lastInsertRowid, count: s.count,
          minLat: s.minLat, maxLat: s.maxLat, minLon: s.minLon, maxLon: s.maxLon,
          sumLat: s.sumLat, sumLon: s.sumLon,
        });
        insertHouseNumbers(info.lastInsertRowid, pts);
      }
    }
  });

  return { write: (streets) => tx(streets) };
}

// --- Interpolation --------------------------------------------------------
// Liefert für eine (nicht exakt vorhandene) Hausnummer einen interpolierten
// Punkt zwischen den benachbarten bekannten Nummern derselben Parität.
function interpolate(streetHn, number) {
  // streetHn: [{ number, lat, lon }] (nur exakte, nicht interpolierte)
  const target = parseFloat(number);
  if (Number.isNaN(target)) return null;
  const nums = streetHn
    .map(h => ({ n: parseFloat(h.number), lat: h.lat, lon: h.lon }))
    .filter(h => !Number.isNaN(h.n))
    .sort((a, b) => a.n - b.n);
  if (nums.length < 2) return null;

  // Gleiche Parität bevorzugen (gerade/ungerade), sonst alle.
  const parity = target % 2;
  let same = nums.filter(h => h.n % 2 === parity);
  if (same.length < 2) same = nums;

  // Umklammern finden.
  let lo = null, hi = null;
  for (let i = 0; i < same.length - 1; i++) {
    if (same[i].n <= target && same[i + 1].n >= target) { lo = same[i]; hi = same[i + 1]; break; }
  }
  // Außerhalb des Bereichs: extrapolieren an den Enden.
  if (!lo) {
    if (target < same[0].n) { lo = same[0]; hi = same[1]; }
    else { lo = same[same.length - 2]; hi = same[same.length - 1]; }
  }
  if (lo === hi || hi.n === lo.n) return null;
  // v1.0.0-rc13: Gleiche Zahlenwerte (z. B. "12" und "12a" -> beide 12)
  // ergaben t = NaN/Infinity -> NaN-Koordinaten, die in die DB gingen
  // und die Karte abstürzen ließen ("Invalid LatLng object: (lat, NaN)").
  const t = (target - lo.n) / (hi.n - lo.n);
  const lat = lo.lat + (hi.lat - lo.lat) * t;
  const lon = lo.lon + (hi.lon - lo.lon) * t;
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return null;
  return { lat, lon, interpolated: true };
}

// --- Cluster-Mittelwert (v1.0.0-rc6, Issue #7) -----------------------------
// Haversine-Distanz in Metern (genau genug für die 50m-Entscheidung).
function haversineMeters(lat1, lon1, lat2, lon2) {
  const R = 6371000; // Erdradius (m)
  const toRad = (d) => (d * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a = Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(a));
}

// v1.0.0-rc6 (Issue #7): Viele Geocoding-Treffer liegen im selben Gebäude
// (z. B. mehrere OSM-Knoten für dieselbe Hausnummer) und sind damit für die
// manuelle Auswahl wertlos — der Nutzer soll nicht zwischen Punkten wählen,
// die 5m auseinanderliegen. Wenn ALLE Kandidaten in einem Radius von 50m um
// ihren Mittelpunkt liegen, wird der MITTELPUNKT als einziger Treffer
// geliefert (Status "exact", als "interpoliert" markiert, weil es kein
// echtes OSM-Knoten ist). -> Ergebnis-Objekt oder null (kein Cluster).
const CLUSTER_RADIUS_M = 50;
function clusterMean(results) {
  if (results.length < 2) return null;
  // v1.0.0-rc13: Nur endliche Koordinaten clustern (NaN würde den
  // Mittelwert vergiften).
  if (results.some((r) => !Number.isFinite(r.lat) || !Number.isFinite(r.lon))) return null;
  const lat = results.reduce((s, r) => s + r.lat, 0) / results.length;
  const lon = results.reduce((s, r) => s + r.lon, 0) / results.length;
  for (const r of results) {
    if (haversineMeters(lat, lon, r.lat, r.lon) > CLUSTER_RADIUS_M) return null;
  }
  const base = results[0];
  return {
    lat, lon,
    number: base.number,
    interpolated: true, // kein echtes OSM-Knoten, sondern Mittelwert
    street: base.street, plz: base.plz, ort: base.ort,
    osmWayId: base.osmWayId || null, osmNodeId: null,
  };
}

// --- Suche ----------------------------------------------------------------
// query: { street, plz, ort }
// Ergebnis: { status, results: [{ lat, lon, number, interpolated, street, plz, ort, osmWayId, osmNodeId }] }
// v0.8.23: `opts.hnCache` (Map street_id -> Hausnummern-Zeilen) — wenn
// gesetzt, werden die Hausnummern pro Straße NUR EINMAL aus der DB geholt
// und danach aus dem Cache gelesen. Wichtig für geocodeSet(): 500 Adressen
// auf 50 Straßen -> 50 statt 500 Hausnummern-Abfragen.
function search(db, query, opts = {}) {
  const { name, number } = splitStreet(query.street);
  const nName = normalize(name);
  const nPlz = normalize(query.plz);
  const nOrt = normalize(query.ort);

  // 1) Straße suchen: Name + PLZ + Ort (exakt), dann Name + PLZ, dann nur Name.
  const candidates = findStreets(db, nName, nPlz, nOrt);
  if (candidates.length === 0) {
    return { status: 'not_found', results: [], reason: 'street_not_found', query };
  }

  const hnCache = opts.hnCache || null;
  let results = [];
  for (const st of candidates) {
    let hn;
    if (hnCache && hnCache.has(st.id)) {
      hn = hnCache.get(st.id);
    } else {
      hn = db.prepare(
        'SELECT * FROM geo_house_numbers WHERE street_id = ? AND interpolated = 0'
      ).all(st.id);
      if (hnCache) hnCache.set(st.id, hn);
    }
    // Anzeigename des Ortes: den Ort nehmen, der der Suche entspricht
    // (z. B. "Bad Kösen" aus suburb statt "Naumburg (Saale)" aus city).
    let displayOrt = st.display_ort;
    if (nOrt && st.ort2 === nOrt && st.display_ort2) displayOrt = st.display_ort2;
    if (!displayOrt) displayOrt = st.display_ort2;

    if (number != null) {
      // Exakte Hausnummer? (v0.8.23: h.number ist normalisiert gespeichert,
      // normalize(number) einmal pro Suche statt pro Zeile.)
      const nNumber = normalize(number);
      const exact = hn.filter(h => h.number === nNumber);
      if (exact.length > 0) {
        for (const e of exact) {
          results.push({
            lat: e.lat, lon: e.lon, number: e.number, interpolated: false,
            street: st.display_name, plz: st.display_plz, ort: displayOrt,
            osmWayId: parseWayIds(st.way_ids)[0] || null, osmNodeId: e.osm_node_id,
          });
        }
      } else {
        // Interpolieren.
        const ip = interpolate(hn, number);
        if (ip) {
          results.push({
            lat: ip.lat, lon: ip.lon, number: number, interpolated: true,
            street: st.display_name, plz: st.display_plz, ort: displayOrt,
            osmWayId: parseWayIds(st.way_ids)[0] || null, osmNodeId: null,
          });
        } else if (st.centroid_lat != null) {
          // v0.8.3: Weder exakte Nummer noch Interpolation möglich (z. B.
          // nur 0 oder 1 bekannte Hausnummer in OSM). Fallback: Straßen-
          // Centroid. Liegt auf der Straße, aber nicht exakt am Haus –
          // als "interpoliert" markiert (ungenauer als exakt/interpoliert
          // zwischen Nummern, aber besser als "nicht gefunden").
          results.push({
            lat: st.centroid_lat, lon: st.centroid_lon, number: number, interpolated: true,
            street: st.display_name, plz: st.display_plz, ort: displayOrt,
            osmWayId: parseWayIds(st.way_ids)[0] || null, osmNodeId: null,
          });
        }
      }
    } else {
      // Keine Hausnummer: Straßenmittelpunkt.
      if (hn.length > 0) {
        const lat = hn.reduce((s, h) => s + h.lat, 0) / hn.length;
        const lon = hn.reduce((s, h) => s + h.lon, 0) / hn.length;
        results.push({
          lat, lon, number: null, interpolated: false,
          street: st.display_name, plz: st.display_plz, ort: displayOrt,
          osmWayId: parseWayIds(st.way_ids)[0] || null, osmNodeId: null,
        });
      } else if (st.centroid_lat != null) {
        // v0.8.3: Straße ohne Hausnummern-Daten (typisch bei kleinen
        // Straßen ohne addr:housenumber in OSM): Straßen-Centroid nutzen.
        results.push({
          lat: st.centroid_lat, lon: st.centroid_lon, number: null, interpolated: false,
          street: st.display_name, plz: st.display_plz, ort: displayOrt,
          osmWayId: parseWayIds(st.way_ids)[0] || null, osmNodeId: null,
        });
      }
    }
  }

  // v1.0.0-rc13: Treffer mit nicht-endlichen Koordinaten verwerfen
  // (NaN/NULL aus DB-Zeilen oder Interpolation) – sie würden sonst
  // gespeichert und die Karte abstürzen lassen.
  const finite = results.filter((r) => Number.isFinite(r.lat) && Number.isFinite(r.lon));
  if (finite.length === 0) {
    return { status: 'not_found', results: [], reason: 'no_house_number', query };
  }
  if (finite.length === 1) {
    return { status: 'exact', results: finite };
  }
  results = finite;
  // v1.0.0-rc7 (Issue #7, Folge): Interpolierte Treffer nur zur Auswahl
  // stellen, wenn es NUR interpolierte gibt. Gibt es mindestens einen
  // exakten (nicht-interpolierten) Treffer, werden interpolierte ZUERST
  // verworfen (sonst bricht ein ferner interpolierter Treffer den
  // Cluster-Check unten, und danach bleiben 2+ exakte, eng beieinander
  // liegende Treffer -> Dialog, obwohl sie im selben Gebäude liegen).
  const exact = results.filter((r) => !r.interpolated);
  const pool = exact.length > 0 ? exact : results;
  // v1.0.0-rc6 (Issue #7): Alle Treffer im selben Gebäude (≤50m Radius) ->
  // Mittelwert als einziger Treffer (kein manuelles Auswählen nötig).
  const cluster = clusterMean(pool);
  if (cluster) {
    return { status: 'exact', results: [cluster], clustered: true };
  }
  if (pool.length === 1) return { status: 'exact', results: pool };
  return { status: 'multiple', results: pool };
}

function findStreets(db, nName, nPlz, nOrt) {
  // Der gesuchte Ort kann in OSM entweder in addr:city (-> ort) oder in
  // addr:suburb/district (-> ort2) stehen (z. B. Bad Kösen: city="Naumburg
  // (Saale)", suburb="Bad Kösen"). Deshalb matcht nOrt gegen beides.
  // Exakt: Name + PLZ + Ort
  if (nPlz && nOrt) {
    const r = db.prepare(
      'SELECT * FROM geo_streets WHERE name = ? AND plz = ? AND (ort = ? OR ort2 = ?)'
    ).all(nName, nPlz, nOrt, nOrt);
    if (r.length) return r;
  }
  if (nPlz) {
    const r = db.prepare(
      'SELECT * FROM geo_streets WHERE name = ? AND plz = ?'
    ).all(nName, nPlz);
    if (r.length) return r;
  }
  if (nOrt) {
    const r = db.prepare(
      'SELECT * FROM geo_streets WHERE name = ? AND (ort = ? OR ort2 = ?)'
    ).all(nName, nOrt, nOrt);
    if (r.length) return r;
  }
  // Nur Name: nur wenn der Nutzer weder PLZ noch Ort angegeben hat.
  // Sonst würde auf "alle Straßen mit diesem Namen im gesamten geladenen
  // Gebiet" zurückgefallen – das ignoriert die genannte PLZ/Ort und liefert
  // z. B. jede "Bahnhofstraße" aus allen Orten (verwirrend + falsch).
  // Lieber "nicht gefunden" (-> Bundesland-Nachladen), als falsche Orts-Treffer.
  if (!nPlz && !nOrt) {
    return db.prepare('SELECT * FROM geo_streets WHERE name = ?').all(nName);
  }
  return [];
}

function parseWayIds(s) {
  try { return JSON.parse(s || '[]'); } catch { return []; }
}

// --- Diagnose (v0.8.8) ------------------------------------------------------
// Liefert eine menschenlesbare Diagnose, WARUM eine Adresse nicht geocodet
// werden konnte. Wird vom Service in die Log-Datei (data/geocode.log)
// geschrieben, damit der Nutzer bei "offen" sieht, woran es scheitert –
// ohne ins Dev-Console schauen zu müssen.
//
// query: { street, plz, ort } (wie bei search)
// -> { lines: [String, …], found: boolean }
//
// Die Diagnose zeigt pro Suchstufe, ob die Straße im Index gefunden wurde
// (Name + PLZ + Ort / Name + PLZ / Name + Ort / nur Name) und – falls die
// Straße fehlt – welche ähnlichen Straßennamen im Index stehen (typische
// Ursachen: Schreibweise, fehlende PLZ-Grenze, Straße nicht in OSM).
// `found` = Straße ist im Index (true) oder nicht (false). Der eigentliche
// Fehler-Grund (street_not_found / no_house_number) kommt von search().
function diagnose(db, query) {
  const { name, number } = splitStreet(query.street);
  const nName = normalize(name);
  const nPlz = normalize(query.plz);
  const nOrt = normalize(query.ort);
  const lines = [];

  lines.push(`Suche: Straße="${query.street || ''}" (Name="${name}", Nr="${number || ''}")` +
    (query.plz ? ` · PLZ="${query.plz}"` : '') + (query.ort ? ` · Ort="${query.ort}"` : ''));
  lines.push(`Normalisiert: name="${nName}" plz="${nPlz}" ort="${nOrt}"`);

  // Index-Statistik: Ist der Index überhaupt gefüllt?
  const totalStreets = db.prepare('SELECT COUNT(*) c FROM geo_streets').get().c;
  lines.push(`Index: ${totalStreets} Straßen`);

  // Pro Suchstufe: Treffer?
  const stages = [];
  if (nPlz && nOrt) stages.push({ label: 'Name+PLZ+Ort', sql: 'name = ? AND plz = ? AND (ort = ? OR ort2 = ?)', args: [nName, nPlz, nOrt, nOrt] });
  if (nPlz) stages.push({ label: 'Name+PLZ', sql: 'name = ? AND plz = ?', args: [nName, nPlz] });
  if (nOrt) stages.push({ label: 'Name+Ort', sql: 'name = ? AND (ort = ? OR ort2 = ?)', args: [nName, nOrt, nOrt] });
  if (!nPlz && !nOrt) stages.push({ label: 'nur Name', sql: 'name = ?', args: [nName] });

  let foundAt = null;
  let foundRows = [];
  for (const st of stages) {
    const rows = db.prepare('SELECT * FROM geo_streets WHERE ' + st.sql).all(...st.args);
    lines.push(`  Stufe "${st.label}": ${rows.length} Treffer`);
    if (rows.length && !foundAt) { foundAt = st.label; foundRows = rows; }
  }

  if (!foundAt) {
    // v0.8.9: WICHTIGE Unterscheidung: Ist die Straße ÜBERHAUPT im Index
    // (nur nach Name, ohne PLZ/Ort-Filter)? Ja -> sie wurde extrahiert, aber
    // ohne PLZ/Ort (PLZ-Grenz-Zuordnung fehlgeschlagen, z. B. Straße kreuzt
    // die PLZ-Grenze) -> alle Suchstufen matchen 0, obwohl die Straße da ist.
    // Nein -> die Straße fehlt komplett (nicht in OSM / nicht extrahiert).
    const nameOnly = db.prepare('SELECT * FROM geo_streets WHERE name = ?').all(nName);
    if (nameOnly.length > 0) {
      lines.push(`  -> Straße IST im Index, aber OHNE passende PLZ/Ort (Grund: street_not_found)`);
      lines.push(`     Im Index gefunden (nur nach Name, ${nameOnly.length} Einträge):`);
      for (const r of nameOnly.slice(0, 8)) {
        lines.push(`       - "${r.display_name}" · PLZ=${r.display_plz || 'NULL'} · Ort=${r.display_ort || 'NULL'}` +
          (r.display_ort2 ? ' · Ort2=' + r.display_ort2 : ''));
      }
      lines.push(`     Ursache: Die PLZ-Grenz-Zuordnung lieferte für diese Straße NULL` +
        ` (z. B. Straße kreuzt die PLZ-Grenze, oder das PLZ-Gebiet ist in OSM` +
        ` ungenau gezeichnet). Die Straße ist also vorhanden, aber ohne PLZ/Ort` +
        ` -> die Suche nach PLZ/Ort findet sie nicht.`);
      return { lines, found: true, reason: 'no_plz_assignment' };
    }
    lines.push(`  -> Straße NICHT im Index gefunden (Grund: street_not_found)`);
    // Ähnliche Namen liefern (gleiche PLZ, sonst alle) – hilft bei
    // Schreibvarianten ("Wagner" vs. "Richard-Wagner").
    const prefix = nName.slice(0, Math.max(3, Math.floor(nName.length / 2)));
    const likeRows = db.prepare(
      'SELECT display_name, display_plz, display_ort FROM geo_streets ' +
      (nPlz ? 'WHERE plz = ? ' : '') +
      'AND name LIKE ? LIMIT 8'
    ).all(...(nPlz ? [nPlz] : []), '%' + prefix + '%');
    if (likeRows.length) {
      lines.push(`  Ähnliche Straßen im Index${nPlz ? ' (gleiche PLZ)' : ''}:`);
      for (const r of likeRows) {
        lines.push(`    - ${r.display_name} · ${r.display_plz || '?'} ${r.display_ort || ''}`.trim());
      }
    } else {
      lines.push(`  Keine ähnliche Straße im Index (Name-Teil "${prefix}").`);
      if (!nPlz) lines.push(`  Hinweis: Keine PLZ angegeben – ohne PLZ/Ort wird nur der Name gesucht.`);
    }
    // v0.8.9: Konsistenter Grund wie search() (street_not_found), damit
    // geocodeDiagnose ihn durchreichen kann.
    return { lines, found: false, reason: 'street_not_found' };
  }

  // Straße gefunden: Wie viele Hausnummern + Centroid?
  const st = foundRows[0];
  const hn = db.prepare('SELECT COUNT(*) c FROM geo_house_numbers WHERE street_id = ? AND interpolated = 0').get(st.id).c;
  lines.push(`  -> Straße gefunden (Stufe "${foundAt}"): "${st.display_name}" · ${st.display_plz || '?'} ${st.display_ort || ''}`);
  lines.push(`     Hausnummern im Index: ${hn}` + (st.centroid_lat != null ? ' · Centroid vorhanden' : ' · KEIN Centroid'));
  if (number != null) {
    // v0.8.23: number ist normalisiert gespeichert -> normalisiert vergleichen.
    const exact = db.prepare('SELECT number FROM geo_house_numbers WHERE street_id = ? AND number = ?').all(st.id, normalize(number));
    lines.push(`     Gesuchte Hausnummer "${number}": ${exact.length ? 'exakt vorhanden' : 'nicht exakt vorhanden (Interpolation/Centroid nötig)'}`);
  } else {
    lines.push(`     Keine Hausnummer in der Adresse (Straßenmittelpunkt/Centroid wird genutzt).`);
  }
  return { lines, found: true };
}

module.exports = { normalize, splitStreet, buildIndex, createStreetWriter, search, interpolate, diagnose,
  haversineMeters, clusterMean, CLUSTER_RADIUS_M };
