'use strict';
// Unit-Tests für den OSM-Download (Geofabrik):
//   - Neue URL-Struktur {slug}/{slug}-latest.osm.pbf (alte leitet auf 404 um)
//   - Redirect-Following (301/302/307/308) – Geofabrik leitet -latest auf die
//     datierte Datei um (307). Ohne Redirect-Following bricht der Download ab.
//   - v1.0.0-rc2 (Issue #1): Proxy-Unterstützung (HTTP absolute-URI + HTTPS
//     CONNECT-Tunnel) + Fehler-Anreicherung (leere Netzwerk-Fehler-Message
//     -> lesbare Diagnose: Code, Ziel-URL, Redirects, TLS, Proxy).
// Läuft gegen einen lokalen HTTP-Server (kein Internet, kein Geofabrik).
const test = require('node:test');
const assert = require('node:assert');
const http = require('http');
const https = require('https');
const net = require('net');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execSync } = require('child_process');
const { downloadFile, downloadBundesland, downloadMany, parseProxy } = require('../../src/core/osm');

const PAYLOAD = Buffer.from('FAKE-PBF-DATEN-1234567890');

// Liefert die angefragten Pfade; Redirect-Kette ist konfigurierbar.
// v0.8.23: route.etag -> ETag-Header + 304, wenn If-None-Match passt
// (spiegelt Geofabrik: ETag + Last-Modified, bedingte Requests).
function makeServer(routes) {
  const seen = [];
  const server = http.createServer((req, res) => {
    seen.push(req.url);
    const route = routes[req.url];
    if (!route) { res.writeHead(404); return res.end('not found'); }
    if (route.redirect) {
      res.writeHead(route.status || 307, { Location: route.redirect });
      return res.end();
    }
    const body = route.body || PAYLOAD;
    const headers = { 'Content-Type': 'application/x-protobuf', 'Content-Length': body.length };
    if (route.etag) headers['ETag'] = route.etag;
    if (route.lastModified) headers['Last-Modified'] = route.lastModified;
    // 304 Not Modified: If-None-Match entspricht dem ETag.
    if (route.etag && req.headers['if-none-match'] === route.etag) {
      res.writeHead(304, { 'ETag': route.etag });
      return res.end();
    }
    res.writeHead(200, headers);
    res.end(body);
  });
  return { server, seen, listen: () => new Promise((r) => server.listen(0, '127.0.0.1', r)) };
}

let workDir = null;
test.before(() => { workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'osm-dl-')); });
test.after(() => { if (workDir) fs.rmSync(workDir, { recursive: true, force: true }); });

test('downloadBundesland nutzt die neue Geofabrik-Struktur {slug}/{slug}-latest.osm.pbf', async () => {
  const { server, seen, listen } = makeServer({
    '/thueringen/thueringen-latest.osm.pbf': { redirect: '/thueringen/thueringen-261126.osm.pbf', status: 307 },
    '/thueringen/thueringen-261126.osm.pbf': { body: PAYLOAD },
  });
  await listen();
  const port = server.address().port;
  const out = path.join(workDir, 'thueringen.osm.pbf');
  try {
    await downloadBundesland('thueringen', out, { baseUrl: `http://127.0.0.1:${port}` });
    // Die ANGEFROGTE URL muss die neue Struktur haben (nicht {slug}.osm.pbf).
    assert.strictEqual(seen[0], '/thueringen/thueringen-latest.osm.pbf',
      'erwartet neue Geofabrik-URL, bekommen: ' + seen[0]);
    // Der Redirect wurde gefolgt und die Datei korrekt gespeichert.
    assert.strictEqual(seen[1], '/thueringen/thueringen-261126.osm.pbf', 'Redirect gefolgt');
    assert.ok(fs.existsSync(out), 'Datei gespeichert');
    assert.strictEqual(fs.readFileSync(out).toString(), PAYLOAD.toString(), 'Inhalt korrekt');
  } finally { server.close(); }
});

test('downloadFile folgt Redirect-Ketten (301 -> 307 -> 200)', async () => {
  const { server, seen, listen } = makeServer({
    '/a': { redirect: '/b', status: 301 },
    '/b': { redirect: '/c', status: 307 },
    '/c': { body: PAYLOAD },
  });
  await listen();
  const port = server.address().port;
  const out = path.join(workDir, 'chain.osm.pbf');
  try {
    await downloadFile(`http://127.0.0.1:${port}/a`, out, {});
    assert.deepStrictEqual(seen, ['/a', '/b', '/c'], 'alle Redirects gefolgt');
    assert.strictEqual(fs.readFileSync(out).toString(), PAYLOAD.toString());
  } finally { server.close(); }
});

