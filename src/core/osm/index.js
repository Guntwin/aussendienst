'use strict';
// OSM-Daten: Download (Geofabrik pro Bundesland), Merge, und
// Adress-Extraktion für den Geocoding-Index.
//
// v0.8.4: Overpass wurde komplett entfernt (im Feld blockiert: 406/Timeout).
// Fehlende Adressen werden jetzt OFFLINE über die PLZ-Vorsilbe einem
// Bundesland zugeordnet (src/core/plz.js) und das fehlende Bundesland wird
// von Geofabrik nachgeladen – ohne Online-Dienst.
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const https = require('https');
const http = require('http');
const tls = require('tls');

const DEFAULT_GEOFABRIK = 'https://download.geofabrik.de/europe/germany';

// --- Proxy-Unterstützung (v1.0.0-rc2, Issue #1) ----------------------------
// Firewall-Port-Sperre: Der Nutzer kann einen HTTP-Proxy angeben, durch den
// der Download läuft (nur der Proxy-Port ist frei). Leeres proxyUrl =
// Direktverbindung (Standard, Verhalten wie bisher).
//
// Zwei Mechanismen (beide in Node 22 verifiziert, s. test/unit):
//  - HTTPS: CONNECT-Tunnel. Der Proxy öffnet eine TCP-Verbindung zum Ziel
//    (CONNECT host:443), danach läuft TLS END-TO-END durch den Tunnel
//    (Servername = Ziel-Host, Zertifikat wird normal geprüft).
//  - HTTP: absolute-URI-Form. Der Request wird an den Proxy geschickt, dessen
//    path die komplette Ziel-URL ist; der Proxy holt die Datei.
//
// parseProxy('http://user:pass@host:port') -> { host, port, auth? }
// Wirft bei ungültiger URL (klare Fehlermeldung statt stiller Fehlfunktion).
function parseProxy(proxyUrl) {
  let u;
  try { u = new URL(proxyUrl); }
  catch { throw new Error('keine gültige URL (erwartet z. B. http://host:port)'); }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    throw new Error('nur http(s)-Proxys unterstützt (Protokoll: ' + u.protocol + ')');
  }
  const port = u.port ? parseInt(u.port, 10) : (u.protocol === 'https:' ? 443 : 8080);
  const out = { host: u.hostname, port };
  // optionelle Authentifizierung (Proxy-Login) -> Proxy-Authorization-Header.
  if (u.username) {
    out.auth = 'Basic ' + Buffer.from(decodeURIComponent(u.username) + ':' +
      (u.password ? decodeURIComponent(u.password) : '')).toString('base64');
  }
  return out;
}

// CONNECT-Tunnel für HTTPS: baut über den Proxy eine TCP-Verbindung zum Ziel
// auf (CONNECT host:port), wartet auf "200 Connection Established" und
// verhandelt dann TLS END-TO-END (servername = Ziel-Host, damit SNI +
// Zertifikatsprüfung korrekt funktionieren). cb(err, socket) — der Socket ist
// der etablierte TLS-Stream (https.request kann ihn direkt nutzen).
//
// WICHTIG: Die Ziel-Host/Port kommen aus `target` (vom Aufrufer aus der
// Ziel-URL geparst) – NICHT aus den createConnection-`opts`. Dort ist
// `port` unzuverlässig (je nach Node-Version/URL mal 80, mal korrekt) und
// `servername`/`rejectUnauthorized` fehlen. `target` = { host, port,
// rejectUnauthorized? }.
function connectViaProxy(proxy, cb, target) {
  const targetHost = target.host;
  const targetPort = target.port;
  const creq = http.request({
    host: proxy.host,
    port: proxy.port,
    method: 'CONNECT',
    path: targetHost + ':' + targetPort,
    headers: proxy.auth ? { 'Proxy-Authorization': proxy.auth } : {},
  });
  let settled = false;
  const fail = (e) => { if (!settled) { settled = true; cb(e); } };
  creq.on('connect', (res, socket) => {
    if (res.statusCode !== 200) {
      socket.destroy();
      return fail(new Error('Proxy-CONNECT abgelehnt: HTTP ' + res.statusCode));
    }
    // TLS END-TO-END durch den Tunnel. servername = Ziel-Host (SNI + Zertifikat).
    // rejectUnauthorized: Standard true (Zertifikat prüfen); false nur für
    // Tests (Self-Signed-Cert) oder Corporate-MITM-Proxy.
    const secure = tls.connect({
      socket,
      servername: targetHost,
      rejectUnauthorized: target.rejectUnauthorized !== false,
    });
    secure.once('secureConnect', () => { if (!settled) { settled = true; cb(null, secure); } });
    secure.once('error', (e) => fail(e));
  });
  creq.on('error', (e) => fail(e));
  creq.end();
}

