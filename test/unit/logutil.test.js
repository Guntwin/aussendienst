'use strict';
// v0.8.9: Log-Dateien auf max. 5 MB begrenzen (aktuellste Einträge behalten).
// appendLog/trimToMaxBytes sind best-effort (kein Crash) und kürzen die Datei
// auf die letzten maxBytes AM ZEILENANFANG (keine halbe Zeile am Anfang).
const test = require('node:test');
const assert = require('node:assert');
const os = require('os');
const fs = require('fs');
const path = require('path');
const { appendLog, trimToMaxBytes, DEFAULT_MAX_BYTES } = require('../../src/core/logutil');

function tmpFile() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'logutil-')) + '/log.txt';
}

test('DEFAULT_MAX_BYTES ist 5 MB', () => {
  assert.strictEqual(DEFAULT_MAX_BYTES, 5 * 1024 * 1024);
});

test('appendLog: kleine Datei bleibt unverändert (< maxBytes)', () => {
  const f = tmpFile();
  for (let i = 0; i < 10; i++) appendLog(f, 'Zeile ' + i + '\n', 1024);
  const content = fs.readFileSync(f, 'utf8');
  assert.ok(content.includes('Zeile 0\n'), 'älteste Zeile erhalten');
  assert.ok(content.includes('Zeile 9\n'), 'neueste Zeile erhalten');
  assert.strictEqual(trimToMaxBytes(f, 1024), false, 'keine Kürzung nötig');
});

test('appendLog: Datei > maxBytes wird gekürzt, AKTUELLSTE Einträge bleiben', () => {
  const f = tmpFile();
  // Jede Zeile ~1 KB, 100 Zeilen = ~100 KB. maxBytes = 10 KB -> ~10 letzte Zeilen.
  const line = 'x'.repeat(1000) + '\n'; // 1001 Bytes
  for (let i = 0; i < 100; i++) appendLog(f, line, 10 * 1024);
  const st = fs.statSync(f);
  assert.ok(st.size <= 10 * 1024 + 1024, 'Datei unter Limit (+1 Zeile Toleranz): ' + st.size);
  const content = fs.readFileSync(f, 'utf8');
  // Die Datei beginnt mit einer KOMPLETTEN Zeile (keine halbe Zeile am Anfang).
  assert.ok(content.startsWith('x'), 'Beginnt mit Zeileninhalt');
  const lines = content.split('\n').filter((l) => l.length > 0);
  assert.ok(lines.length >= 8 && lines.length <= 12, '~10 Zeilen übrig: ' + lines.length);
  // Jede Zeile ist intakt (keine abgeschnittene Zeile).
  for (const l of lines) assert.strictEqual(l.length, 1000, 'Zeile intakt: ' + l.length);
});

test('trimToMaxBytes: kürzt am Zeilenanfang (keine halbe Zeile)', () => {
  const f = tmpFile();
  // 30 Zeilen à exakt 100 Bytes = 3000 Bytes. maxBytes = 1050 -> Offset 1950,
  // nächster Zeilenanfang bei 2000 -> behalten werden die letzten 10 Zeilen.
  for (let i = 0; i < 30; i++) fs.appendFileSync(f, 'Z' + String(i).padStart(2, '0') + '-'.repeat(96) + '\n');
  assert.strictEqual(fs.statSync(f).size, 3000);
  const trimmed = trimToMaxBytes(f, 1050);
  assert.strictEqual(trimmed, true, 'wurde gekürzt');
  const content = fs.readFileSync(f, 'utf8');
  assert.ok(content.startsWith('Z20-'), 'beginnt mit kompletter Zeile Z20: ' + content.slice(0, 10));
  assert.ok(content.includes('Z29-'), 'neueste Zeile erhalten');
  assert.ok(!content.includes('Z19-'), 'ältere Zeilen verworfen');
  const lines = content.split('\n').filter((l) => l.length > 0);
  assert.strictEqual(lines.length, 10, '10 Zeilen übrig: ' + lines.length);
});

test('trimToMaxBytes: Datei <= maxBytes bleibt unverändert', () => {
  const f = tmpFile();
  fs.writeFileSync(f, 'klein\n');
  assert.strictEqual(trimToMaxBytes(f, 1024), false, 'keine Kürzung');
  assert.strictEqual(fs.readFileSync(f, 'utf8'), 'klein\n');
});

test('trimToMaxBytes: fehlende Datei -> false (kein Throw)', () => {
  assert.strictEqual(trimToMaxBytes('/tmp/opencode/nicht-da-' + Date.now() + '.log', 1024), false);
});

test('appendLog: fehlerhafter Pfad -> kein Throw (best-effort)', () => {
  // Muss NICHT werfen – das Datei-Log darf den Main-Prozess nicht crashen.
  assert.doesNotThrow(() => appendLog('/nonexistent-dir-xyz/log.txt', 'zeile\n'));
});