test('downloadFile: relative Location wird aufgelöst', async () => {
  const { server, seen, listen } = makeServer({
    '/x/file.osm.pbf': { redirect: 'file-261126.osm.pbf', status: 302 }, // relativ
    '/x/file-261126.osm.pbf': { body: PAYLOAD },
  });
  await listen();
  const port = server.address().port;
  const out = path.join(workDir, 'rel.osm.pbf');
  try {
    await downloadFile(`http://127.0.0.1:${port}/x/file.osm.pbf`, out, {});
    assert.deepStrictEqual(seen, ['/x/file.osm.pbf', '/x/file-261126.osm.pbf']);
    assert.strictEqual(fs.readFileSync(out).toString(), PAYLOAD.toString());
  } finally { server.close(); }
});

test('downloadFile: 404 wird als Fehler gemeldet (nicht stillschweigend)', async () => {
  const { server, listen } = makeServer({});
  await listen();
  const port = server.address().port;
  const out = path.join(workDir, 'missing.osm.pbf');
  try {
    await assert.rejects(
      () => downloadFile(`http://127.0.0.1:${port}/nicht-da.osm.pbf`, out, {}),
      /HTTP 404/
    );
    assert.ok(!fs.existsSync(out), 'keine Datei bei 404');
  } finally { server.close(); }
});

test('downloadFile: Redirect-Schleife wird abgebrochen', async () => {
  const { server, listen } = makeServer({
    '/loop': { redirect: '/loop', status: 307 },
  });
  await listen();
  const port = server.address().port;
  const out = path.join(workDir, 'loop.osm.pbf');
  try {
    await assert.rejects(
      () => downloadFile(`http://127.0.0.1:${port}/loop`, out, { maxRedirects: 3 }),
      /Zu viele Redirects/
    );
  } finally { server.close(); }
});

// v0.8.6: Ein Fehler beim Schreiben der .part-Datei (z. B. read-only
// Verzeichnis, volle Platte) muss als Promise-REJECT enden – NICHT als
// uncaught exception im Main-Prozess. Der Bug: fs.renameSync lief im
// file.close-Callback OHNE try/catch; wenn die .part-Datei fehlte, warf es
// synchron -> "A JavaScript error occurred in the main process" (crash).
test('downloadFile: Schreibfehler wird rejected (kein uncaught exception)', async () => {
  const { server, listen } = makeServer({
    '/ok': { body: PAYLOAD },
  });
  await listen();
  const port = server.address().port;
  // Read-only Verzeichnis: createWriteStream kann die .part-Datei nicht anlegen.
  const roDir = path.join(workDir, 'readonly');
  fs.mkdirSync(roDir, { recursive: true });
  fs.chmodSync(roDir, 0o555); // r-xr-xr-x
  const out = path.join(roDir, 'x.osm.pbf');
  try {
    await assert.rejects(
      () => downloadFile(`http://127.0.0.1:${port}/ok`, out, {}),
      (e) => {
        // Muss ein Fehler sein (EACCES/EPERM), und NICHT uncaught.
        assert.ok(e && e.code, 'Fehler mit Code, bekommen: ' + (e && e.message));
        return true;
      }
    );
    // Keine .part-Datei zurückgelassen.
    assert.ok(!fs.existsSync(out + '.part'), '.part aufgeräumt');
  } finally {
    fs.chmodSync(roDir, 0o755);
    server.close();
  }
});