// --- Generischer Download mit Fortschritt + Resume + Redirects + ETag-Skip --
// Folgt HTTP-Redirects (301/302/307/308), max. maxRedirects Hops.
// Notwendig für Geofabrik: -latest-URLs leiten auf die datierte Datei um.
//
// v0.8.23: ETag/Last-Modified-Skip. Nach einem erfolgreichen Download wird
// der ETag (bzw. Last-Modified) in einer Sidecar-Datei (<outPath>.etag)
// gespeichert. Der nächste Download schickt If-None-Match/If-Modified-Since;
// antwortet der Server mit 304 (Datei unverändert), wird NICHTS herunter-
// geladen (skipped: true). Geofabrik liefert ETag + Last-Modified und
// antwortet korrekt mit 304 (verifiziert: berlin-261211.osm.pbf). Der
// If-None-Match-Header wird über Redirects mitgenommen (Geofabrik leitet
// -latest auf die datierte Datei um; der Header bleibt erhalten).
// -> { path, skipped, etag }
//
// v1.0.0-rc2 (Issue #1): Zwei Ergänzungen.
// (1) Fehlersammler: Das rohe Netzwerk-Fehler-Objekt aus req.on('error') hat
//     bei Firewall-Block/TLS-Reset oft eine LEERE message (Symptom: "Download
//     fehlgeschlagen (1/1): thueringen:" ohne Detail). enrichError() baut aus
//     dem rohen Objekt eine lesbare Diagnose (Code, Message, Ziel-URL,
//     Redirect-Zahl, TLS-Details aus e.cause, Proxy).
// (2) Proxy: Bei gesetztem proxyUrl läuft der Download durch einen HTTP-Proxy
//     (Firewall-Port-Sperre: nur der Proxy-Port ist frei). HTTPS = CONNECT-
//     Tunnel, HTTP = absolute-URI-Form. Leeres proxyUrl = Direktverbindung.
function downloadFile(url, outPath, { onProgress, timeoutMs = 300000, maxRedirects = 5, saveEtag = true, proxyUrl = '', rejectUnauthorized = true } = {}) {
  return new Promise((resolve, reject) => {
    const tmp = outPath + '.part';
    const etagFile = outPath + '.etag';
    let redirectCount = 0;
    // settled: Promise ist bereits beendet (resolve ODER reject). Verhindert,
    // dass ein späteres finish-Event nach einem Fehler (der die .part-Datei
    // schon aufgeräumt hat) noch renameSync ruft -> ENOENT (v0.8.6-Fix).
    let settled = false;
    const done = (fn) => { if (!settled) { settled = true; fn(); } };

    // Bedingte-Request-Header (ETag/Last-Modified des letzten Downloads).
    // Für ALLE Requests gültig (auch nach Redirects) -> 304 möglich.
    let condHeaders = {};
    try {
      const raw = fs.readFileSync(etagFile, 'utf8').trim();
      if (raw) {
        const lines = raw.split('\n');
        if (lines[0]) condHeaders['If-None-Match'] = lines[0];
        if (lines[1]) condHeaders['If-Modified-Since'] = lines[1];
      }
    } catch { /* keine Sidecar -> kein bedingter Request */ }

    // v1.0.0-rc2: Proxy-Option parsen (leer = Direktverbindung). Ein ungültiger
    // Wert wird sofort abgelehnt (klare Fehlermeldung statt stiller Fehlfunktion).
    let proxy = null;
    if (proxyUrl && proxyUrl.trim()) {
      try { proxy = parseProxy(proxyUrl.trim()); }
      catch (e) { return done(() => reject(new Error('Ungültige Proxy-URL: ' + proxyUrl + ' (' + e.message + ')'))); }
    }

    // v1.0.0-rc2: Netzwerk-Fehler ANREICHERN (s. Kopfkommentar). Wandelt das
    // rohe Fehler-Objekt in eine lesbare Diagnose um. `currentUrl` ist die
    // ZIEL-URL (nach Redirects), damit der Nutzer sieht, WOHIN der Request
    // ging, als er scheiterte.
    function enrichError(e, currentUrl) {
      const parts = [];
      const code = e && e.code ? e.code : null;
      const msg = e && e.message && e.message.trim() ? e.message.trim() : '(leere Fehlermeldung)';
      parts.push(code ? code + ': ' + msg : msg);
      // TLS-Details: bei TLS-Reset/Handshake-Fehler steckt die Ursache in e.cause.
      if (e && e.cause && e.cause !== e) {
        const c = e.cause;
        const cmsg = (c.code || c.message || '').toString().trim();
        if (cmsg) parts.push('TLS: ' + cmsg);
      }
      parts.push('Ziel: ' + currentUrl);
      if (redirectCount > 0) parts.push('Redirects: ' + redirectCount);
      if (proxy) parts.push('Proxy: ' + proxyUrl);
      const err = new Error(parts.join(' | '));
      err.code = code;
      err.cause = e;
      return err;
    }

    function doRequest(currentUrl, existing) {
      const isHttps = currentUrl.startsWith('https');
      const mod = isHttps ? https : http;
      const headers = { ...condHeaders };
      if (existing > 0) headers.Range = `bytes=${existing}-`;
      const opts = { headers, timeout: timeoutMs };
      // v1.0.0-rc2: TLS-Zertifikatsprüfung (Standard: prüfen). Nur für Tests
      // (Self-Signed-Cert) oder Corporate-MITM-Proxy auf false setzbar. Bei
      // Proxy ist hier irrelevant (createConnection macht das TLS selbst).
      if (isHttps) opts.rejectUnauthorized = rejectUnauthorized;
      // v1.0.0-rc2: Proxy-Optionen. HTTPS = CONNECT-Tunnel (createConnection
      // liefert den etablierten TLS-Socket), HTTP = absolute-URI-Form (der
      // Proxy holt die Datei; host/port/path zeigen auf den Proxy).
      if (proxy) {
        if (isHttps) {
          // Ziel aus der Ziel-URL parsen (AUTHORITATIV – die createConnection-
          // opts sind unzuverlässig, s. connectViaProxy-Kommentar).
          const tu = new URL(currentUrl);
          const target = {
            host: tu.hostname,
            port: tu.port ? parseInt(tu.port, 10) : 443,
            rejectUnauthorized,
          };
          opts.createConnection = (o, cb) => connectViaProxy(proxy, cb, target);
        } else {
          opts.host = proxy.host;
          opts.port = proxy.port;
          opts.path = currentUrl;
        }
      }
      const req = mod.get(currentUrl, opts, (res) => {
        // Redirects folgen (Geofabrik: 307 -> datierte Datei).
        if ([301, 302, 307, 308].includes(res.statusCode) && res.headers.location) {
          res.resume();
          redirectCount++;
          if (redirectCount > maxRedirects) {
            return done(() => reject(new Error(`Zu viele Redirects für ${url}`)));
          }
          const nextUrl = new URL(res.headers.location, currentUrl).toString();
          // Bei Redirect: Resume-Status verwerfen (neuer Start, sicherer).
          // Die bedingten Header (condHeaders) bleiben erhalten.
          return doRequest(nextUrl, 0);
        }
        // v0.8.23: 304 Not Modified -> Datei unverändert, NICHTS laden.
        if (res.statusCode === 304) {
          res.resume();
          if (!fs.existsSync(outPath)) {
            return done(() => reject(new Error('304 Not Modified, aber Datei fehlt lokal: ' + outPath)));
          }
          return done(() => resolve({ path: outPath, skipped: true, etag: condHeaders['If-None-Match'] || null }));
        }
        if (res.statusCode === 416) { // Range nicht mehr gültig
          fs.rmSync(tmp, { force: true });
          return downloadFile(url, outPath, { onProgress, timeoutMs, saveEtag, proxyUrl, rejectUnauthorized }).then((p) => done(() => resolve(p)), (e) => done(() => reject(e)));
        }
        if (res.statusCode !== 200 && res.statusCode !== 206) {
          return done(() => reject(new Error(`Download fehlgeschlagen: HTTP ${res.statusCode} für ${currentUrl}`)));
        }
        // 200 (komplette Datei) statt 206 (Range) -> neu beginnen.
        let start = existing;
        if (res.statusCode === 200 && existing > 0) {
          fs.rmSync(tmp, { force: true });
          start = 0;
        }
        const total = res.headers['content-range']
          ? parseInt(res.headers['content-range'].split('/')[1], 10)
          : (res.headers['content-length'] ? start + parseInt(res.headers['content-length'], 10) : null);
        const file = fs.createWriteStream(tmp, { flags: start > 0 ? 'a' : 'w' });
        let received = start;
        res.on('data', (c) => {
          received += c.length;
          if (onProgress && total) onProgress({ received, total });
        });
        res.pipe(file);
        // finish -> close -> rename. Der renameSync läuft im close-Callback:
        // (1) settled-Guard: nach einem Fehler (der die .part-Datei schon
        //     aufgeräumt hat) darf der rename NICHT mehr laufen -> sonst
        //     ENOENT. (2) try/catch: jede verbleibende Synchron-Fehlerquelle
        //     wird zum Promise-reject statt zu einer UNCAUGHT Exception im
        //     Main-Prozess ("A JavaScript error occurred in the main process")
        //     (v0.8.6-Fix).
        file.on('finish', () => file.close(() => {
          if (settled) return;
          try {
            fs.renameSync(tmp, outPath);
            // v0.8.23: ETag/Last-Modified speichern (für den Skip beim
            // nächsten Download). Best-effort: ein Fehler hier darf den
            // erfolgreichen Download NICHT verwerfen.
            const etag = res.headers.etag || null;
            const lastMod = res.headers['last-modified'] || null;
            if (saveEtag && (etag || lastMod)) {
              try { fs.writeFileSync(etagFile, [etag, lastMod].filter(Boolean).join('\n')); } catch { /* best-effort */ }
            }
            done(() => resolve({ path: outPath, skipped: false, etag }));
          } catch (e) {
            done(() => reject(e));
          }
        }));
        file.on('error', (e) => { fs.rmSync(tmp, { force: true }); done(() => reject(e)); });
      });
      // v1.0.0-rc2: Netzwerk-Fehler anreichern (leere message bei Firewall-
      // Block/TLS-Reset -> lesbare Diagnose s. enrichError). Deckt auch
      // Proxy-Fehler ab (CONNECT-Fehler landen hier, s. createConnection).
      req.on('error', (e) => done(() => reject(enrichError(e, currentUrl))));
      req.on('timeout', () => {
        req.destroy();
        const e = new Error('Download-Timeout nach ' + timeoutMs + ' ms');
        e.code = 'ETIMEDOUT';
        done(() => reject(enrichError(e, currentUrl)));
      });
    }

    const existing = fs.existsSync(tmp) ? fs.statSync(tmp).size : 0;
    doRequest(url, existing);
  });
}

