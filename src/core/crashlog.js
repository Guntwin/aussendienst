'use strict';
// Crash-Logging: fängt Prozess-Abstürze des Main-Prozesses ab und schreibt
// sie in eine Log-Datei (data/crash.log), damit der Nutzer sie bei Problemen
// einfach schicken kann.
//
// Nutzer-Report 04.12.2026: Während eines >1-h-Geocoding-Laufs stürzte das
// Programm ab – OHNE jegliche Fehlermeldung, "das Programm war einfach weg".
// Ohne diese Handler stirbt der Main-Prozess bei
//   - uncaughtException (z. B. "JavaScript heap out of memory" bei OOM),
//   - unhandledRejection,
//   - nativen Crash (z. B. better-sqlite3 Segfault) oder
//   - OS-OOM-Kill (SIGKILL)
// still oder nur mit einer stderr-Zeile, die der Nutzer nie sieht.
//
// Strategie:
//   1) Prozess-Handler loggen jeden Abbruch (Exception, Rejection, Signal,
//      Exit) mit Stack + Speicher-Status in crash.log.
//   2) watchMemory() loggt während LANGER Operationen (Geocoding-Index,
//      Master-Merge) alle 30 s den Speicher. So sieht man im Log, ob der
//      Speicher während des Laufs stieg (-> OOM-Verdacht) oder stabil blieb
//      (-> anderes Problem, z. B. nativer Crash). Bei einem nativen Crash /
//      OOM-Kill feuern die Handler NICHT – der letzte Memory-Eintrag + das
//      FEHLEN eines "PROCESS EXIT"-Markers ist dann der Beleg für einen
//      harten Crash.
//
// Reines Node.js, kein Electron -> headless testbar.
const fs = require('fs');
const path = require('path');
const os = require('os');
const logutil = require('./logutil');

let crashLogPath = null;
let initialized = false;

// Speicher-Status (MB): Prozess-RSS, V8-Heap, extern, System frei/gesamt.
function memInfo() {
  const m = process.memoryUsage();
  return {
    rssMB: Math.round(m.rss / 1048576),
    heapUsedMB: Math.round(m.heapUsed / 1048576),
    heapTotalMB: Math.round(m.heapTotal / 1048576),
    extMB: Math.round(m.external / 1048576),
    sysFreeMB: Math.round(os.freemem() / 1048576),
    sysTotalMB: Math.round(os.totalmem() / 1048576),
  };
}

function fmtMem(m) {
  return 'RSS=' + m.rssMB + 'MB heap=' + m.heapUsedMB + '/' + m.heapTotalMB +
    'MB ext=' + m.extMB + 'MB sysFree=' + m.sysFreeMB + 'MB/sysTotal=' + m.sysTotalMB + 'MB';
}

// Synchron in crash.log schreiben (best-effort, kein Throw). Synchron, damit
// es auch im 'exit'-Handler (nur Sync erlaubt) und vor process.exit() läuft.
function writeCrash(line) {
  if (!crashLogPath) return;
  logutil.appendLog(crashLogPath, '[' + new Date().toISOString() + '] ' + line + '\n');
}

// --- Handler-Logik (exportiert, damit sie headless testbar ist) -------------
// Die Funktionen unten sind die eigentliche Logik; init() hängt sie als
// Prozess-Listener dran. Im Test werden sie direkt aufgerufen (ohne
// process.emit, der auch den Test-Runner triggern würde).

// Uncaught Exception (z. B. JS-Fehler im Main, "JavaScript heap out of
// memory" bei OOM): Loggen + exit(1). Der 'exit'-Handler schreibt danach
// den Abschluss-Marker.
function onUncaughtException(err) {
  const m = memInfo();
  writeCrash('UNCAUGHT EXCEPTION: ' + (err && err.stack ? err.stack : String(err)));
  writeCrash('  Memory: ' + fmtMem(m));
  writeCrash('  Process: pid=' + process.pid + ' platform=' + process.platform +
    ' node=' + process.version + ' argv=' + JSON.stringify(process.argv));
  process.exit(1);
}

// Unhandled Rejection (Promise-Fehler ohne catch): Loggen, ABER nicht
// beenden (best-effort). Der aufrufende IPC-Handler bekommt die Rejection
// und zeigt dem Nutzer den Fehler; der Prozess läuft weiter.
function onUnhandledRejection(reason) {
  const m = memInfo();
  const msg = reason && reason.stack ? reason.stack : String(reason);
  writeCrash('UNHANDLED REJECTION: ' + msg);
  writeCrash('  Memory: ' + fmtMem(m));
}

// Exit bei ABNORMALER Beendigung (code !== 0): Abschluss-Marker. Bei
// normalem Exit (code 0) wird nichts geschrieben (crash.log bleibt auf
// echte Probleme beschränkt).
function onExit(code) {
  if (code === 0) return;
  const m = memInfo();
  writeCrash('PROCESS EXIT code=' + code + ' Memory: ' + fmtMem(m));
}

// SIGTERM/SIGINT (OS-Beendigung, z. B. OOM-Killer, manuelles Beenden):
// Marker schreiben + beenden.
function onSignal(sig) {
  const m = memInfo();
  writeCrash('SIGNAL ' + sig + ' empfangen. Memory: ' + fmtMem(m));
  process.exit(sig === 'SIGINT' ? 130 : 143);
}

// Initialisiert die Crash-Handler. `dataDir` = Verzeichnis für crash.log.
// Idempotent (nur einmal wirksam).
function init(dataDir) {
  if (initialized) return;
  initialized = true;
  crashLogPath = path.join(dataDir, 'crash.log');
  try { fs.mkdirSync(dataDir, { recursive: true }); } catch { /* best-effort */ }

  process.on('uncaughtException', onUncaughtException);
  process.on('unhandledRejection', onUnhandledRejection);
  process.on('exit', onExit);
  process.on('SIGTERM', () => onSignal('SIGTERM'));
  process.on('SIGINT', () => onSignal('SIGINT'));

  const m = memInfo();
  writeCrash('CRASH-LOGGER INIT pid=' + process.pid + ' platform=' + process.platform +
    ' node=' + process.version + ' Memory: ' + fmtMem(m));
}

// Periodisches Memory-Logging während langer Operationen (z. B. Geocoding-
// Index-Bau, Master-Merge). Damit sieht man im Log, ob der Speicher während
// des Laufs stieg (-> OOM-Verdacht) oder stabil blieb (-> anderes Problem).
// `label` = Name der Operation (z. B. "Geocoding-Index").
// -> { stop() } (stop() aufrufen, wenn die Operation fertig ist).
function watchMemory(label, { intervalMs = 30000 } = {}) {
  const timer = setInterval(() => {
    const m = memInfo();
    writeCrash('MEM ' + label + ': ' + fmtMem(m));
  }, intervalMs);
  if (timer.unref) timer.unref(); // Prozess-Beenden nicht blockieren.
  return {
    stop() {
      clearInterval(timer);
      const m = memInfo();
      writeCrash('MEM ' + label + ' (fertig): ' + fmtMem(m));
    },
  };
}

module.exports = {
  init,
  watchMemory,
  memInfo,
  // Handler-Logik (für Unit-Tests ohne process.emit).
  onUncaughtException,
  onUnhandledRejection,
  onExit,
  onSignal,
};