// v0.8.23 (Punkt 10): ETag/Last-Modified-Skip. Nach dem ersten Download wird
// der ETag in <outPath>.etag gespeichert. Der zweite Download schickt
// If-None-Match; der Server antwortet 304 -> NICHTS wird geladen (skipped).
// Der ETag-Header wird über Redirects mitgenommen (Geofabrik: latest -> datiert).
test('downloadFile: ETag-Skip (304) über Redirect (v0.8.23)', async () => {
  const { server, seen, listen } = makeServer({
    '/bl/bl-latest.osm.pbf': { redirect: '/bl/bl-261211.osm.pbf', status: 307 },
    '/bl/bl-261211.osm.pbf': { body: PAYLOAD, etag: '"abc-123"' },
  });
  await listen();
  const port = server.address().port;
  const out = path.join(workDir, 'bl.osm.pbf');
  try {
    // 1) Erster Download: 200, ETag wird gespeichert.
    const r1 = await downloadFile(`http://127.0.0.1:${port}/bl/bl-latest.osm.pbf`, out, {});
    assert.strictEqual(r1.skipped, false, 'erster Download: kein Skip');
    assert.strictEqual(r1.etag, '"abc-123"', 'ETag zurückgeliefert');
    assert.ok(fs.existsSync(out + '.etag'), 'ETag-Sidecar gespeichert');
    assert.strictEqual(fs.readFileSync(out + '.etag', 'utf8').trim(), '"abc-123"', 'ETag-Inhalt');

    // 2) Zweiter Download: If-None-Match -> 304 -> skipped, Datei unverändert.
    const before = fs.readFileSync(out);
    const r2 = await downloadFile(`http://127.0.0.1:${port}/bl/bl-latest.osm.pbf`, out, {});
    assert.strictEqual(r2.skipped, true, 'zweiter Download: übersprungen (304)');
    assert.deepStrictEqual(fs.readFileSync(out), before, 'Datei unverändert');
    // Der If-None-Match-Header wurde geschickt (Server sah ihn, sonst kein 304).
    assert.strictEqual(seen.length, 4, '2× (latest + datiert) = 4 Requests');
  } finally {
    server.close();
    fs.rmSync(out, { force: true });
    fs.rmSync(out + '.etag', { force: true });
  }
});

// v0.8.23 (Punkt 10): Geänderte Datei (anderer ETag) wird NEU geladen.
test('downloadFile: geänderte Datei (neuer ETag) wird neu geladen (v0.8.23)', async () => {
  let etag = '"v1"';
  let body = Buffer.from('ALTEN-DATEN');
  // Dynamischer Server (ETag/Inhalt wechseln zwischen den Downloads).
  const dyn = http.createServer((req, res) => {
    const headers = { 'Content-Type': 'application/x-protobuf', 'ETag': etag };
    if (req.headers['if-none-match'] === etag) {
      res.writeHead(304, { 'ETag': etag });
      return res.end();
    }
    res.writeHead(200, headers);
    res.end(body);
  });
  await new Promise((r) => dyn.listen(0, '127.0.0.1', r));
  const port = dyn.address().port;
  const out = path.join(workDir, 'bl2.osm.pbf');
  try {
    const r1 = await downloadFile(`http://127.0.0.1:${port}/bl-261211.osm.pbf`, out, {});
    assert.strictEqual(r1.skipped, false);
    // Datei wird geÄNDERT (neuer ETag + neuer Inhalt).
    etag = '"v2"';
    body = Buffer.from('NEUE-DATEN');
    const r2 = await downloadFile(`http://127.0.0.1:${port}/bl-261211.osm.pbf`, out, {});
    assert.strictEqual(r2.skipped, false, 'geänderte Datei: NICHT übersprungen');
    assert.strictEqual(fs.readFileSync(out).toString(), 'NEUE-DATEN', 'neuer Inhalt geladen');
    assert.strictEqual(fs.readFileSync(out + '.etag', 'utf8').trim(), '"v2"', 'neuer ETag gespeichert');
  } finally {
    dyn.close();
    fs.rmSync(out, { force: true });
    fs.rmSync(out + '.etag', { force: true });
  }
});

