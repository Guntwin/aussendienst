'use strict';
// GraphHopper-Wrapper (11.x): erzeugt die YAML-Config, startet den lokalen
// Service, importiert OSM-Daten, berechnet Routen und Matrizen.
// Reines Node.js (HTTP + Child Process).
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const net = require('net');

const DEFAULT_PORT = 8989;

// v1.0.0-rc8 (Issue #7, Folge): Heap-Größe an den Systemspeicher anpassen.
// Bisher hartcodiert (Import 10g, Server 6g) – auf Maschinen mit wenig RAM
// tötet der OS-OOM-Killer dann den Electron-Hauptprozess ("Programm ist
// einfach weg", Neustart läuft, weil der Graph schon importiert ist).
// -> maxGB = Obergrenze, fraction = Anteil des Gesamtspeichers. Minimum 2g.
function safeHeap(maxGB, fraction) {
  const totalGB = os.totalmem() / 1073741824;
  const gb = Math.max(2, Math.min(maxGB, Math.floor(totalGB * fraction)));
  return gb + 'g';
}

// Standard-Pkw-Custom-Model (aus GraphHopper core/custom_models/car.json).
const CAR_MODEL = {
  distance_influence: 90,
  priority: [{ if: '!car_access', multiply_by: '0' }],
  speed: [{ if: 'true', limit_to: 'car_average_speed' }],
};

// Schreibt config.yml + car_model.json in configDir.
// -> { configPath, modelPath }
function writeConfig(configDir, { osmFile, graphLocation, port = DEFAULT_PORT, adminPort = 8990 }) {
  fs.mkdirSync(configDir, { recursive: true });
  const modelPath = path.join(configDir, 'car_model.json');
  fs.writeFileSync(modelPath, JSON.stringify(CAR_MODEL, null, 2));
  const config = [
    'graphhopper:',
    `  datareader.file: ${osmFile}`,
    `  graph.location: ${graphLocation}`,
    '  profiles:',
    '    - name: car',
    '      custom_model_files: [car_model.json]',
    '  profiles_ch:',
    '    - profile: car',
    '  graph.encoded_values: car_access|block_private=false, car_average_speed, road_access',
    '  import.osm.ignored_highways: footway,construction,cycleway,path,steps',
    '  graph.dataaccess.default_type: RAM_STORE',
    'server:',
    '  application_connectors:',
    '    - type: http',
    `      port: ${port}`,
    '      bind_host: 127.0.0.1',
    '      max_request_header_size: 50k',
    '  request_log:',
    '      appenders: []',
    '  admin_connectors:',
    '    - type: http',
    `      port: ${adminPort}`,
    '      bind_host: 127.0.0.1',
    '',
  ].join('\n');
  const configPath = path.join(configDir, 'config.yml');
  fs.writeFileSync(configPath, config);
  return { configPath, modelPath };
}

function httpJson(method, url, body, timeoutMs = 30000) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const data = body ? JSON.stringify(body) : null;
    const req = http.request({
      hostname: u.hostname, port: u.port, path: u.pathname + u.search,
      method,
      headers: {
        'Content-Type': 'application/json',
        ...(data ? { 'Content-Length': Buffer.byteLength(data) } : {}),
      },
      timeout: timeoutMs,
    }, (res) => {
      let buf = '';
      res.on('data', (c) => (buf += c));
      res.on('end', () => {
        try { resolve({ status: res.statusCode, json: JSON.parse(buf) }); }
        catch (e) { resolve({ status: res.statusCode, text: buf }); }
      });
    });
    req.on('timeout', () => { req.destroy(new Error('timeout')); });
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}

async function waitReady(port, timeoutMs = 60000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const r = await httpJson('GET', `http://127.0.0.1:${port}/health`, null, 2000);
      if (r.status === 200) return true;
    } catch { /* noch nicht bereit */ }
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(`GraphHopper nicht bereit nach ${timeoutMs} ms`);
}

// v0.8.15: Ist auf dem Port JETZT eine TCP-Verbindung möglich? (Schnelle
// Prüfung, ohne HTTP.) Wichtig für den Orphan-Fall: Ein GraphHopper-Prozess
// aus einer früheren App-Session (Crash/Neustart) kann weiterlaufen und den
// Port besetzen – dann würde startServer() ihn fälschlich als "bereits
// laufend" akzeptieren und den NEUEN Graph nie laden.
function portInUse(port, timeoutMs = 1000) {
  return new Promise((resolve) => {
    const sock = net.connect({ host: '127.0.0.1', port });
    const done = (ok) => { try { sock.destroy(); } catch { } resolve(ok); };
    sock.setTimeout(timeoutMs);
    sock.once('connect', () => done(true));
    sock.once('timeout', () => done(false));
    sock.once('error', () => done(false));
  });
}