// v0.8.23: PARALLELE Downloads (Punkt 10). Lädt mehrere Dateien mit
// begrenzter Concurrency (concurrency, Standard 3) statt nacheinander.
// Geofabrik hat keine Rate-Limits für normale Nutzung; 3 parallele Streams
// verdreifachen die Download-Geschwindigkeit, ohne den Server zu belasten.
// onProgress erhält das GESAMTE Bild (overallPct) über ALLE Dateien -> die
// UI zeigt EINEN Balken, der über alle Downloads zusammenläuft (statt
// pro-Datei-Zurücksetzen). -> [{ path, skipped, etag, slug }] (Input-Reihenfolge).
// v1.0.0-rc2: proxyUrl (leer = Direktverbindung) wird an downloadFile
// durchgereicht, damit alle Downloads durch denselben Proxy laufen.
async function downloadMany(items, { concurrency = 3, onProgress, proxyUrl = '' } = {}) {
  const state = items.map((it) => ({ ...it, received: 0, total: 0, done: false }));
  const results = new Array(items.length);
  let next = 0;
  const emit = () => {
    if (!onProgress) return;
    let rec = 0, tot = 0;
    for (const s of state) { rec += s.received; tot += s.total; }
    onProgress({
      received: rec,
      total: tot,
      overallPct: tot > 0 ? Math.round((rec / tot) * 100) : 0,
      doneCount: state.filter((s) => s.done).length,
      totalCount: state.length,
    });
  };
  async function worker() {
    for (;;) {
      const idx = next++;
      if (idx >= items.length) return;
      const it = items[idx];
      const s = state[idx];
      try {
        const r = await downloadFile(it.url, it.outPath, {
          onProgress: (p) => {
            s.received = p.received;
            s.total = p.total || 0;
            emit();
          },
          proxyUrl,
        });
        s.done = true;
        s.received = s.total; // 304/abgeschlossen -> als vollständig zählen
        results[idx] = { path: r.path, skipped: !!r.skipped, etag: r.etag, slug: it.slug };
        emit();
      } catch (e) {
        results[idx] = { path: it.outPath, error: e, slug: it.slug };
        emit();
      }
    }
  }
  const n = Math.max(1, Math.min(concurrency, items.length));
  await Promise.all(Array.from({ length: n }, () => worker()));
  const failed = results.filter((r) => r.error);
  if (failed.length > 0) {
    throw new Error(`Download fehlgeschlagen (${failed.length}/${results.length}): ` +
      failed.map((f) => f.slug + ': ' + f.error.message).join('; '));
  }
  return results;
}