// v0.8.23 (Punkt 10): downloadMany lädt mehrere Dateien PARALLELL (begrenzte
// Concurrency) und liefert aggregierten Fortschritt (overallPct, doneCount).
test('downloadMany: parallele Downloads + aggregierter Fortschritt (v0.8.23)', async () => {
  const { server, listen } = makeServer({
    '/a/a-261211.osm.pbf': { body: Buffer.from('AAA') },
    '/b/b-261211.osm.pbf': { body: Buffer.from('BBB') },
    '/c/c-261211.osm.pbf': { body: Buffer.from('CCC') },
  });
  await listen();
  const port = server.address().port;
  const items = ['a', 'b', 'c'].map((s) => ({
    slug: s,
    url: `http://127.0.0.1:${port}/${s}/${s}-261211.osm.pbf`,
    outPath: path.join(workDir, s + '.osm.pbf'),
  }));
  const progress = [];
  try {
    const results = await downloadMany(items, {
      concurrency: 3,
      onProgress: (p) => progress.push({ ...p }),
    });
    // Alle 3 Dateien geladen (Input-Reihenfolge).
    assert.strictEqual(results.length, 3);
    assert.deepStrictEqual(results.map((r) => r.slug), ['a', 'b', 'c']);
    for (const r of results) {
      assert.ok(fs.existsSync(r.path), r.slug + ' gespeichert');
      assert.strictEqual(r.skipped, false);
    }
    // Aggregierter Fortschritt: am Ende 100 % + 3/3 fertig.
    const last = progress[progress.length - 1];
    assert.strictEqual(last.overallPct, 100, 'overallPct 100: ' + JSON.stringify(last));
    assert.strictEqual(last.doneCount, 3, '3/3 fertig');
    assert.strictEqual(last.totalCount, 3);
    assert.strictEqual(last.total, 9, 'Gesamt-Bytes = 3×3');
    // Concurrency war begrenzt (<= 3) — hier: alle 3 parallel.
    assert.ok(progress.length >= 3, 'mehrere Fortschritt-Events: ' + progress.length);
  } finally {
    server.close();
    for (const s of ['a', 'b', 'c']) {
      fs.rmSync(path.join(workDir, s + '.osm.pbf'), { force: true });
      fs.rmSync(path.join(workDir, s + '.osm.pbf.etag'), { force: true });
    }
  }
});

// v0.8.23 (Punkt 10): downloadMany gibt einen Fehler weiter, wenn EINE Datei
// fehlschlägt (alle anderen werden fertig geladen, dann wird geworfen).
test('downloadMany: Fehler bei einer Datei wird gemeldet (v0.8.23)', async () => {
  const { server, listen } = makeServer({
    '/a/a-261211.osm.pbf': { body: Buffer.from('AAA') },
    '/b/b-261211.osm.pbf': { body: Buffer.from('BBB') },
    // /c fehlt -> 404.
  });
  await listen();
  const port = server.address().port;
  const items = ['a', 'b', 'c'].map((s) => ({
    slug: s,
    url: `http://127.0.0.1:${port}/${s}/${s}-261211.osm.pbf`,
    outPath: path.join(workDir, s + '.osm.pbf'),
  }));
  try {
    await assert.rejects(
      () => downloadMany(items, { concurrency: 3 }),
      (e) => e.message.includes('c: Download fehlgeschlagen: HTTP 404') && e.message.includes('1/3'),
    );
  } finally {
    server.close();
    for (const s of ['a', 'b', 'c']) {
      fs.rmSync(path.join(workDir, s + '.osm.pbf'), { force: true });
      fs.rmSync(path.join(workDir, s + '.osm.pbf.etag'), { force: true });
    }
  }
});

// ===========================================================================
// v1.0.0-rc2 (Issue #1): Proxy-Unterstützung + Fehler-Anreicherung
// ---------------------------------------------------------------------------
// Firewall-Port-Sperre: Der Download läuft durch einen HTTP-Proxy (nur der
// Proxy-Port ist frei). Zwei Mechanismen:
//   - HTTP: absolute-URI-Form (der Proxy holt die Datei).
//   - HTTPS: CONNECT-Tunnel (TLS END-TO-END durch den Tunnel).
// Zusätzlich: Netzwerk-Fehler werden ANREICHERT (leere Message bei
// Firewall-Block/TLS-Reset -> lesbare Diagnose: Code, Ziel-URL, Redirects,
// TLS, Proxy).
// ===========================================================================

// Mock-Proxy: behandelt CONNECT (HTTPS-Tunnel) UND absolute-URI-Form (HTTP).
// Liefert die Ziel-Datei, als wäre der Proxy ein transparenter Durchleiter.
function makeProxy() {
  const proxy = http.createServer((req, res) => {
    // absolute-URI-Form (HTTP-Proxy): req.url ist die komplette Ziel-URL.
    const u = new URL(req.url);
    const inner = http.request(
      { host: u.hostname, port: u.port, path: u.pathname + u.search, method: 'GET' },
      (ir) => { res.writeHead(ir.statusCode, ir.headers); ir.pipe(res); }
    );
    inner.on('error', () => { res.writeHead(502); res.end(); });
    inner.end();
  });
  proxy.on('connect', (req, clientSocket) => {
    const [host, port] = req.url.split(':');
    const serverSocket = net.connect(parseInt(port, 10), host, () => {
      clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      serverSocket.pipe(clientSocket);
      clientSocket.pipe(serverSocket);
    });
    serverSocket.on('error', () => clientSocket.destroy());
    clientSocket.on('error', () => serverSocket.destroy());
  });
  return proxy;
}