// v0.8.15: Prozess(e), die den Port besetzen, beenden (best-effort).
// Windows: netstat -ano | findstr :PORT -> PID, dann taskkill /F /PID.
// Linux/macOS: fuser -k PORT/tcp. Bestehende App-Prozesse (ghChild) werden
// von stopRouting() behandelt – hier geht es um ORPHANS (andere Session).
// -> { killed: boolean, detail: string }
function killPort(port) {
  const isWin = process.platform === 'win32';
  try {
    if (isWin) {
      const { execSync } = require('child_process');
      const out = execSync(`netstat -ano | findstr "LISTENING" | findstr ":${port} "`,
        { encoding: 'utf8', windowsHide: true }).trim().split(/\r?\n/);
      const pids = new Set();
      for (const line of out) {
        const m = line.trim().split(/\s+/);
        if (m.length >= 5 && m[1].endsWith(':' + port) && m[3] === 'LISTENING') pids.add(m[4]);
      }
      for (const pid of pids) {
        try { execSync(`taskkill /F /PID ${pid}`, { windowsHide: true }); } catch { }
      }
      return { killed: pids.size > 0, detail: pids.size ? 'PID(s) ' + [...pids].join(', ') : 'kein Prozess gefunden' };
    }
    const { execSync } = require('child_process');
    execSync(`fuser -k ${port}/tcp`, { stdio: 'ignore' });
    return { killed: true, detail: 'fuser -k' };
  } catch {
    return { killed: false, detail: 'kein Prozess gefunden (oder kein Recht)' };
  }
}

// Startet den GraphHopper-Server (wenn nicht schon läuft).
// configDir: Verzeichnis mit config.yml (siehe writeConfig).
function startServer({ jarPath, javaPath, configDir, port = DEFAULT_PORT, heap = '4g' }) {
  return new Promise(async (resolve, reject) => {
    try { await waitReady(port, 3000); resolve({ alreadyRunning: true, port }); return; }
    catch { /* muss gestartet werden */ }
    const configPath = path.join(configDir, 'config.yml');
    const child = spawn(javaPath, [
      '-Xmx' + heap, '-jar', jarPath, 'server', configPath,
    ], { cwd: configDir, stdio: ['ignore', 'pipe', 'pipe'] });
    // v1.0.0-rc10: Output nur als Schwanz behalten (max. 64 KB) – der
    // Server läuft stundenlang, unbegrenztes Akkumulieren leckt Heap.
    let out = '';
    const tail = (d) => { out += d; if (out.length > 131072) out = out.slice(-65536); };
    child.stdout.on('data', tail);
    child.stderr.on('data', tail);
    child.on('error', reject);
    setTimeout(() => {
      if (child.exitCode === null) {
        waitReady(port, 90000).then(() => resolve({ child, port, alreadyRunning: false }))
          .catch((e) => { child.kill(); reject(new Error('GraphHopper-Start fehlgeschlagen: ' + out.slice(-2000))); });
      } else {
        reject(new Error('GraphHopper beendet sich sofort: ' + out.slice(-2000)));
      }
    }, 1000);
  });
}

// Importiert OSM-PBF in den Graph (neu oder inkrementell).
// configDir: Verzeichnis mit config.yml (siehe writeConfig).
function importGraph({ jarPath, javaPath, configDir, heap = '8g' }) {
  return new Promise((resolve, reject) => {
    const configPath = path.join(configDir, 'config.yml');
    const child = spawn(javaPath, [
      '-Xmx' + heap, '-jar', jarPath, 'import', configPath,
    ], { cwd: configDir, stdio: ['ignore', 'pipe', 'pipe'] });
    // v1.0.0-rc10: Output nur als Schwanz behalten (max. 64 KB).
    let out = '';
    const tail = (d) => { out += d; if (out.length > 131072) out = out.slice(-65536); };
    child.stdout.on('data', tail);
    child.stderr.on('data', tail);
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) resolve({ ok: true, log: out });
      else reject(new Error('GraphHopper-Import fehlgeschlagen (code ' + code + '): ' + out.slice(-3000)));
    });
  });
}