// --- Bundesland-Extrakt (Geofabrik) ---------------------------------------
// slug z. B. "baden-wuerttemberg", "bayern", "berlin"
// Seit der Umstrukturierung (2026) liegen Landes-Extrakte unter
// {slug}/{slug}-latest.osm.pbf (Redirect auf die datierte Datei).
// Der alte Pfad {slug}.osm.pbf leitet auf {slug}/{slug}.osm.pbf um, das
// existiert NICHT (404) – daher die neue Struktur.
function downloadBundesland(slug, outPath, { baseUrl = DEFAULT_GEOFABRIK, onProgress, proxyUrl = '' } = {}) {
  const base = baseUrl.replace(/\/$/, '');
  const url = `${base}/${slug}/${slug}-latest.osm.pbf`;
  return downloadFile(url, outPath, { onProgress, proxyUrl });
}

// --- Bounding-Box einer PBF-Datei (aus osmium fileinfo) ---------------------
// -> { south, west, north, east } oder null (keine Box im Header).
function pbfBoundingBox(pbfPath, osmiumPath) {
  const { spawnSync } = require('child_process');
  const r = spawnSync(osmiumPath, ['fileinfo', pbfPath], { encoding: 'utf8' });
  if (r.status !== 0) return null;
  const m = r.stdout.match(/\((-?\d+\.\d+),(-?\d+\.\d+),(-?\d+\.\d+),(-?\d+\.\d+)\)/);
  if (!m) return null;
  const [west, south, east, north] = [m[1], m[2], m[3], m[4]].map(parseFloat);
  return { south, west, north, east };
}

// --- Merge mehrerer PBF-Dateien --------------------------------------------
// -O/--overwrite: master.osm.pbf existiert nach dem ersten Build. Ohne -O
// bricht osmium mit "File exists. Try using --overwrite" ab (Windows:
// "Das System kann die Datei nicht auf ein anderes Laufwerk verschieben") –
// der 2. und jeder weitere Build wäre dann unmöglich (v0.8.6-Fix).
// v1.0.0-rc10: Kind-Prozess-Output nur als Schwanz behalten (max. 64 KB),
// sonst wächst der String bei langen Läufen unbegrenzt im Heap.
function tailAppend(str, chunk, max = 65536) {
  const next = str + chunk;
  return next.length > max * 2 ? next.slice(-max) : next;
}

function mergePbfs(files, outPath, osmiumPath) {
  return new Promise((resolve, reject) => {
    const args = ['merge', ...files, '-f', 'pbf', '-o', outPath, '-O'];
    const child = spawn(osmiumPath, args);
    let err = '';
    child.stderr.on('data', (d) => (err = tailAppend(err, d)));
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) resolve(outPath);
      else reject(new Error('osmium merge fehlgeschlagen: ' + err.slice(-1000)));
    });
  });
}