// Selbstsigniertes Zertifikat für den lokalen HTTPS-Zielserver (CONNECT-Test).
function makeSelfSignedCert() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'osm-dl-cert-'));
  execSync(
    `openssl req -x509 -newkey rsa:2048 -keyout ${dir}/key.pem -out ${dir}/cert.pem -days 1 -nodes -subj "/CN=localhost"`,
    { stdio: 'ignore' }
  );
  return {
    dir,
    key: fs.readFileSync(dir + '/key.pem'),
    cert: fs.readFileSync(dir + '/cert.pem'),
    cleanup: () => fs.rmSync(dir, { recursive: true, force: true }),
  };
}

test('parseProxy: http://host:port -> { host, port }', () => {
  assert.deepStrictEqual(parseProxy('http://myproxy:8080'), { host: 'myproxy', port: 8080 });
});

test('parseProxy: ohne Port -> Default 8080', () => {
  assert.strictEqual(parseProxy('http://myproxy').port, 8080);
});

test('parseProxy: user:pass -> Proxy-Authorization (Basic)', () => {
  const p = parseProxy('http://user:pass@myproxy:3128');
  assert.strictEqual(p.host, 'myproxy');
  assert.strictEqual(p.port, 3128);
  assert.ok(p.auth && p.auth.startsWith('Basic '), 'Auth-Header vorhanden');
});

test('parseProxy: ungültiges Protokoll wirft', () => {
  assert.throws(() => parseProxy('ftp://x'), /nur http\(s\)-Proxys/);
});

test('parseProxy: nicht-URL wirft', () => {
  assert.throws(() => parseProxy('nicht-eine-url'), /keine gültige URL/);
});

// v1.0.0-rc2 (Issue #1): HTTP-Download DURCH einen Proxy (absolute-URI-Form).
// Simuliert eine Firewall, die nur den Proxy-Port freigibt.
test('downloadFile: HTTP-Proxy (absolute-URI-Form) lädt die Datei (v1.0.0-rc2)', async () => {
  const target = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Length': PAYLOAD.length });
    res.end(PAYLOAD);
  });
  const proxy = makeProxy();
  await new Promise((r) => target.listen(0, '127.0.0.1', r));
  await new Promise((r) => proxy.listen(0, '127.0.0.1', r));
  const out = path.join(workDir, 'proxy-http.osm.pbf');
  try {
    await downloadFile(
      `http://127.0.0.1:${target.address().port}/file.osm.pbf`,
      out,
      { proxyUrl: `http://127.0.0.1:${proxy.address().port}` }
    );
    assert.ok(fs.existsSync(out), 'Datei gespeichert');
    assert.strictEqual(fs.readFileSync(out).toString(), PAYLOAD.toString(), 'Inhalt korrekt');
  } finally {
    target.close();
    proxy.close();
    fs.rmSync(out, { force: true });
    fs.rmSync(out + '.etag', { force: true });
  }
});

// v1.0.0-rc2 (Issue #1): HTTPS-Download DURCH einen Proxy (CONNECT-Tunnel).
// TLS läuft END-TO-END durch den Tunnel (Self-Signed-Cert -> rejectUnauthorized
// false, wie bei einem Corporate-Proxy mit eigenem Zertifikat).
test('downloadFile: HTTPS-Proxy (CONNECT-Tunnel) lädt die Datei (v1.0.0-rc2)', async () => {
  const cert = makeSelfSignedCert();
  const target = https.createServer({ key: cert.key, cert: cert.cert }, (req, res) => {
    res.writeHead(200, { 'Content-Length': PAYLOAD.length });
    res.end(PAYLOAD);
  });
  const proxy = makeProxy();
  await new Promise((r) => target.listen(0, '127.0.0.1', r));
  await new Promise((r) => proxy.listen(0, '127.0.0.1', r));
  const out = path.join(workDir, 'proxy-https.osm.pbf');
  try {
    await downloadFile(
      `https://localhost:${target.address().port}/file.osm.pbf`,
      out,
      { proxyUrl: `http://127.0.0.1:${proxy.address().port}`, rejectUnauthorized: false }
    );
    assert.ok(fs.existsSync(out), 'Datei gespeichert');
    assert.strictEqual(fs.readFileSync(out).toString(), PAYLOAD.toString(), 'Inhalt korrekt');
  } finally {
    target.close();
    proxy.close();
    cert.cleanup();
    fs.rmSync(out, { force: true });
    fs.rmSync(out + '.etag', { force: true });
  }
});

