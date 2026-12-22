'use strict';
// Log-Datei-Verwaltung: Anhängen mit Größen-Begrenzung (Rotation).
//
// v0.8.9: Alle Log-Dateien (data/geocode.log, data/diag.log) dürfen maximal
// 5 MB groß werden. Bei Überschreitung wird die Datei auf die letzten ~5 MB
// gekürzt, sodass die AKTUELLSTEN Einträge bleiben (die ältesten werden
// verworfen). Die Kürzung erfolgt am Zeilenanfang (keine halbe Zeile am
// Anfang der Datei). Best-effort: Fehler werden geschluckt, damit der
// Main-Prozess nicht crasht (Datei-Log ist sekundär).
const fs = require('fs');

// 5 MB (Nutzer-Wunsch: "maximal 5 MB, aktuellste Einträge behalten").
const DEFAULT_MAX_BYTES = 5 * 1024 * 1024;

// v1.0.0-rc12: Lokaler Zeitstempel (statt Date.toISOString() = UTC, was
// die Logs bei CET-Nutzern 1 Stunde hinter der Realzeit erscheinen ließ).
// Format wie ISO, aber in der System-Zeitzone.
function localTs(d = new Date()) {
  const p = (n, l = 2) => String(n).padStart(l, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T` +
    `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}.${p(d.getMilliseconds(), 3)}`;
}

// Kürzt `filePath` auf die letzten maxBytes (am Zeilenanfang).
// Liefert true, wenn gekürzt wurde, sonst false. Best-effort (kein Throw).
//
// WICHTIG: fs.truncateSync(filePath, n) behält die ERSTEN n Bytes (Anfang),
// nicht die letzten. Um die AKTUELLSTEN Einträge zu behalten, lesen wir den
// letzten maxBytes-Block ein, beginnen am ersten Zeilenanfang darin und
// schreiben die Datei neu (nur der erhaltene Teil).
function trimToMaxBytes(filePath, maxBytes) {
  let st;
  try { st = fs.statSync(filePath); } catch { return false; }
  if (st.size <= maxBytes) return false;
  // Letzten maxBytes-Block einlesen (nie die ganze Datei).
  const keep = Math.min(maxBytes, st.size);
  const start = st.size - keep;
  let tail;
  try {
    const fd = fs.openSync(filePath, 'r');
    const buf = Buffer.alloc(keep);
    fs.readSync(fd, buf, 0, keep, start);
    fs.closeSync(fd);
    tail = buf;
  } catch { return false; }
  // Am Zeilenanfang beginnen: alles bis zum ersten \n verwerfen (keine halbe
  // Zeile am Anfang). Kein \n gefunden (sehr lange Zeile) -> Block behalten.
  const nl = tail.indexOf(0x0a);
  if (nl >= 0) tail = tail.subarray(nl + 1);
  // Datei neu schreiben (nur der erhaltene Teil).
  try { fs.writeFileSync(filePath, tail); return true; } catch { return false; }
}

// Hängt `line` an `filePath` an, mit Größen-Begrenzung (vor dem Anhängen
// wird bei Bedarf gekürzt). Best-effort: Fehler werden geschluckt.
function appendLog(filePath, line, maxBytes = DEFAULT_MAX_BYTES) {
  try {
    trimToMaxBytes(filePath, maxBytes);
    fs.appendFileSync(filePath, line);
  } catch { /* Datei-Log ist best-effort – kein Crash. */ }
}

module.exports = { appendLog, trimToMaxBytes, DEFAULT_MAX_BYTES, localTs };