// --- Adress-Extraktion für den Geocoding-Index -----------------------------
// Filtert OSM-Objekte für den Geocoding-Index aus einer PBF-Datei und
// schreibt sie als OSM-XML. (osmium kann kein JSON schreiben.)
//
// v0.8.3: Zuvor wurde NUR addr:street gefiltert (Gebäude mit Adressdaten).
// Der Großteil der Straßen liegt in OSM aber als highway-Way mit name-Tag
// OHNE Adress-Tags – die wurden nie extrahiert und waren für den Geocoder
// unsichtbar (z. B. Cölestin-August-Just-Straße in Bad Tennstedt). Jetzt
// werden zusätzlich highway-Ways und PLZ-Grenzen (boundary=postal_code)
// extrahiert, damit benannte Straßen auch ohne Adressdaten gefunden werden
// und ihre PLZ über das umschließende PLZ-Gebiet bestimmt wird.
//
// v0.8.5: ZWEISTUFIG, damit der Parser die XML CHUNKWEISE lesen kann (sonst:
// "Cannot create a string longer than 0x1fffffe8" bei mehreren Bundesländern):
//   1) tags-filter  PBF -> PBF  (Filter: addr:street ODER name ODER
//      boundary=postal_code, OR-Semantik). Referenzierte Objekte (Member-Ways
//      der PLZ-Relations) bleiben für die Integrität.
//   2) add-locations-to-ways  PBF -> OSM. Schreibt die Node-Koordinaten direkt
//      an die <nd>-Elemente der Ways. Damit braucht der Parser KEINEN großen
//      Node-Lookup mehr (sonst Millionen Nodes im Speicher) und die Geometrie
//      steht inline. Die standalone Nodes (nur Geometrie, keine Adress-Tags)
//      verwirft der Parser dann per keep-Filter (keepForGeocodeIndex).
//
// v0.8.7: Filter ist "name", NICHT "highway". osmium tags-filter kann kein
// logisches UND über Argumente (mehrere Argumente = ODER, "&" ist der
// Key=Wert-Trenner – "highway&name" sucht highway='name' und findet nichts).
// "highway" allein matcht ALSO ALLE Straßen (benannt + unbenannt) -> der
// keep-Filter behält alle Ways -> das komplette Straßennetz des Bundeslands
// landet im V8-Heap -> OUT OF MEMORY -> Main-Prozess crasht (Nutzer-Report:
// "Geocoding-Index wird gebaut" hängt, dann Komplett-Crash). "name" matcht
// nur BENANNTEN Ways (die Straßen, die der Geocoder braucht); unbenannte
// Straßen fallen weg. Der Parser (addressObjectsFromObjs) verlangt ohnehin
// highway+name, also ist "name" das korrekte, engere Filterkriterium.
function extractAddressObjects(pbfPath, osmiumPath, outXmlPath) {
  const tmpPbf = outXmlPath + '.filtered.pbf';
  return runOsmium(osmiumPath, [
    'tags-filter', pbfPath,
    'addr:street',
    'name',
    'boundary=postal_code',
    '-f', 'pbf', '-o', tmpPbf, '-O',
  ]).then(() => runOsmium(osmiumPath, [
    'add-locations-to-ways', tmpPbf,
    '-f', 'osm', '-o', outXmlPath, '-O',
  ])).then(() => {
    fs.rmSync(tmpPbf, { force: true });
    return outXmlPath;
  }).catch((e) => {
    fs.rmSync(tmpPbf, { force: true });
    throw e;
  });
}

// osmium-Command ausführen -> Promise (resolve bei Exit 0, sonst reject).
function runOsmium(osmiumPath, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(osmiumPath, args);
    let err = '';
    child.stderr.on('data', (d) => (err = tailAppend(err, d)));
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) resolve();
      else reject(new Error('osmium ' + args[0] + ' fehlgeschlagen: ' + err.slice(-1000)));
    });
  });
}

// --- PLZ-Grenzen (boundary=postal_code) ------------------------------------
// v0.8.3: Benannte Straßen-Ways (highway+name) haben oft KEINE Adress-Tags.
// Ihre PLZ/Ort wird über die PLZ-Grenz-Objekte bestimmt: Der Straßen-Centroid
// wird in die PLZ-Polygone eingeordnet (Point-in-Polygon). PLZ-Grenzen liegen
// in OSM meist als Relation (Member-Ways) vor, teils auch als geschlossener
// Polygon-Way – beide Formen werden verarbeitet.
// Ein PLZ-Grenz-Objekt (Relation oder geschlossener Way) -> Polygon oder
// null. getWayNodes(id) liefert die Nodes eines Member-Ways (oder null).
function polyFromBoundaryObj(o, getWayNodes) {
  const tags = o.tags || {};
  // v0.8.12: OSM nutzt für PLZ-Grenzen standardmäßig das Tag
  // `postal_code` (mit Unterstrich); `postcode` ist die seltene Variante.
  // Zuvor wurde NUR `postcode` gelesen -> in Thüringen (und vermutlich
  // anderen Bundesländern) wurden 0 PLZ-Polygone gebaut, weil dort alle
  // PLZ-Relationen `postal_code` tragen. Folge: Jede Straße OHNE eigenes
  // addr:postcode-Tag bekam plz=null und war für den Geocoder unsichtbar
  // (Cölestin-August-Just-Straße · 99955 Bad Tennstedt). Jetzt werden alle
  // drei Varianten gelesen.
  const plz = tags.postcode || tags.postal_code || tags['addr:postcode'] || null;
  if (!plz) return null;
  let pts = [];
  if (o.type === 'relation') {
    for (const m of (o.members || [])) {
      if (m.type !== 'way' || m.role === 'inner') continue;
      const nodes = getWayNodes(String(m.ref));
      if (!nodes) continue;
      for (const p of nodes) pts.push(p);
    }
  } else if (o.type === 'way') {
    // Geschlossener Polygon-Way: die eigenen Nodes sind die Grenze.
    pts = o.nodes || [];
  }
  if (pts.length < 3) return null;
  // Bounding-Box + Fläche für schnelle Vorauswahl (verschachtelte PLZ-Gebiete).
  let s = Infinity, w = Infinity, n = -Infinity, e = -Infinity;
  for (const p of pts) {
    if (p.lat < s) s = p.lat;
    if (p.lat > n) n = p.lat;
    if (p.lon < w) w = p.lon;
    if (p.lon > e) e = p.lon;
  }
  let area = 0;
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
    area += (pts[j].lon + pts[i].lon) * (pts[j].lat - pts[i].lat);
  }
  // v0.8.12: Ort aus name, sonst aus note ("99955 Bad Tennstedt" ->
  // "Bad Tennstedt"). In Thüringen tragen nur ~9 % der PLZ-Relationen ein
  // name-Tag, aber alle ein note-Tag im Format "<PLZ> <Ort>". note mit
  // Mehrfach-Hinweis ("u.a.") ist mehrdeutig -> nicht als Ort verwenden.
  let name = tags.name || null;
  if (!name && tags.note) {
    const m = String(tags.note).replace(/^\d{5}\s*/, '').trim();
    if (m && !/u\.?\s*a\.?/i.test(m)) name = m;
  }
  return { plz, name, pts, bbox: { s, w, n, e }, area: Math.abs(area / 2) };
}