// v1.0.0-rc2 (Issue #1): downloadMany reicht proxyUrl an ALLE Downloads durch.
test('downloadMany: proxyUrl wird an alle Downloads durchgereicht (v1.0.0-rc2)', async () => {
  const target = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Length': PAYLOAD.length });
    res.end(PAYLOAD);
  });
  const proxy = makeProxy();
  await new Promise((r) => target.listen(0, '127.0.0.1', r));
  await new Promise((r) => proxy.listen(0, '127.0.0.1', r));
  const items = ['a', 'b'].map((s) => ({
    slug: s,
    url: `http://127.0.0.1:${target.address().port}/${s}.osm.pbf`,
    outPath: path.join(workDir, 'p-' + s + '.osm.pbf'),
  }));
  try {
    const results = await downloadMany(items, {
      concurrency: 2,
      proxyUrl: `http://127.0.0.1:${proxy.address().port}`,
    });
    assert.strictEqual(results.length, 2);
    for (const r of results) {
      assert.ok(fs.existsSync(r.path), r.slug + ' gespeichert');
      assert.strictEqual(fs.readFileSync(r.path).toString(), PAYLOAD.toString());
    }
  } finally {
    target.close();
    proxy.close();
    for (const s of ['a', 'b']) {
      fs.rmSync(path.join(workDir, 'p-' + s + '.osm.pbf'), { force: true });
      fs.rmSync(path.join(workDir, 'p-' + s + '.osm.pbf.etag'), { force: true });
    }
  }
});

// v1.0.0-rc2 (Issue #1): Netzwerk-Fehler werden ANREICHERT. Ein Server, der
// sofort den Socket zerstört (simuliert Firewall-Block/TLS-Reset), liefert ein
// rohes Fehler-Objekt (ECONNRESET, "socket hang up"). enrichError() baut daraus
// eine lesbare Diagnose (Code + Ziel-URL + Redirects + Proxy).
test('downloadFile: Netzwerk-Fehler wird angereichert (Code + Ziel-URL) (v1.0.0-rc2)', async () => {
  // Server, der jede Verbindung sofort zerstört (Firewall-Block-Simulation).
  const blocker = net.createServer((sock) => sock.destroy());
  await new Promise((r) => blocker.listen(0, '127.0.0.1', r));
  const out = path.join(workDir, 'err.osm.pbf');
  try {
    await assert.rejects(
      () => downloadFile(`http://127.0.0.1:${blocker.address().port}/file.osm.pbf`, out, {}),
      (e) => {
        // Die ANGEREICHERTE Diagnose muss enthalten:
        assert.ok(e.message.includes('Ziel:'), 'Ziel-URL in der Diagnose: ' + e.message);
        assert.ok(e.message.includes('http://127.0.0.1:' + blocker.address().port), 'konkrete Ziel-URL');
        assert.ok(e.code, 'Fehler-Code erhalten: ' + e.code);
        assert.ok(e.message.length > 0, 'Meldung nicht leer');
        return true;
      }
    );
  } finally {
    blocker.close();
    fs.rmSync(out, { force: true });
    fs.rmSync(out + '.part', { force: true });
  }
});

// v1.0.0-rc2 (Issue #1): Ungültige Proxy-URL wird sofort abgelehnt (klare
// Fehlermeldung statt stiller Fehlfunktion).
test('downloadFile: ungültige Proxy-URL wird abgelehnt (v1.0.0-rc2)', async () => {
  const out = path.join(workDir, 'badproxy.osm.pbf');
  try {
    await assert.rejects(
      () => downloadFile('http://127.0.0.1:1/file.osm.pbf', out, { proxyUrl: 'ftp://ungültig' }),
      /Ungültige Proxy-URL/
    );
  } finally {
    fs.rmSync(out, { force: true });
    fs.rmSync(out + '.part', { force: true });
  }
});

