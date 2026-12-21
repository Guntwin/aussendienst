'use strict';
// Liefert den Quellcode eines window.api-Stubs, der den Electron-Main-Prozess
// für UI-Tests simuliert (in-memory). Wird per page.addInitScript injiziert.
//
// initialState: {
//   settings?, bundeslaender?, addresses: { A: [...], B: [...] },
//   dataStatus?, routingStatus?, routes?  // optionale Overrides
// }
function stubCode(initialState) {
  const state = JSON.stringify(initialState || {});
  return `
  (function () {
    const S = ${state};
    const listeners = { log: [], osm: [], geo: [], pipeline: [] };
    // v0.8.18: Standardwerte abfassen (vor dem Merge), damit
    // resetSettings() auf sie zurücksetzen kann.
    const settingsDefaults = {
      tileUrl: 'https://tile.openstreetmap.org/{z}/{x}/{y}.png',
      tileAttribution: 'OSM', geofabrikUrl: 'https://download.geofabrik.de',
      proxyUrl: '', ghPort: 8990, updateIntervalDays: 30, maxZoom: 18, minZoom: 6,
      bundeslaender: [],
    };
    const settings = Object.assign({}, settingsDefaults, S.settings || {});
    const addrObj = S.addresses || S;
    const addresses = {
      A: (addrObj && addrObj.A) || [],
      B: (addrObj && addrObj.B) || [],
    };
    let nextId = 1000;
    const tileCache = { count: 0, bytes: 0 };
    const dataStatus = S.dataStatus || {
      bundeslaender: settings.bundeslaender || [],
      hasMaster: false, masterSize: 0, hasGraph: false,
      geoStreets: 0, geoHouseNumbers: 0,
      logPath: 'C:\\Aussendienst\\data\\geocode.log',
      tiles: tileCache,
      counts: { a: addresses.A.length, b: addresses.B.length, aGeo: 0, bGeo: 0 },
    };
    if (!dataStatus.tiles) dataStatus.tiles = tileCache;
    const routingStatus = S.routingStatus || { running: false, port: settings.ghPort };

    // v0.8.22: Spiegelt services.ensureRoutingReady – wenn der Service
    // nicht läuft, aber ein Graph vorhanden ist, wird er AUTOMATISCH
    // gestartet (kein manueller Start mehr nötig). Closure-Funktion (nicht
    // api-Eigenschaft), damit calcRoute/calcRoutes/calcMatrix sie aufrufen
    // können, ohne "api." zu prefixen.
    const _ensureRoutingAuto = () => {
      if (!routingStatus.running && dataStatus.hasGraph) {
        routingStatus.running = true;
        window.__stub.autoStartCount = (window.__stub.autoStartCount || 0) + 1;
      }
    };

    // v0.8.25: CSV-Parsing für den Stub (Punkt 6). S.csvText hält den
    // CSV-Inhalt (der Stub hat keinen Dateizugriff).
    // v1.0.0-rc5 (Issue #5): spiegelt den neuen zeichenweisen Parser
    // (Mehrzeilen-Felder in Anführungszeichen + übersprungene Zeilen).
    //
    // ACHTUNG (Template-Literal!): Dieser Code liegt in einem Backtick-
    // String. Backslash-Escapes müssen DOBELT geschrieben werden
    // (zwei Backslashes + Buchstabe), sonst landet ein rohes Steuer-
    // zeichen im generierten Code -> Syntax-Fehler -> window.api wird
    // nie gesetzt -> ALLE UI-Tests schlagen fehl (v1.0.0-rc5-Lektion:
    // ein einzelner Backslash brach den Stub).
    const _parseCsv = (text) => {
      const src = String(text || '');
      const records = [];
      let cur = '', rec = [], inQ = false;
      // v1.0.0-rc5 (Issue #5): Spiegel von cleanField (core/addresses.js):
      // (1) Steuerzeichen (C0/C1) + BOM entfernen, (2) Unicode-Leerzeichen
      // -> Leerzeichen. DOBELTER Backslash: der Code liegt in einem
      // Template-Literal (s. ACHTUNG oben) – sonst landen rohe Steuerzeichen
      // im generierten Code -> Syntax-Fehler.
      const cleanField = (s) => s
        .replace(/[\\u0000-\\u0008\\u000b\\u000c\\u000e-\\u001f\\u007f-\\u009f\\ufeff]/g, '')
        .replace(/[\\u00a0\\u1680\\u2000-\\u200a\\u202f\\u205f\\u3000]/g, ' ')
        .trim();
      const pushField = () => { rec.push(cleanField(cur)); cur = ''; };
      const pushRec = () => { pushField(); records.push(rec); rec = []; };
      for (let i = 0; i < src.length; i++) {
        const c = src[i];
        if (inQ) {
          if (c === '"') { if (src[i + 1] === '"') { cur += '"'; i++; } else inQ = false; }
          else if (c === '\\r' && src[i + 1] === '\\n') { cur += '\\n'; i++; }
          else cur += c;
        } else if (c === '"') inQ = true;
        else if (c === ';') pushField();
        else if (c === '\\n' || c === '\\r') { if (c === '\\r' && src[i + 1] === '\\n') i++; pushRec(); }
        else cur += c;
      }
      if (cur.length || rec.length) pushRec();
      const rows = [];
      const skipped = [];
      const recs = records.filter((r) => r.some((f) => f.length > 0));
      const hasHeader = recs.length > 0 && /^ID\\s*;/i.test(recs[0].join(';'));
      for (let i = hasHeader ? 1 : 0; i < recs.length; i++) {
        const parts = recs[i];
        if (parts.length < 4) { skipped.push({ line: i + 1, reason: 'zu wenige Spalten' }); continue; }
        rows.push({ ext_id: parts[0] || null, street: parts[1] || '', plz: parts[2] || null, ort: parts[3] || null });
      }
      return { rows, skipped };
    };
    const _existingIds = (setName) =>
      new Set((addresses[setName] || []).map((a) => a.ext_id).filter((id) => id != null && String(id).trim() !== ''));

    // v0.8.32: Versions-Vergleich + Kompatibilität (spiegelt core/backup.js).
    const _cmpVer = (a, b) => {
      const pa = String(a || '').split('.').map((x) => parseInt(x, 10) || 0);
      const pb = String(b || '').split('.').map((x) => parseInt(x, 10) || 0);
      const n = Math.max(pa.length, pb.length);
      for (let i = 0; i < n; i++) { const x = pa[i] || 0, y = pb[i] || 0; if (x !== y) return x < y ? -1 : 1; }
      return 0;
    };
    const _compat = (info, current) => {
      const bv = (info && info.version) || null;
      if (!bv) return { compatible: true, backupVersion: null, currentVersion: current, level: 'unknown', reason: 'Keine Versionsinfo im Backup.' };
      const c = _cmpVer(bv, current);
      if (c === 0) return { compatible: true, backupVersion: bv, currentVersion: current, level: 'ok', reason: 'Versionen identisch.' };
      if (c < 0) return { compatible: true, backupVersion: bv, currentVersion: current, level: 'older', reason: 'Backup stammt von einer älteren Version (v' + bv + '). Das Daten-Schema wird beim Restore automatisch migriert.' };
      return { compatible: false, backupVersion: bv, currentVersion: current, level: 'newer', reason: 'Backup stammt von einer NEUEN Version (v' + bv + ') als die aktuelle App (v' + current + '). Bitte zuerst die App aktualisieren.' };
    };

    const api = {
      // Adressen
      listAddresses: async (setName) => addresses[setName] || [],
      // v0.8.25: CSV-Vorschau + Import mit Duplikat-Strategie (Punkt 6).
      // S.csvText hält den CSV-Inhalt (der Stub hat keinen Dateizugriff).
      previewCsv: async (setName, filePath) => {
        const { rows, skipped: skippedLines } = _parseCsv(S.csvText);
        const existing = _existingIds(setName);
        let duplicates = 0, withoutPlz = 0;
        for (const r of rows) {
          if (r.ext_id != null && existing.has(r.ext_id)) duplicates++;
          if (r.plz == null || String(r.plz).trim() === '') withoutPlz++;
        }
        // v1.0.0-rc5 (Issue #5): übersprungene Zeilen sichtbar melden.
        return { rows: rows.length, duplicates, withoutPlz, skipped: skippedLines.length, skippedLines };
      },
      importCsv: async (setName, filePath, strategy = 'skip') => {
        const { rows, skipped: skippedLines } = _parseCsv(S.csvText);
        const existing = new Map((addresses[setName] || [])
          .filter((a) => a.ext_id != null && String(a.ext_id).trim() !== '')
          .map((a) => [a.ext_id, a]));
        let imported = 0, skipped = 0, overwritten = 0;
        for (const r of rows) {
          const dup = (r.ext_id != null) ? existing.get(r.ext_id) : undefined;
          if (dup) {
            if (strategy === 'skip') { skipped++; continue; }
            if (strategy === 'overwrite') {
              dup.street = r.street; dup.plz = r.plz; dup.ort = r.ort;
              dup.lat = null; dup.lon = null; dup.geocode_status = 'pending';
              overwritten++; continue;
            }
            // 'new': fällt durch in den INSERT (zusätzliche Zeile).
          }
          addresses[setName].push({
            id: ++nextId, set_name: setName, ext_id: r.ext_id,
            street: r.street, plz: r.plz, ort: r.ort,
            lat: null, lon: null, geocode_status: 'pending',
          });
          imported++;
        }
        // v1.0.0-rc5 (Issue #5): skippedRows = übersprungene CSV-Zeilen.
        return { imported, skipped, overwritten, skippedRows: skippedLines.length, skippedLines };
      },
      // v0.8.25: Backup + Restore (Punkt 4) – Simuliert den Main-Prozess.
      // v0.8.32: saveBackupDialog merkt sich den Aufruf (Test kann prüfen,
      // dass der „Speichern unter"-Dialog DIREKT aufging).
      saveBackupDialog: async () => {
        window.__stub.saveBackupDialogCalls = (window.__stub.saveBackupDialogCalls || 0) + 1;
        // v0.8.32: backupSavePath === null -> Abbrechen (null). Fehlt der
        // Key, Default-Pfad. (Nicht "||" – null ist falsy und würde den
        // Default liefern, obwohl der Nutzer abgebrochen hat.)
        return (S.backupSavePath === undefined) ? '/tmp/backup.zip' : S.backupSavePath;
      },
      openBackupDialog: async () => (S.backupOpenPath || null),
      createBackup: async (outPath, includeOsm) => {
        window.__stub.lastBackup = { outPath, includeOsm };
        return { path: outPath, bytes: 12345, entries: ['app.db', 'backup-info.json'] };
      },
      inspectBackup: async (zipPath) => {
        if (S.backupInvalid) throw new Error('Kein gültiges Backup');
        const current = S.appVersion || '0.8.32';
        const info = {
          app: 'aussendienst',
          // v0.8.32: Backup-Version per S.backupInfoVersion steuerbar
          // (Kompatibilitäts-Tests). Default = ältere Version (0.8.25).
          version: (S.backupInfoVersion != null ? S.backupInfoVersion : '0.8.25'),
          created: '2026-12-12T10:00:00.000Z',
          includeOsm: false,
        };
        return {
          entries: [{ name: 'app.db', size: 100 }, { name: 'backup-info.json', size: 50 }],
          info,
          // v0.8.32: Kompatibilität (spiegelt services.inspectBackup).
          compatibility: _compat(info, current),
        };
      },
      restoreBackup: async (zipPath) => {
        window.__stub.lastRestore = zipPath;
        return { entries: ['app.db'], routingRestarted: false };
      },
      backupStatus: async () => (S.backupStatus || { dbBytes: 1024, osmCount: 0, osmBytes: 0 }),
      createAddress: async (setName, fields) => {
        const a = { id: ++nextId, set_name: setName, lat: null, lon: null, geocode_status: 'pending', ...fields };
        addresses[setName].push(a);
        return a;
      },
      updateAddress: async (id, fields) => {
        for (const set of ['A', 'B']) {
          const a = addresses[set].find((x) => x.id === id);
          if (a) { Object.assign(a, fields); return a; }
        }
        return null;
      },
      deleteAddress: async (id) => {
        for (const set of ['A', 'B']) {
          addresses[set] = addresses[set].filter((x) => x.id !== id);
        }
      },
      // v0.8.31: Komplettes Set leeren (spiegelt services.clearSet).
      // Liefert die Anzahl gelöschter Adressen zurück.
      clearSet: async (setName) => {
        if (setName !== 'A' && setName !== 'B') throw new Error('unbekanntes Set: ' + setName);
        const n = (addresses[setName] || []).length;
        addresses[setName] = [];
        return n;
      },
      // v0.8.13: Manueller Pin (spiegelt services.manualPin: lat/lon +
      // geocode_status='manual').
      manualPin: async (id, lat, lon) => {
        for (const set of ['A', 'B']) {
          const a = addresses[set].find((x) => x.id === id);
          if (a) {
            a.lat = lat; a.lon = lon; a.geocode_status = 'manual';
            return a;
          }
        }
        return null;
      },
      openCsvDialog: async () => (S.csvPath || null),

      // Geocoding
      // (buildGeocodeIndex ist im OSM-Bereich – mit Call-Tracking für den
      //  Auto-Run-Test v0.8.6.)
      searchAddress: async (q) => (S.searchResults || { status: 'not_found', results: [] }),
      confirmAddress: async (id, result) => {
        for (const set of ['A', 'B']) {
          const a = addresses[set].find((x) => x.id === id);
          if (a) {
            a.lat = result.lat; a.lon = result.lon;
            a.geocode_status = result.interpolated ? 'interpolated' : 'confirmed';
            return a;
          }
        }
        return null;
      },
      geocodeSet: async (setName, force) => {
        // Simuliert: alle Adressen mit lat=null werden exakt geocodet,
        // außer S.geocodePending > 0 (dann bleiben so viele offen).
        // S.geocodeMultiple: [{ addressId, results: [...] }] -> uneindeutige
        // Treffer (Punkt 5: Mehrfachauswahl-Dialog).
        // PUNKT 5 (spiegelt services.geocodeSet): "confirmed"/"interpolated"
        // OHNE Koordinaten wird NICHT übersprungen, sondern neu geocodet.
        // v0.8.17: S.geocodePendingSets: { A: n, B: m } -> pro Set so viele
        // Adressen offen lassen (statt des globalen S.geocodePending).
        // Wichtig für den "beide Sets geocodieren"-Test: nur Set A offen
        // lassen, Set B geocodierbar.
        // v0.8.20: force=true -> ALLE neu geocodieren (bestehende Kodierungen
        // überschreiben, inkl. manueller Pins). Spiegelt services.geocodeSet.
        const pendingFor = (setName) =>
          (S.geocodePendingSets && S.geocodePendingSets[setName] != null)
            ? S.geocodePendingSets[setName]
            : (S.geocodePending || 0);
        let done = 0, pending = 0;
        const multiple = [];
        const failed = [];
        const list = addresses[setName];
        // v0.8.23: Fortschritt emittieren (spiegelt services.geocodeSet:
        // alle 200 Adressen + am Ende). S.geoProgress=false -> deaktivieren.
        const emitGeo = (processed) => {
          if (S.geoProgress === false) return;
          for (const cb of listeners.geo) cb({ set: setName, processed, total: list.length });
        };
        for (let gi = 0; gi < list.length; gi++) {
          const a = list[gi];
          if (gi % 200 === 199 || gi === list.length - 1) emitGeo(gi + 1);
          const hasCoords = a.lat != null && a.lon != null;
          const isDone = (a.geocode_status === 'confirmed' || a.geocode_status === 'interpolated' || a.geocode_status === 'manual') && hasCoords;
          if (isDone && !force) { done++; continue; }
          if (!isDone && (a.geocode_status === 'confirmed' || a.geocode_status === 'interpolated')) {
            a.geocode_status = 'pending';
          }
          const mp = (S.geocodeMultiple || []).find((m) => m.addressId === a.id);
          if (mp) { multiple.push({ address: a, results: mp.results }); continue; }
          if (pendingFor(setName) && pending < pendingFor(setName)) {
            pending++;
            failed.push({ address: a, reason: 'street_not_found' });
            continue;
          }
          // v0.8.20: force -> bestehende Koordinaten ÜBERSCHREIBEN (Basis
          // 51.5/11.0, damit der Test den Überschreib-Vorgang erkennen kann).
          // Ohne force: nur leere Koordinaten befüllen.
          if (force) {
            a.lat = 51.5 + (a.id % 100) / 100;
            a.lon = 11.0 + (a.id % 100) / 100;
          } else {
            a.lat = a.lat != null ? a.lat : 51.0 + (a.id % 100) / 100;
            a.lon = a.lon != null ? a.lon : 10.0 + (a.id % 100) / 100;
          }
          a.geocode_status = 'confirmed';
          done++;
        }
        // v0.8.3: failed + geoStreets (spiegelt services.geocodeSet), damit
        // die UI-Fehler-UX (Index leer / pro-Adresse-Grund) testbar ist.
        return { done, pending, multiple, failed, geoStreets: (dataStatus && dataStatus.geoStreets) || 0 };
      },
      // v0.8.20: Einzelne Adresse geocodieren (Zielscheiben-Klick).
      // Spiegelt services.geocodeSingle. S.geocodeSingleResults:
      // { [id]: { status, results, reason } } für gezielte Kontrolle.
      geocodeSingle: async (id) => {
        let a = null;
        for (const set of ['A', 'B']) a = a || (addresses[set].find((x) => x.id === id) || null);
        if (!a) throw new Error('Adresse nicht gefunden: ' + id);
        const custom = (S.geocodeSingleResults || {})[id];
        if (custom) {
          if (custom.status === 'exact') {
            a.lat = custom.results[0].lat; a.lon = custom.results[0].lon;
            a.geocode_status = 'confirmed';
            return { status: 'exact', results: custom.results, address: a };
          }
          if (custom.status === 'multiple') return { status: 'multiple', results: custom.results, address: a };
          return { status: 'not_found', results: [], address: a, reason: custom.reason || 'not_found' };
        }
        // Default: exakter Treffer (Koordinaten befüllen).
        a.lat = a.lat != null ? a.lat : 51.0 + (a.id % 100) / 100;
        a.lon = a.lon != null ? a.lon : 10.0 + (a.id % 100) / 100;
        a.geocode_status = 'confirmed';
        return { status: 'exact', results: [{ lat: a.lat, lon: a.lon, street: a.street, number: '', plz: a.plz, ort: a.ort, interpolated: false }], address: a };
      },
      // v0.8.9: Diagnose einer einzelnen Adresse auf Abruf („Warum offen?").
      // Spiegelt services.geocodeDiagnose: liefert { address, lines, found,
      // reason }. S.diagnoseLines: [{ addressId, lines, found, reason }]
      // (sonst generische Diagnose).
      geocodeDiagnose: async (addressId) => {
        let a = null;
        for (const set of ['A', 'B']) a = a || (addresses[set].find((x) => x.id === addressId) || null);
        if (!a) throw new Error('Adresse nicht gefunden: ' + addressId);
        const custom = (S.diagnoseLines || []).find((d) => d.addressId === addressId);
        if (custom) return { address: a, ...custom };
        return {
          address: a,
          lines: [
            'Suche: Straße="' + a.street + '"',
            'Index: ' + ((dataStatus && dataStatus.geoStreets) || 0) + ' Straßen',
            '  Stufe "Name+PLZ+Ort": 0 Treffer',
            '  -> Straße NICHT im Index gefunden (Grund: street_not_found)',
          ],
          found: false,
          reason: 'street_not_found',
        };
      },

      // OSM
      downloadBundeslaender: async (slugs) => {
        settings.bundeslaender = slugs;
        dataStatus.bundeslaender = slugs;
        if (S.emitOsmProgress) {
          // v0.8.23 (Punkt 10): paralleler Download -> aggregierter
          // Fortschritt über ALLE Dateien (spiegelt _downloadSlugs/
          // downloadMany): { received, total, overallPct, doneCount,
          // totalCount }. EIN Balken, der über alle Downloads zusammenläuft.
          const total = slugs.length * 100;
          const ticks = [
            [0, Math.round(total * 0.25)],
            [Math.max(1, slugs.length - 1), Math.round(total * 0.6)],
            [slugs.length, total],
          ];
          for (const [doneCount, received] of ticks) {
            for (const cb of listeners.osm) cb({
              received, total,
              overallPct: Math.round((received / total) * 100),
              doneCount, totalCount: slugs.length,
            });
          }
        }
        if (S.osmDelayMs) {
          // Download-Zustand halten (um die UI während des Ladens zu testen).
          await new Promise((r) => setTimeout(r, S.osmDelayMs));
        }
        // v0.8.20: Erfolgreicher Download = Datenaktualisierung (spiegelt
        // services.downloadBundeslaender) -> "Update fällig" nicht sofort.
        window.__stub.lastDataUpdate = new Date().toISOString();
        return slugs.map((slug) => ({ slug, file: slug + '.osm.pbf', size: 1000 }));
      },
      buildMaster: async () => {
        window.__stub.buildMasterCalls = (window.__stub.buildMasterCalls || 0) + 1;
        dataStatus.hasMaster = true; dataStatus.masterSize = 1048576; return 'master.osm.pbf';
      },
      buildGeocodeIndex: async (pbfPath) => {
        window.__stub.geoIndexCalls = (window.__stub.geoIndexCalls || 0) + 1;
        dataStatus.geoStreets = (S.geoIndexCount != null ? S.geoIndexCount : dataStatus.geoStreets);
        return (S.geoIndexCount != null ? S.geoIndexCount : 0);
      },

      // Bundesland-Erkennung (v0.8.4, offline per PLZ-Vorsilbe)
      // Spiegelt services.planBundeslaender/applyBundeslaender.
      // S.blPlan: { suggest: [{slug,name,count,addrs}], nohelp: [{address,reason}] }
      // S.blApplyResult: { geocoded, stillMissing } (optional)
      // v0.8.6: S.emitApplyProgress -> applyBundeslaender sendet Download-
      // Fortschritt + Phasen (master/geoindex/geocode/done) über osm:progress,
      // wie der Main-Prozess (für den Fortschrittsbalken im Dialog).
      planBundeslaender: async () => (S.blPlan || { suggest: [], nohelp: [] }),
      applyBundeslaender: async (slugs) => {
        const names = {
          'sachsen-anhalt': 'Sachsen-Anhalt', 'thueringen': 'Thüringen',
          'sachsen': 'Sachsen', 'bayern': 'Bayern', 'berlin': 'Berlin',
          'brandenburg': 'Brandenburg', 'hamburg': 'Hamburg',
          'niedersachsen': 'Niedersachsen', 'hessen': 'Hessen',
          'mecklenburg-vorpommern': 'Mecklenburg-Vorpommern',
          'schleswig-holstein': 'Schleswig-Holstein', 'bremen': 'Bremen',
          'nordrhein-westfalen': 'Nordrhein-Westfalen', 'rheinland-pfalz': 'Rheinland-Pfalz',
          'saarland': 'Saarland', 'baden-wuerttemberg': 'Baden-Württemberg',
        };
        if (S.emitApplyProgress) {
          const emit = (p) => { for (const cb of listeners.osm) cb(p); };
          // Kurze Pausen zwischen den Events (wie ein echter Download): ohne
          // sie würden alle Events in EINEM Microtask-Burst feuern und die
          // UI-Zwischenzustände (z. B. "Lade …") wären nie beobachtbar.
          const tick = () => new Promise((r) => setTimeout(r, S.applyTickMs || 30));
          // v0.8.23 (Punkt 10): paralleler Download -> aggregierter
          // Fortschritt über ALLE Dateien (spiegelt _downloadSlugs).
          const total = slugs.length * 100;
          const ticks = [
            [0, Math.round(total * 0.2)],
            [Math.max(1, slugs.length - 1), Math.round(total * 0.55)],
            [slugs.length, total],
          ];
          for (const [doneCount, received] of ticks) {
            emit({ received, total, overallPct: Math.round((received / total) * 100), doneCount, totalCount: slugs.length });
            await tick();
          }
          emit({ phase: 'master' }); await tick();
          emit({ phase: 'geoindex' }); await tick();
          emit({ phase: 'geocode' }); await tick();
          // v0.8.12: Nachladen baut auch den Routing-Graph neu (wie Main).
          emit({ phase: 'graph' }); await tick();
          emit({ phase: 'done', geoStreets: 42 });
        }
        const merged = [...new Set([...(settings.bundeslaender || []), ...slugs])];
        settings.bundeslaender = merged;
        dataStatus.bundeslaender = merged;
        dataStatus.hasMaster = true;
        dataStatus.masterSize = 2097152;
        const r = S.blApplyResult || { geocoded: 5, stillMissing: 0 };
        return { loaded: slugs.map((s) => names[s] || s), ...r };
      },

      // Daten-Update
      dataUpdateInfo: async () => {
        const last = window.__stub.lastDataUpdate || null;
        const intervalDays = settings.updateIntervalDays || 30;
        const due = last == null ||
          (Date.now() - new Date(last).getTime()) > intervalDays * 86400000;
        return { last, intervalDays, due };
      },
      // v0.8.33: Abgeleitete Daten neu bauen (Master → Index → Graph), OHNE
      // Download. Spiegelt services.rebuildDerived (Phasen + dataStatus).
      // v0.8.34: Pipeline-Status emittieren (label am Start, null am Ende) –
      // wie der Main-Prozess (pipeline:status -> Statusleisten-Indikator).
      rebuildDerived: async () => {
        window.__stub.rebuildCalls = (window.__stub.rebuildCalls || 0) + 1;
        const emitP = (l) => { for (const cb of listeners.pipeline) cb(l); };
        emitP('Neubau abgeleiteter Daten');
        try {
          if (S.emitRebuildProgress) {
            const emit = (p) => { for (const cb of listeners.osm) cb(p); };
            const tick = () => new Promise((r) => setTimeout(r, S.applyTickMs || 30));
            emit({ phase: 'master' }); await tick();
            emit({ phase: 'geoindex' }); await tick();
            emit({ phase: 'graph' }); await tick();
            emit({ phase: 'done' });
          }
          dataStatus.hasMaster = true;
          dataStatus.masterSize = 3145728;
          dataStatus.hasGraph = true;
          return { ...dataStatus, graphError: null };
        } finally {
          emitP(null);
        }
      },
      updateData: async () => {
        // v0.8.14: S.emitUpdateProgress -> updateData sendet Phasen
        // (master/geoindex/graph/geocode/done) über osm:progress, wie der
        // Main-Prozess (für den Fortschrittsbalken im Daten-Tab).
        // v0.8.34: Pipeline-Status emittieren (wie rebuildDerived).
        const emitP = (l) => { for (const cb of listeners.pipeline) cb(l); };
        emitP('Daten-Update');
        try {
          if (S.emitUpdateProgress) {
            const emit = (p) => { for (const cb of listeners.osm) cb(p); };
            const tick = () => new Promise((r) => setTimeout(r, S.applyTickMs || 30));
            emit({ phase: 'master' }); await tick();
            emit({ phase: 'geoindex' }); await tick();
            emit({ phase: 'graph' }); await tick();
            emit({ phase: 'geocode' }); await tick();
            emit({ phase: 'done' });
          }
          dataStatus.hasMaster = true;
          dataStatus.masterSize = 3145728;
          dataStatus.hasGraph = true;
          routingStatus.running = true;
          window.__stub.lastDataUpdate = new Date().toISOString();
          return dataStatus;
        } finally {
          emitP(null);
        }
      },

      // Kartenkacheln (Offline-Cache)
      // S.tileFail: jede Kachel schlägt fehl.
      // S.tileFailOnce: ["z/x/y", …] – diese Kacheln schlagen beim ERSTEN
      // Versuch fehl, beim zweiten (Retry) erfolgreich (Punkt 2: Retry-Test).
      // S.tileFailOnceAll: jede Kachel schlägt beim 1. Versuch fehl.
      getTile: async (z, x, y) => {
        const key = z + '/' + x + '/' + y;
        window.__stub.tileAttempts = window.__stub.tileAttempts || {};
        window.__stub.tileAttempts[key] = (window.__stub.tileAttempts[key] || 0) + 1;
        if (S.tileFail) return null;
        const failOnce = (S.tileFailOnce && S.tileFailOnce.includes(key))
          || S.tileFailOnceAll;
        if (failOnce && window.__stub.tileAttempts[key] === 1) return null;
        tileCache.count += 1;
        tileCache.bytes += 1024;
        // Test-Hook: angeforderte Kacheln merken (für Tile-Begrenzung-Test).
        (window.__stub.tileCalls = window.__stub.tileCalls || []).push({ z, x, y });
        // 1×1-Pixel-PNG als Platzhalter.
        const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
        return { dataUrl: 'data:image/png;base64,' + png, fromCache: false };
      },
      tileStats: async () => ({ ...tileCache }),
      clearTiles: async () => {
        tileCache.count = 0;
        tileCache.bytes = 0;
        return { ...tileCache };
      },

      // GraphHopper
      importGraph: async () => { dataStatus.hasGraph = true; return { ok: true }; },
      startRouting: async () => { routingStatus.running = true; return { port: settings.ghPort, alreadyRunning: false }; },
      stopRouting: async () => { routingStatus.running = false; },
      routingStatus: async () => routingStatus,

      // Routen & Matrix
      calcRoute: async (from, to) => {
        _ensureRoutingAuto();
        const d = S.routeDistance != null ? S.routeDistance : 12345;
        const t = S.routeTime != null ? S.routeTime : 1800;
        return { distance: d, time: t, points: [[from.lat, from.lon], [to.lat, from.lon]] };
      },
      calcRoutes: async (from, toPoints, concurrency) => {
        _ensureRoutingAuto();
        return toPoints.map((to, i) => {
          if (S.routeFailIndices && S.routeFailIndices.includes(i)) return null;
          const d = S.routeDistance != null ? S.routeDistance : 12345;
          const t = S.routeTime != null ? S.routeTime : 1800;
          return { distance: d, time: t, points: [[from.lat, from.lon], [to.lat, from.lon]] };
        });
      },
      calcMatrix: async (aList, bList, useCache) => {
        // v0.8.14: useCache-Parameter (true = Cache nutzen, false = neu).
        // Test-Hook: letzter Wert wird gemerkt (für den "Neu berechnen"-Test).
        window.__stub.lastMatrixUseCache = useCache;
        if (!useCache) _ensureRoutingAuto();
        const d = S.routeDistance != null ? S.routeDistance : 12345;
        const t = S.routeTime != null ? S.routeTime : 1800;
        // v0.8.13: S.matrixDistances (2D-Array) für unterschiedliche Werte
        // (Sortier-Test); sonst einheitlicher Abstand.
        const dist = (i, j) =>
          (S.matrixDistances && S.matrixDistances[i] && S.matrixDistances[i][j] != null)
            ? S.matrixDistances[i][j] : d;
        return {
          distances: aList.map((_, i) => bList.map((_, j) => dist(i, j))),
          times: aList.map(() => bList.map(() => t)),
          fromCache: !!(useCache && S.matrixCache),
        };
      },
      // v0.8.14: Letzte Matrix aus dem Cache wiederherstellen (Neustart).
      // S.matrixCache: { distances, times } -> wird geliefert (fromCache: true);
      // sonst null (keine gecachte Matrix).
      restoreMatrix: async (aList, bList) => {
        if (!S.matrixCache) return null;
        return {
          distances: S.matrixCache.distances,
          times: S.matrixCache.times,
          fromCache: true,
        };
      },
      exportMatrix: async (aList, bList, result) => (S.exportPath || '/tmp/distanzmatrix.csv'),

      // PUNKT 9: Matrix-Fenster (main.js öffnet matrix.html; hier simuliert).
      openMatrixWindow: async (data) => {
        window.__stub.matrixWindow = { opened: true, data };
        return true;
      },
      getMatrixData: async () => (window.__stub.matrixWindow && window.__stub.matrixWindow.data) || null,
      closeWindow: async () => {
        if (window.__stub.matrixWindow) window.__stub.matrixWindow.closed = true;
        return true;
      },
      // v0.8.19: Fenster-Buttons (frameless) – im Stub no-ops (kein echtes
      // Fenster), aber vorhanden, damit window-frame.js sie aufrufen kann.
      minimizeWindow: async () => true,
      toggleMaximizeWindow: async () => false,
      isWindowMaximized: async () => false,
      closeAnyWindow: async () => true,
      onMaximizedChange: () => {},

      // Einstellungen & Status
      getSettings: async () => settings,
      setSettings: async (partial) => { Object.assign(settings, partial); },
      // v0.8.18: „Standard wiederherstellen" – setzt die 4 nutzerseitig
      // anpassbaren Einstellungen auf die Standardwerte (wie im Main).
      resetSettings: async () => {
        Object.assign(settings, {
          tileUrl: settingsDefaults.tileUrl,
          geofabrikUrl: settingsDefaults.geofabrikUrl,
          proxyUrl: settingsDefaults.proxyUrl,
          ghPort: settingsDefaults.ghPort,
          updateIntervalDays: settingsDefaults.updateIntervalDays,
        });
        return settings;
      },
      dataStatus: async () => dataStatus,
      bundeslaender: async () => (S.bundeslaender || [
        { slug: 'bayern', name: 'Bayern' }, { slug: 'berlin', name: 'Berlin' },
        { slug: 'hamburg', name: 'Hamburg' }, { slug: 'niedersachsen', name: 'Niedersachsen' },
      ]),

      // Logs
      onLog: (cb) => listeners.log.push(cb),
      onOsmProgress: (cb) => listeners.osm.push(cb),
      // v0.8.23: Geocoding-Fortschritt (spiegelt main.js geo:progress).
      onGeoProgress: (cb) => listeners.geo.push(cb),
      // v0.8.34: Pipeline-Status (spiegelt main.js pipeline:status).
      onPipelineStatus: (cb) => listeners.pipeline.push(cb),
    };
    window.__stub = { addresses, settings, dataStatus, routingStatus, api, lastDataUpdate: S.lastDataUpdate || null };
    // v0.8.13: matrix.html direkt laden (UI-Test): Matrix-Daten vorab injizieren,
    // damit getMatrixData() sie liefert (sonst: "Keine Matrix vorhanden").
    if (S.matrixData) window.__stub.matrixWindow = { opened: true, data: S.matrixData };
    window.api = api;
  })();
  `;
}

module.exports = { stubCode };