function postalCodePolygons(objs, waysById) {
  const polys = [];
  for (const o of objs) {
    if (!o.tags || o.tags.boundary !== 'postal_code') continue;
    const poly = polyFromBoundaryObj(o, (id) => {
      const w = waysById.get(id);
      return w ? (w.nodes || []) : null;
    });
    if (poly) polys.push(poly);
  }
  return polys;
}

// Point-in-Polygon (Ray-Casting).
function pointInPolygon(lat, lon, pts) {
  let inside = false;
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
    const xi = pts[i].lon, yi = pts[i].lat;
    const xj = pts[j].lon, yj = pts[j].lat;
    const intersect = ((yi > lat) !== (yj > lat)) &&
      (lon < (xj - xi) * (lat - yi) / (yj - yi) + xi);
    if (intersect) inside = !inside;
  }
  return inside;
}

// Liefert die PLZ/Ort für einen Punkt: das kleinste umschließende PLZ-Gebiet
// (verschachtelte Gebiete -> das innerste). -> { plz, ort } (null wenn keins).
function plzForPoint(lat, lon, polys) {
  let best = null;
  for (const poly of polys) {
    const b = poly.bbox;
    if (lat < b.s || lat > b.n || lon < b.w || lon > b.e) continue;
    if (!pointInPolygon(lat, lon, poly.pts)) continue;
    if (!best || poly.area < best.area) best = poly;
  }
  return best ? { plz: best.plz, ort: best.name } : { plz: null, ort: null };
}

// Liefert die PLZ/Ort für eine STRASSE (mehrere Punkte): Mehrheit der Punkte
// bestimmt das PLZ-Gebiet. -> { plz, ort } (null wenn kein Punkt in einem
// PLZ-Gebiet liegt).
//
// v0.8.9: Zuvor wurde NUR der Straßen-Centroid getestet. Kreuzt die Straße
// die PLZ-Grenze (oder ist das PLZ-Polygon in OSM anders gezeichnet als das
// echte PLZ-Gebiet), liegt der Centroid AUF DER FALSCHEN SEITE -> die Straße
// bekam plz=null/ort=null und war für den Geocoder unsichtbar, obwohl sie im
// Index war (alle Suchstufen 0 Treffer, "Keine ähnliche Straße"). Beispiel:
// Cölestin-August-Just-Straße · 99955 Bad Tennstedt (Nominatim findet sie,
// der Offline-Geocoder nicht). Mehrheit der Punkte ist robust gegen
// Grenzüberquerungen: Nur wenn die Straße zu >50 % außerhalb der PLZ-Grenze
// liegt, wird sie nicht zugeordnet (dann ist die Zuordnung ohnehin fraglich).
function plzForStreet(pts, polys) {
  if (!pts || pts.length === 0) return { plz: null, ort: null };
  const votes = new Map(); // plz -> { plz, ort, count }
  for (const p of pts) {
    const f = plzForPoint(p.lat, p.lon, polys);
    if (!f.plz) continue;
    const v = votes.get(f.plz) || { plz: f.plz, ort: f.ort, count: 0 };
    v.count++;
    votes.set(f.plz, v);
  }
  if (votes.size === 0) return { plz: null, ort: null };
  let best = null;
  for (const v of votes.values()) {
    if (!best || v.count > best.count) best = v;
  }
  return { plz: best.plz, ort: best.ort };
}

// Parst OSM-Objekte (aus parseOsmXml / parseOsmXmlStream) zu Straßen-Einträgen
// für den Geocoding-Index:
// -> [{ name, plz, ort, wayId, points: [{ lat, lon, number?, nodeId? }] }]
//
// v0.8.3: Zusätzlich zu den Adress-Objekten (addr:street) werden auch
// benannte Straßen-Ways (highway + name, OHNE Adress-Tags) aufgenommen.
// Davon lebt der Großteil der Straßen in OSM – ohne sie fand der Geocoder
// kleine Straßen (z. B. in Apolda/Bad Tennstedt) schlicht nicht. Die PLZ/Ort
// dieser Ways wird über die PLZ-Grenzen (boundary=postal_code) bestimmt.
// Straßen-Akkumulator: sammelt Punkte pro (Name, PLZ, Ort)-Schlüssel.
// Wird sowohl vom Array-Pfad (addressObjectsFromObjs) als auch vom
// Zwei-Pass-Streaming (parseAddressObjectsStream) genutzt.
function createStreetAccumulator() {
  const streets = new Map();
  const keyOf = (name, plz, ort) => `${name}|${plz || ''}|${ort || ''}`;
  function addStreet(name, plz, ort, ort2, wayId, pts) {
    if (!name || pts.length === 0) return;
    const key = keyOf(name, plz, ort);
    let s = streets.get(key);
    if (!s) { s = { name, plz, ort, ort2: null, wayId, points: [] }; streets.set(key, s); }
    if (ort2 && !s.ort2) s.ort2 = ort2;
    for (const p of pts) s.points.push(p);
  }
  return { streets, addStreet };
}