// Route zwischen zwei Punkten. -> { distance (m), time (s), points [[lat,lon],...] }
async function route(port, from, to, profile = 'car') {
  const r = await httpJson('GET',
    `http://127.0.0.1:${port}/route?profile=${profile}` +
    `&point=${from.lat},${from.lon}&point=${to.lat},${to.lon}` +
    `&instructions=false&points_encoded=false`);
  if (r.status !== 200 || r.json.error) {
    throw new Error('Route fehlgeschlagen: ' + (r.json.error || r.text || r.status));
  }
  const p = r.json.paths[0];
  const pts = p.points;
  let points;
  if (Array.isArray(pts)) {
    points = pts;
  } else if (pts && pts.type === 'LineString') {
    // GeoJSON: [[lon, lat], ...] -> [[lat, lon], ...]
    points = pts.coordinates.map((c) => [c[1], c[0]]);
  } else if (pts && pts.lat) {
    points = pts.lat.map((v, i) => [v, pts.lon[i]]);
  } else {
    points = [];
  }
  // v0.8.12: GraphHopper liefert `time` in MILLISEkunden. Der Rest der App
  // (Renderer, Matrix-Cache, CSV-Export) erwartet SEKUNDEN. Ohne diese
  // Umrechnung waren alle Fahrzeiten um den Faktor 1000 zu hoch
  // (z. B. 58,5 km -> "37443 min" statt 37 min).
  return { distance: p.distance, time: p.time / 1000, points };
}

// Matrix: N origins × M destinations über parallele /route-Requests.
// (Das self-hosted graphhopper-web.jar hat keinen /matrix-Endpoint;
//  /route pro Paar ist exakt und mit CH-Routing schnell.)
// v0.8.23: Concurrency 10 -> 24. Der GraphHopper-Server ist multi-threaded
// (CH-Routing ist pro Request CPU-begrenzt, aber parallel abarbeitbar);
// 10 parallele Requests ließen die CPU-Threads auf dem Server brachliegen.
// 24 ist ein guter Kompromiss (lokal 127.0.0.1, kein Netzwerk-Overhead).
// fromPoints/toPoints: [{lat, lon}]
// -> { distances: number[][], times: number[][] } (m, s); null = nicht erreichbar
async function matrix(port, fromPoints, toPoints, profile = 'car', { concurrency = 24 } = {}) {
  const distances = [];
  const times = [];
  for (let i = 0; i < fromPoints.length; i++) {
    const from = fromPoints[i];
    const rowD = new Array(toPoints.length).fill(null);
    const rowT = new Array(toPoints.length).fill(null);
    for (let start = 0; start < toPoints.length; start += concurrency) {
      const batch = toPoints.slice(start, start + concurrency);
      const results = await Promise.all(batch.map(async (to, k) => {
        try {
          const r = await route(port, from, to, profile);
          return { k, d: r.distance, t: r.time };
        } catch {
          return { k, d: null, t: null };
        }
      }));
      for (const res of results) {
        rowD[start + res.k] = res.d;
        rowT[start + res.k] = res.t;
      }
    }
    distances.push(rowD);
    times.push(rowT);
  }
  return { distances, times };
}

// Fan-out: eine Quelle → viele Ziele, parallel (Batches à `concurrency`).
// -> [{ distance, time, points } | null][] in Ziel-Reihenfolge (null = Fehler).
// Im Gegensatz zu matrix() liefert das die vollständigen Routen (inkl. Punkte),
// damit der Renderer die Polyline zeichnen kann.
async function routesFrom(port, from, toPoints, profile = 'car', { concurrency = 10 } = {}) {
  const out = new Array(toPoints.length).fill(null);
  for (let start = 0; start < toPoints.length; start += concurrency) {
    const batch = toPoints.slice(start, start + concurrency);
    const results = await Promise.all(batch.map(async (to, k) => {
      try {
        const r = await route(port, from, to, profile);
        return { k, r };
      } catch {
        return { k, r: null };
      }
    }));
    for (const { k, r } of results) out[start + k] = r;
  }
  return out;
}

module.exports = {
  writeConfig, startServer, importGraph, route, matrix, routesFrom, waitReady,
  portInUse, killPort, DEFAULT_PORT, safeHeap,
};
