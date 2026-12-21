'use strict';
// Unit-Tests für das Crash-Logging (v0.8.10).
//
// Nutzer-Report 04.12.2026: >1-h-Geocoding-Lauf, Programm "einfach weg"
// ohne jede Fehlermeldung. Diese Tests prüfen, dass die Handler in
// data/crash.log schreiben:
//   - init: INIT-Zeile (idempotent, genau eine)
//   - onUncaughtException: Stack + Memory + exit(1)
//   - onUnhandledRejection: nur loggen, KEIN exit
//   - onExit: Marker nur bei code !== 0
//   - onSignal: Marker + exit (130/143)
//   - watchMemory: MEM-Zeilen + stop() mit "(fertig)"-Zeile
//
// Die Handler-Logik wird direkt aufgerufen (nicht per process.emit, der
// auch den Node-Test-Runner triggern würde). process.exit wird gestubbt,
// damit der Test-Prozess nicht wirklich endet.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crashlog = require('../../src/core/crashlog');

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'crashlog-test-'));
const crashLog = path.join(dataDir, 'crash.log');

function readCrash() {
  try { return fs.readFileSync(crashLog, 'utf8'); } catch { return ''; }
}

// process.exit stubben (Test-Prozess darf nicht wirklich enden).
let exitCode = null;
const realExit = process.exit;
process.exit = (code) => { exitCode = code; };

test('init: schreibt INIT-Zeile nach crash.log (idempotent)', () => {
  crashlog.init(dataDir);
  crashlog.init(dataDir); // 2. Aufruf: no-op (Handler nicht doppelt)
  const log = readCrash();
  const inits = (log.match(/CRASH-LOGGER INIT/g) || []).length;
  assert.strictEqual(inits, 1, 'genau eine INIT-Zeile erwartet: ' + log);
  assert.match(log, /pid=\d+/);
  assert.match(log, /Memory: RSS=\d+MB/);
});

test('onUncaughtException: loggt Stack + Memory und ruft exit(1) auf', () => {
  exitCode = null;
  crashlog.onUncaughtException(new Error('Test-Crash'));
  assert.strictEqual(exitCode, 1, 'exit(1) erwartet');
  const log = readCrash();
  assert.match(log, /UNCAUGHT EXCEPTION: Error: Test-Crash/);
  assert.match(log, /Memory: RSS=\d+MB heap=\d+\/\d+MB/);
  assert.match(log, /Process: pid=\d+ platform=\S+ node=\S+/);
});

test('onUnhandledRejection: loggt, aber ruft KEIN exit auf', () => {
  exitCode = null;
  crashlog.onUnhandledRejection(new Error('Test-Rejection'));
  assert.strictEqual(exitCode, null, 'kein exit bei unhandledRejection');
  assert.match(readCrash(), /UNHANDLED REJECTION: Error: Test-Rejection/);
});

test('onExit: Marker nur bei code !== 0', () => {
  const before = readCrash();
  crashlog.onExit(0);
  assert.strictEqual(readCrash(), before, 'sauberer Exit (0) -> kein Marker');
  crashlog.onExit(1);
  assert.match(readCrash(), /PROCESS EXIT code=1 Memory: RSS=\d+MB/);
});

test('onSignal SIGINT: Marker + exit(130)', () => {
  exitCode = null;
  crashlog.onSignal('SIGINT');
  assert.strictEqual(exitCode, 130);
  assert.match(readCrash(), /SIGNAL SIGINT empfangen\. Memory: RSS=\d+MB/);
});

test('onSignal SIGTERM: Marker + exit(143)', () => {
  exitCode = null;
  crashlog.onSignal('SIGTERM');
  assert.strictEqual(exitCode, 143);
  assert.match(readCrash(), /SIGNAL SIGTERM empfangen\. Memory: RSS=\d+MB/);
});

test('watchMemory: schreibt MEM-Zeilen, stop() beendet + "(fertig)"', async () => {
  const w = crashlog.watchMemory('Test-Op', { intervalMs: 25 });
  // ~120 ms warten -> mindestens 1–2 Intervall-Schläge.
  await new Promise((r) => setTimeout(r, 120));
  w.stop();
  const log = readCrash();
  assert.match(log, /MEM Test-Op: RSS=\d+MB/, 'mindestens eine MEM-Zeile');
  assert.match(log, /MEM Test-Op \(fertig\): RSS=\d+MB/, 'Fertig-Zeile nach stop()');
  // Nach stop() keine weiteren MEM-Zeilen mehr (Intervall geklärt).
  const after = readCrash();
  await new Promise((r) => setTimeout(r, 80));
  assert.strictEqual(readCrash(), after, 'nach stop() keine neuen MEM-Zeilen');
});

test('memInfo: liefert plausible Werte', () => {
  const m = crashlog.memInfo();
  assert.ok(m.rssMB > 0, 'RSS > 0');
  assert.ok(m.heapUsedMB > 0, 'heapUsed > 0');
  assert.ok(m.heapTotalMB >= m.heapUsedMB, 'heapTotal >= heapUsed');
  assert.ok(m.sysTotalMB > 0, 'sysTotal > 0');
  assert.ok(m.sysFreeMB >= 0, 'sysFree >= 0');
});

test.after(() => {
  process.exit = realExit;
  fs.rmSync(dataDir, { recursive: true, force: true });
});