// Way mit addr:street -> Straßen-Eintrag (Gebäude mit Hausnummer oder
// Straßenzug). -> true, wenn verarbeitet.
function processAddrStreetWay(acc, o) {
  const tags = o.tags || {};
  if (o.type !== 'way' || !tags['addr:street']) return false;
  const name = tags['addr:street'];
  const plz = tags['addr:postcode'] || null;
  const ort = tags['addr:city'] || tags['addr:place'] || null;
  const ort2 = tags['addr:suburb'] || tags['addr:district'] || null;
  const pts = o.nodes || [];
  const hn = tags['addr:housenumber'];
  if (hn) {
    // Gebäude (building=yes): Die Hausnummer steht am Way. Position =
    // Schwerpunkt der Gebäudekontur. Die Kontur-Node werden NICHT als
    // Straßenpunkte ergänzt (das wäre die Gebäude-Umrisslinie, nicht die
    // Straßenziehung – würde die Interpolation verfälschen).
    if (pts.length > 0) {
      const lat = pts.reduce((sum, p) => sum + p.lat, 0) / pts.length;
      const lon = pts.reduce((sum, p) => sum + p.lon, 0) / pts.length;
      acc.addStreet(name, plz, ort, ort2, o.id, [{ lat, lon, number: hn, wayId: o.id }]);
    }
  } else {
    // Straßenzug (ohne Hausnummer): Punkte dienen der Interpolation.
    acc.addStreet(name, plz, ort, ort2, o.id, pts.map((n) => ({ lat: n.lat, lon: n.lon })));
  }
  return true;
}

// Node mit addr:street + addr:housenumber -> Straßen-Eintrag. -> true, wenn verarbeitet.
function processAddrStreetNode(acc, o) {
  const tags = o.tags || {};
  if (o.type !== 'node' || !tags['addr:street'] || !tags['addr:housenumber']) return false;
  acc.addStreet(tags['addr:street'], tags['addr:postcode'] || null,
    tags['addr:city'] || tags['addr:place'] || null,
    tags['addr:suburb'] || tags['addr:district'] || null, null,
    [{ lat: o.lat, lon: o.lon, number: tags['addr:housenumber'], nodeId: o.id }]);
  return true;
}

// Benannter Straßen-Way OHNE Adress-Tags (der Normalfall für Straßen in
// OSM). Position = Straßen-Centroid. PLZ/Ort: eigene addr-Tags (selten)
// oder das umschließende PLZ-Gebiet.
// v0.8.9: PLZ/Ort über MAHERHEIT der Straßenpunkte (plzForStreet),
// nicht nur über den Centroid. Kreuzt die Straße die PLZ-Grenze,
// liegt der Centroid auf der falschen Seite -> plz=null -> Straße
// unsichtbar für den Geocoder (Cölestin-August-Just-Straße-Fall).
// -> true, wenn verarbeitet.
function processHighwayWay(acc, o, plzPolys) {
  const tags = o.tags || {};
  if (o.type !== 'way' || !tags.highway || !tags.name || tags['addr:street'] || tags.building) return false;
  const pts = o.nodes || [];
  if (pts.length === 0) return false;
  const lat = pts.reduce((sum, p) => sum + p.lat, 0) / pts.length;
  const lon = pts.reduce((sum, p) => sum + p.lon, 0) / pts.length;
  let plz = tags['addr:postcode'] || null;
  let ort = tags['addr:city'] || tags['addr:place'] || null;
  if (!plz) {
    const found = plzForStreet(pts, plzPolys);
    plz = found.plz;
    ort = ort || found.ort;
  }
  acc.addStreet(tags.name, plz, ort, null, o.id, [{ lat, lon }]);
  return true;
}

function addressObjectsFromObjs(objs) {
  const acc = createStreetAccumulator();
  // PLZ-Grenzen für die Zuordnung der benannten Straßen-Ways.
  const waysById = new Map();
  for (const o of objs) if (o.type === 'way') waysById.set(String(o.id), o);
  const plzPolys = postalCodePolygons(objs, waysById);
  for (const o of objs) {
    if (processAddrStreetWay(acc, o)) continue;
    if (processAddrStreetNode(acc, o)) continue;
    processHighwayWay(acc, o, plzPolys);
  }
  return [...acc.streets.values()];
}

// Kompletter XML-String -> Straßen-Einträge. (Bestand, für Tests.)
function parseAddressObjects(xmlText) {
  const { parseOsmXml } = require('./parseOsmXml');
  return addressObjectsFromObjs(parseOsmXml(xmlText));
}

// Datei CHUNKWEISE lesen -> Straßen-Einträge, DREI-PASS-STREAMING
// (v1.0.0-rc10, OOM-Fix Folge): rc9 sammelte zwar keine objs mehr, hielt
// aber ALLE highway-Ways mit voller Geometrie in `deferredHighways` bis
// zum Ende von Pass 2 – bei 5 Bundesländern wuchs der V8-Heap monoton
// auf ~4 GB (crash.log 22.12.2026: 2.3 -> 4.0 GB in 10 Min.) und V8
// brach fatal ab ("Reached heap limit", keine uncaughtException, kein
// Log-Eintrag). Jetzt wird NICHTS mehr aufgeschoben:
//   Pass 1: nur PLZ-Grenz-Objekte (boundary=postal_code) + Member-Way-IDs.
//   Pass 2: nur die Geometrie der PLZ-Grenz-Ways (klein).
//   Danach: PLZ-Polygone bauen.
//   Pass 3: jede Straße SOFORT verarbeiten (addr:street-Ways/Nodes und
//           highway-Ways mit den fertigen Polygonen). Der Akkumulator
//           hält nur Straßen-Einträge (highway-Ways nur als Centroid),
//           nie die Geometrie aller Ways.
// -> Promise<Array> (gleiche Struktur wie parseAddressObjects).
// onPhase(phase): optionaler Callback für Phasen-Logs ('pass1'|'pass2'|'polys'|'pass3').
// onFlush(streets): optionaler Callback (v1.0.0-rc12) – sobald der
// Akkumulator FLUSH_AT Straßen erreicht, werden sie geliefert und der
// Akkumulator geleert (am Ende Rest-Flush). Dann wird die Gesamtzahl
// gelieferter Straßen zurückgegeben statt eines Arrays (kein
// Straßennetz im Heap – Pass 3 wuchs in rc10 auf ~4 GB).
async function parseAddressObjectsStream(xmlPath, { onPhase, onFlush } = {}) {
  const { parseOsmXmlStream } = require('./parseOsmXml');
  const phase = (p) => { if (onPhase) onPhase(p); };
  // Pass 1: PLZ-Grenz-Objekte (Relations + geschlossene Polygon-Ways).
  phase('pass1');
  const boundaryObjs = [];
  const memberWayIds = new Set();
  await parseOsmXmlStream(xmlPath, {
    keep: (o) => o.tags && o.tags.boundary === 'postal_code',
    // v1.0.0-rc11: Vor-Filter – nur Elemente mit boundary-Tag vollständig
    // parsen (sonst Voll-Parse der ganzen XML, Phase 1 dauerte 1,5 h).
    prefilter: (_tag, _open, raw) => raw.includes('k="boundary"'),
    onObj: (o) => {
      boundaryObjs.push(o);
      if (o.type === 'relation') {
        for (const m of (o.members || [])) if (m.type === 'way') memberWayIds.add(String(m.ref));
      }
    },
  });
  // Pass 2: nur die Geometrie der PLZ-Grenz-Ways (für die Polygone).
  phase('pass2');
  const memberWays = new Map(); // id -> nodes (nur PLZ-Grenz-Ways)
  await parseOsmXmlStream(xmlPath, {
    keep: (o) => o.type === 'way' && memberWayIds.has(String(o.id)),
    // v1.0.0-rc11: Vor-Filter – nur Ways mit bekannter ID vollständig
    // parsen (ID aus dem öffnenden Tag, ohne <nd>-Scan).
    prefilter: (tag, openingTag) => {
      if (tag !== 'way') return false;
      const m = /id="(\d+)"/.exec(openingTag);
      return !!m && memberWayIds.has(m[1]);
    },
    onObj: (o) => memberWays.set(String(o.id), o.nodes || []),
  });
  // PLZ-Polygone aus den Grenz-Objekten + gespeicherten Member-Ways.
  phase('polys');
  const polys = [];
  for (const o of boundaryObjs) {
    const poly = polyFromBoundaryObj(o, (id) => memberWays.get(id) || null);
    if (poly) polys.push(poly);
  }
  // Pass 3: sofort verarbeiten – keine Aufschiebung mehr.
  phase('pass3');
  const acc = createStreetAccumulator();
  const FLUSH_AT = 5000;
  let delivered = 0;
  const flush = () => {
    if (acc.streets.size === 0) return;
    const batch = [...acc.streets.values()];
    acc.streets.clear();
    delivered += batch.length;
    if (onFlush) onFlush(batch);
  };
  await parseOsmXmlStream(xmlPath, {
    // Geometrie-Nodes (nur Koordinaten, keine Adress-Tags) verwerfen –
    // ihre Koordinaten stehen inline an den <nd>-Elementen der Ways.
    keep: (o) => o.type === 'way' || (o.type === 'node' && o.tags && o.tags['addr:street']),
    // v1.0.0-rc11: Vor-Filter – Geometrie-Nodes ohne addr:street gar
    // nicht aufbauen (Millionen Nodes, nur Koordinaten).
    prefilter: (tag, _open, raw) => tag === 'way' || raw.includes('k="addr:street"'),
    onObj: (o) => {
      if (processAddrStreetWay(acc, o)) { /* verarbeitet */ }
      else if (processAddrStreetNode(acc, o)) { /* verarbeitet */ }
      else processHighwayWay(acc, o, polys);
      // v1.0.0-rc12: Akkumulator periodisch leeren (nur mit onFlush).
      if (onFlush && acc.streets.size >= FLUSH_AT) flush();
    },
  });
  if (onFlush) {
    flush();
    return delivered;
  }
  return [...acc.streets.values()];
}

module.exports = {
  downloadFile, downloadBundesland, downloadMany, mergePbfs,
  extractAddressObjects, parseAddressObjects, parseAddressObjectsStream,
  pbfBoundingBox,
  plzForPoint, plzForStreet, // v0.8.9: exportiert für Unit-Tests
  parseProxy, connectViaProxy, // v1.0.0-rc2: exportiert (Issue #1 + #2: auch für Kachel-Proxy im Main)
  DEFAULT_GEOFABRIK,
};
