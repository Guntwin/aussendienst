'use strict';
// Renderer – Adressen: Set-Umschaltung, Import, Geocoding, Adressliste,
// Adress-Dialog, Geocoding-Diagnose und Mehrfachtreffer-Auswahl.
// Lade-Reihenfolge (index.html): diag.js → leaflet.js → … → app-addresses.js → app.js.

function initAddressPanel() {
  document.getElementById('setA').addEventListener('click', () => switchSet('A'));
  document.getElementById('setB').addEventListener('click', () => switchSet('B'));
  document.getElementById('btn-import').addEventListener('click', onImport);
  document.getElementById('btn-add').addEventListener('click', () => openAddrDialog(null));
  document.getElementById('btn-geocode').addEventListener('click', onGeocodeSet);
  // v0.8.31: „Alles löschen" – leert das AKTIVE Set (A oder B). Der Button
  // steht in der Adress-Zeile und wirkt immer auf das Set, das gerade
  // angezeigt wird (setA/setB umschalten state.set).
  document.getElementById('btn-clear-set').addEventListener('click', onClearSet);
  // v0.8.23: Geocoding-Fortschritt (Batch-Transaktionen, s. main.js) –
  // "Geocoding A: 450/1200" statt eingefrorenem Fenster.
  appApi.onGeoProgress((p) => showGeoProgress(p));
  // PUNKT 8: Suchmaske – filtert die Adressliste des aktiven Sets live.
  document.getElementById('addr-search').addEventListener('input', (e) => {
    state.addrSearch = e.target.value.trim().toLowerCase();
    renderAddressList();
  });
  // v1.0.0-rc7 (Issue #7): Filter "nicht geocodiert" – zeigt nur Adressen
  // ohne gültige Koordinaten des aktiven Sets (A oder B).
  document.getElementById('addr-filter-ungeocoded').addEventListener('change', (e) => {
    state.addrFilterUngeocoded = e.target.checked;
    renderAddressList();
  });
  // v0.8.18: PERFORMANCE – Event-Delegation. Bisher bekam JEDE Zeile bei
  // JEDEM Re-Render 4–5 eigene Click-Listener (addEventListener pro Button).
  // Mit wachsender Adressliste = hunderte kurzlebige Listener + DOM-Knoten
  // pro Interaktion -> GC-Pausen/Layout-Thrash, die die ganze UI (Karte,
  // Reiter) ruckeln ließen, ohne sichtbaren CPU/RAM-Spike. Jetzt: EIN
  // Listener auf #addr-list, Ziel per closest() bestimmen.
  // v0.8.20: Neue Aufgabenverteilung:
  //   - Klick auf den NAMED (Zeile/.info) -> Standort anzeigen (filtern).
  //   - Zielscheibe (data-act=geocode) -> geocoden des EINZELNEN Falls.
  document.getElementById('addr-list').addEventListener('click', async (e) => {
    const row = e.target.closest('.addr-item');
    if (!row) return;
    const a = (state.addresses[state.set] || [])
      .find((x) => x.id === parseInt(row.dataset.id, 10));
    if (!a) return;
    const btn = e.target.closest('[data-act]');
    if (btn) {
      const act = btn.dataset.act;
      if (act === 'geocode') onGeocodeSingle(a);
      else if (act === 'diag') openGeoDiag(a);
      else if (act === 'pin') openManualPin(a);
      else if (act === 'edit') openAddrDialog(a);
      else if (act === 'del') {
        // v0.8.24: App-Dialog statt natives window.confirm (Windows-Style).
        const ok = await confirmDialog({
          title: 'Adresse löschen',
          text: `„${a.ext_id || '#' + a.id}" (${a.street}, ${a.plz} ${a.ort}) wirklich löschen?`,
          okText: 'Löschen',
        });
        if (!ok) return;
        await appApi.deleteAddress(a.id);
        await refreshAddresses();
      }
      return;
    }
    // Klick auf den Rest der Zeile (Name/Info) -> Standort anzeigen.
    filterAddress(state.set, a);
  });
}

function switchSet(set) {
  state.set = set;
  document.getElementById('setA').classList.toggle('active', set === 'A');
  document.getElementById('setB').classList.toggle('active', set === 'B');
  renderAddressList();
}

// v0.8.25: CSV-Import mit Vorschau (Punkt 6). Bisher lief der Import sofort
// (Duplikate wurden stumm dupliziert). Jetzt: Datei wählen -> Vorschau
// (Zeilen, Duplikate gegen das aktive Set, Zeilen ohne PLZ) -> Strategie
// wählen (überspringen/überschreiben/zusätzlich) -> erst dann importieren.
async function onImport() {
  const file = await appApi.openCsvDialog();
  if (!file) return;
  // v0.8.25: Vorschau (Main liest die Datei und zählt Zeilen/Duplikate/
  // ohne-PLZ gegen das aktive Set). Der Import (addr:import) liest die
  // Datei selbst erneut – zwischen Vorschau und Import ändert sich nichts.
  const preview = await appApi.previewCsv(state.set, file);
  const dlg = document.getElementById('dlg-csv-preview');
  document.getElementById('csv-preview-set').textContent = state.set;
  document.getElementById('csv-preview-file').textContent = file;
  const counts = document.getElementById('csv-preview-counts');
  counts.innerHTML = `
    <span class="cnt"><b>${preview.rows}</b> Zeilen</span>
    <span class="cnt ${preview.duplicates ? 'warn' : ''}"><b>${preview.duplicates}</b> Duplikate</span>
    <span class="cnt ${preview.withoutPlz ? 'warn' : ''}"><b>${preview.withoutPlz}</b> ohne PLZ</span>
    <span class="cnt ${preview.skipped ? 'warn' : ''}"><b>${preview.skipped || 0}</b> übersprungen</span>`;
  document.getElementById('csv-preview-dup-hint').classList.toggle('hidden', preview.duplicates === 0);
  // v1.0.0-rc5 (Issue #5): Übersprungene Zeilen SICHTBAR machen (bisher:
  // stille -> "Import unvollständig, keine Fehlermeldung"). Zeigt die ersten
  // Zeilen-Nr. + Grund (z. B. "zu wenige Spalten").
  const skipHint = document.getElementById('csv-preview-skip-hint');
  if (skipHint) {
    if (preview.skipped) {
      const lines = (preview.skippedLines || []).slice(0, 5)
        .map((s) => 'Zeile ' + s.line + ' (' + s.reason + ')').join(', ');
      const more = preview.skipped > 5 ? ' …' : '';
      skipHint.textContent = 'Übersprungene Zeilen: ' + lines + more;
      skipHint.classList.remove('hidden');
    } else {
      skipHint.classList.add('hidden');
    }
  }
  // v0.8.29: Strategie-Auswahl NUR bei Duplikaten anzeigen. Bei 0 Duplikaten
  // ist die Frage „Wie mit Duplikaten umgehen?" sinnlos (alle Zeilen sind neu)
  // – der Dialog bleibt kompakt (nur Zähler + Importieren).
  document.getElementById('csv-preview-strategy').classList.toggle('hidden', preview.duplicates === 0);
  // Strategie-Default: Duplikate überspringen (konservativ, nichts geht verloren).
  dlg.querySelector('input[name="csv-strategy"][value="skip"]').checked = true;
  const importBtn = document.getElementById('csv-preview-import');
  importBtn.disabled = preview.rows === 0;
  importBtn.textContent = preview.rows === 0 ? 'Keine Zeilen' : 'Importieren';
  let settled = false;
  const finish = async (strategy) => {
    if (settled) return;
    settled = true;
    if (dlg.open) dlg.close();
    if (strategy) {
      const res = await appApi.importCsv(state.set, file, strategy);
      const parts = [`Import: ${res.imported} neu (Set ${state.set})`];
      if (res.skipped) parts.push(res.skipped + ' Duplikate übersprungen');
      if (res.overwritten) parts.push(res.overwritten + ' überschrieben');
      // v1.0.0-rc5 (Issue #5): Übersprungene Zeilen (zu wenige Spalten)
      // sichtbar melden – bisher still.
      if (res.skippedRows) parts.push(res.skippedRows + ' Zeile(n) übersprungen (zu wenige Spalten)');
      toast(parts.join(' · '), res.skippedRows ? 'warn' : 'ok');
      await refreshAddresses();
    }
  };
  dlg.addEventListener('close', () => finish(null), { once: true });
  document.getElementById('csv-preview-cancel').onclick = () => finish(null);
  importBtn.onclick = () => {
    const sel = dlg.querySelector('input[name="csv-strategy"]:checked');
    finish(sel ? sel.value : 'skip');
  };
  dlg.showModal();
}

// v0.8.31: „Alles löschen" – leert das AKTIVE Set (A oder B). Zerstörende
// Aktion, daher Bestätigungs-Dialog mit explizitem Hinweis, dass die Daten
// danach NUR über ein Backup wiederhergestellt werden können. Der Button
// wirkt immer auf das Set, das gerade angezeigt wird (state.set).
async function onClearSet() {
  const set = state.set;
  const count = (state.addresses[set] || []).length;
  const name = set === 'A' ? 'Set A (Außendienstler)' : 'Set B (Kunden)';
  if (count === 0) {
    toast(`${name} ist bereits leer.`, 'err');
    return;
  }
  const ok = await confirmDialog({
    title: `Alles löschen – ${name}`,
    text:
      `Wirklich ALLE ${count} Adressen von ${name} löschen?\n\n` +
      `Diese Aktion kann nicht rückgängig gemacht werden. Die Daten sind ` +
      `danach nur über ein Backup wiederherstellbar (Reiter „Daten" → ` +
      `Backup → Wiederherstellen).`,
    okText: `Alle ${count} löschen`,
  });
  if (!ok) return;
  const btn = document.getElementById('btn-clear-set');
  btn.disabled = true;
  try {
    const deleted = await appApi.clearSet(set);
    await refreshAddresses();
    toast(`${deleted} Adressen aus ${name} gelöscht.`, 'ok');
  } catch (err) {
    toast('Fehler beim Löschen: ' + (err && err.message ? err.message : err), 'err');
  } finally {
    btn.disabled = false;
  }
}

// v0.8.20: Geocodet den EINZELNEN Fall (Zielscheiben-Klick in der
// Adressliste). Wenn die Adresse bereits geocodet ist (inkl. manueller
// Pin), wird vor dem Überschreiben gefragt.
async function onGeocodeSingle(a) {
  const isGeocoded = (a.geocode_status === 'confirmed' || a.geocode_status === 'interpolated' || a.geocode_status === 'manual')
    && a.lat != null && a.lon != null;
  if (isGeocoded) {
    const how = a.geocode_status === 'manual' ? 'manueller Pin' : 'geocodet';
    // v0.8.24: App-Dialog statt natives window.confirm (Windows-Style).
    const ok = await confirmDialog({
      title: 'Kodierung überschreiben',
      text: `„${a.ext_id || '#' + a.id}" ist bereits ${how}. Soll die vorhandene Kodierung wirklich überschrieben werden?`,
      okText: 'Überschreiben',
    });
    if (!ok) return;
  }
  const res = await appApi.geocodeSingle(a.id);
  if (res.status === 'exact') {
    toast(`Geocodet: ${res.address.ext_id || '#' + res.address.id}`, 'ok');
  } else if (res.status === 'multiple') {
    const chosen = await promptGeoChoice(res.address, res.results);
    if (chosen) {
      await appApi.confirmAddress(res.address.id, chosen);
      toast(`Geocodet: ${res.address.ext_id || '#' + res.address.id}`, 'ok');
    }
  } else {
    toast(`Nicht gefunden: ${a.ext_id || '#' + a.id} (Grund in der Diagnose 🔎)`, 'warn');
  }
  await refreshAddresses();
}

// v0.8.20: Abfrage beim Gesamt-Geocoding, wenn bereits Kodierungen
// vorhanden sind. -> Promise<true (alle neu) | false (nur offene) | null (abbrechen)>
function confirmGeoOverwrite(count) {
  return new Promise((resolve) => {
    const dlg = document.getElementById('dlg-geo-overwrite');
    document.getElementById('geo-overwrite-text').textContent =
      `${count} Adresse(n) haben bereits eine Kodierung (inkl. manueller Pins). Was soll geschehen?`;
    let settled = false;
    const finish = (v) => {
      if (settled) return;
      settled = true;
      if (dlg.open) dlg.close();
      resolve(v);
    };
    // Escape/Backdrop schließt den Dialog -> Abbrechen.
    dlg.addEventListener('close', () => finish(null), { once: true });
    document.getElementById('geo-overwrite-open').onclick = () => finish(false);
    document.getElementById('geo-overwrite-all').onclick = () => finish(true);
    document.getElementById('geo-overwrite-cancel').onclick = () => finish(null);
    dlg.showModal();
  });
}

// v0.8.23: Geocoding-Fortschritt anzeigen (Balken + Text). p = { set,
// processed, total } vom Main-Prozess (alle 200 Adressen, s. services.js).
function showGeoProgress(p) {
  const wrap = document.getElementById('geo-progress');
  const bar = wrap.querySelector('.bar');
  const text = document.getElementById('geo-phase');
  const pct = p.total ? Math.round((p.processed / p.total) * 100) : 0;
  wrap.classList.remove('hidden');
  text.classList.remove('hidden');
  bar.style.width = pct + '%';
  text.textContent = `Geocoding ${p.set}: ${p.processed}/${p.total} Adressen`;
}

// v0.8.23: Geocoding-Fortschritt ausblenden + Button wieder freigeben.
function hideGeoProgress() {
  const wrap = document.getElementById('geo-progress');
  const text = document.getElementById('geo-phase');
  const btn = document.getElementById('btn-geocode');
  wrap.classList.add('hidden');
  text.classList.add('hidden');
  wrap.querySelector('.bar').style.width = '0';
  btn.disabled = false;
  btn.textContent = '🎯 Geocoden (beide Sets)';
}

async function onGeocodeSet() {
  const btn = document.getElementById('btn-geocode');
  if (btn.disabled) return;   // v0.8.23: Lauf in Arbeit -> Doppelklick ignorieren
  // v0.8.20: Wenn bereits Kodierungen vorhanden sind (beide Sets), wird
  // gefragt: nur offene geocodieren / alle neu geocodieren (überschreiben)
  // / abbrechen.
  const all = [...(state.addresses.A || []), ...(state.addresses.B || [])];
  const already = all.filter((a) =>
    (a.geocode_status === 'confirmed' || a.geocode_status === 'interpolated' || a.geocode_status === 'manual')
    && a.lat != null && a.lon != null).length;
  let force = false;
  if (already > 0) {
    const choice = await confirmGeoOverwrite(already);
    if (choice === null) return;   // abgebrochen
    force = choice;
  }
  // v0.8.23: Button sperren + Fortschritt zeigen (Batch-Transaktionen, s.
  // main.js). try/finally stellt beides sicher, auch bei Fehler.
  btn.disabled = true;
  btn.textContent = '⏳ Geocodiere…';
  try {
    // v0.8.17: BEIDE Sets (A + B) werden geocodiert, BEVOR geprüft wird, wie
    // viele offen sind. Bisher: nur das aktive Set wurde geocodet, aber die
    // Meldung "X Adressen haben noch keine Koordinaten" zählte ALLE offenen
    // Adressen aus A+B -> das andere Set wurde als "noch nicht geocodet"
    // gezählt, obwohl der Lauf darüber noch gar nicht gelaufen war. Jetzt:
    // erst beide Sets geocodieren, dann die (korrekte) Zahl zeigen.
    // v0.8.20: force=true -> alle neu geocodieren (bestehende überschreiben).
    const resA = await appApi.geocodeSet('A', force);
    const resB = await appApi.geocodeSet('B', force);
    const res = {
      done: resA.done + resB.done,
      pending: resA.pending + resB.pending,
      multiple: [...resA.multiple, ...resB.multiple],
      failed: [...resA.failed, ...resB.failed],
      geoStreets: resA.geoStreets || resB.geoStreets,
    };
    // v0.8.3: Klare Fehler-UX. Wenn der Index leer ist, hilft nur ein Rebuild
    // (der neue Filter für Straßen ohne Adressdaten wirkt erst beim Bauen).
    // Sonst: pro Adresse den Grund zeigen (Straße nicht gefunden vs. keine
    // Hausnummern-Daten), damit der Nutzer weiß, was fehlt.
    let msg = `Geocoding: ${res.done} erledigt (beide Sets)`;
    if (res.pending > 0) {
      if (!res.geoStreets) {
        msg += ', ' + res.pending + ' nicht gefunden – Geocoding-Index ist LEER. ' +
          'Bitte „Daten aktualisieren“ (Daten-Tab) oder den Assistenten ausführen, ' +
          'damit der Index automatisch gebaut wird.';
      } else {
        const reasons = {};
        for (const f of (res.failed || [])) reasons[f.reason] = (reasons[f.reason] || 0) + 1;
        const why = Object.entries(reasons).map(([k, n]) => {
          const t = k === 'street_not_found' ? 'Straße nicht in OSM-Daten'
            : k === 'no_house_number' ? 'Straße ohne Hausnummern-Daten' : k;
          return t + ' (' + n + ')';
        }).join(', ');
        msg += ', ' + res.pending + ' nicht gefunden (' + why + ')';
      }
    }
    toast(msg, res.pending ? 'warn' : 'ok');
    await refreshAddresses();
    // Uneindeutige Adressen nacheinander abfragen.
    for (const item of res.multiple) {
      const chosen = await promptGeoChoice(item.address, item.results);
      if (chosen) {
        await appApi.confirmAddress(item.address.id, chosen);
        await refreshAddresses();
      }
    }
    // v0.8.4: Noch offene Adressen -> OFFLINE per PLZ-Vorsilbe das fehlende
    // Bundesland ermitteln und das Nachladen (Geofabrik) anbieten.
    // v0.8.17: Jetzt korrekt, weil beide Sets geocodiert wurden.
    await maybeOfferBundeslaender();
  } finally {
    hideGeoProgress();
  }
}

function statusDot(a) {
  // PUNKT 5: "confirmed"/"interpolated" ohne Koordinaten ist ein veralteter
  // Zustand (kein Pin, keine Route möglich) -> als "offen" anzeigen, damit
  // der Nutzer sieht, dass ein erneutes Geocoding nötig ist.
  // v0.8.13: 'manual' (manuell gesetzter Pin) ist ein geocodeter Zustand.
  const hasCoords = a.lat != null && a.lon != null;
  if (a.geocode_status === 'confirmed' && hasCoords) return 'ok';
  if (a.geocode_status === 'interpolated' && hasCoords) return 'ok';
  if (a.geocode_status === 'manual' && hasCoords) return 'ok';
  if (a.geocode_status === 'multiple') return 'multiple';
  if (a.geocode_status === 'not_found') return 'fail';
  return 'pending';
}

function renderAddressList() {
  const list = document.getElementById('addr-list');
  const all = state.addresses[state.set] || [];
  // PUNKT 8: Suchmaske – filtert nach ID, Straße, PLZ, Ort (alle Teile des
  // Begriffs müssen vorkommen, Groß-/Kleinschreibung egal).
  const q = state.addrSearch;
  let items = q
    ? all.filter((a) => {
        const hay = [a.ext_id, a.street, a.plz, a.ort].filter((v) => v != null).join(' ').toLowerCase();
        return q.split(/\s+/).every((part) => hay.includes(part));
      })
    : all;
  // v1.0.0-rc7 (Issue #7): Filter "nicht geocodiert" – nur Adressen ohne
  // gültige Koordinaten (statusDot !== 'ok': offen, mehrere Treffer,
  // nicht gefunden, oder geocodet ohne Koordinaten). Greift für beide
  // Sets (das aktive Set wird per switchSet gewechselt).
  if (state.addrFilterUngeocoded) {
    items = items.filter((a) => statusDot(a) !== 'ok');
  }
  const countEl = document.getElementById('addr-search-count');
  if (countEl) {
    if (q || state.addrFilterUngeocoded) {
      countEl.textContent = items.length + ' von ' + all.length;
      countEl.classList.remove('hidden');
    } else {
      countEl.classList.add('hidden');
    }
  }
  list.innerHTML = '';
  for (const a of items) {
    const el = document.createElement('div');
    el.className = 'addr-item';
    // v0.8.18: data-id statt pro-Button-Listener – der zentrale
    // #addr-list-Listener (Event-Delegation) liest die Adresse daraus.
    el.dataset.id = a.id;
    const dot = statusDot(a);
    // v0.8.13: Manuell gesetzte Pins werden klar als „manuell" markiert.
    const statusText = (a.geocode_status === 'manual' && a.lat != null)
      ? 'manuell'
      : { ok: 'geocodet', pending: 'offen', multiple: 'mehrere Treffer', fail: 'nicht gefunden' }[dot] || dot;
    el.innerHTML = `
      <span class="dot ${dot}"></span>
      <div class="info">
        <!-- v0.8.20: Klick auf den Namen = Standort anzeigen (filtern). -->
        <div class="id" title="Standort anzeigen">${esc(a.ext_id || '#' + a.id)}</div>
        <div class="sub">${esc(a.street)} · ${esc(a.plz || '')} ${esc(a.ort || '')} · ${statusText}</div>
      </div>
      <div class="actions">
        <!-- v0.8.20: Zielscheibe = geocoden des EINZELNEN Falls (vorher:
             Standort anzeigen; das geht jetzt per Klick auf den Namen). -->
        <button class="iconbtn" data-act="geocode" title="Diese Adresse geocoden">🎯</button>
        ${dot !== 'ok' ? '<button class="iconbtn" data-act="diag" title="Warum ist diese Adresse offen? (Diagnose)">🔎</button>' : ''}
        <!-- v0.8.13: Manueller Pin (Backup, falls Geocoding nicht klappt). -->
        <button class="iconbtn" data-act="pin" title="Pin manuell auf der Karte setzen">🖐</button>
        <button class="iconbtn" data-act="edit" title="Bearbeiten">✏️</button>
        <button class="iconbtn" data-act="del" title="Löschen">🗑</button>
      </div>`;
    list.appendChild(el);
  }
  if (items.length === 0) {
    list.innerHTML = q
      ? '<div class="hint">Keine Adressen für diese Suche.</div>'
      : state.addrFilterUngeocoded
        ? '<div class="hint">Keine nicht geocodierten Adressen.</div>'
        : '<div class="hint">Keine Adressen. CSV importieren oder manuell anlegen.</div>';
  }
}

function openAddrDialog(a) {
  const dlg = document.getElementById('dlg-addr');
  document.getElementById('dlg-addr-title').textContent = a ? 'Adresse bearbeiten' : 'Adresse anlegen (Set ' + state.set + ')';
  document.getElementById('f-ext_id').value = a ? (a.ext_id || '') : '';
  document.getElementById('f-street').value = a ? a.street : '';
  document.getElementById('f-plz').value = a ? (a.plz || '') : '';
  document.getElementById('f-ort').value = a ? (a.ort || '') : '';
  dlg.dataset.editId = a ? a.id : '';
  dlg.showModal();
  // Fokus explizit in das erste Feld setzen. In manchen Electron/Chromium-
  // Versionen (z. B. Electron 33 / Chromium 130) übernimmt showModal() den
  // Fokus nicht zuverlässig (Fenster öffnet sich, aber kein Cursor / kein
  // Tippen möglich). rAF + setTimeout(0) als doppelte Absicherung.
  const focusFirst = () => {
    const first = document.getElementById('f-ext_id');
    if (first && document.activeElement !== first) first.focus();
  };
  requestAnimationFrame(focusFirst);
  setTimeout(focusFirst, 0);
}

document.getElementById('dlg-addr-save').addEventListener('click', async () => {
  const fields = {
    ext_id: document.getElementById('f-ext_id').value.trim(),
    street: document.getElementById('f-street').value.trim(),
    plz: document.getElementById('f-plz').value.trim(),
    ort: document.getElementById('f-ort').value.trim(),
  };
  if (!fields.street) { toast('Straße ist erforderlich', 'err'); return; }
  const id = document.getElementById('dlg-addr').dataset.editId;
  if (id) await appApi.updateAddress(parseInt(id, 10), fields);
  else await appApi.createAddress(state.set, fields);
  document.getElementById('dlg-addr').close();
  await refreshAddresses();
});
document.getElementById('dlg-addr-cancel').addEventListener('click', () =>
  document.getElementById('dlg-addr').close());

// --- v0.8.9: Diagnose auf Abruf („Warum offen?") ---------------------------
// Das Lauf-Log (geocodeSet) erklärt nur Adressen, die im LETZTEN Lauf
// fehlgeschlagen sind. Eine Adresse, die „offen" ist aber nicht im Log
// steht, war damit unerklärbar (Nutzer-Report: Richard-Wagner-Straße 2b).
// Hier führt die App die Diagnose für genau diese Adresse aus und zeigt sie
// an (Suchstufen, Index-Statistik, PLZ-Grenz-Zuordnung, ähnliche Straßen).
async function openGeoDiag(a) {
  const dlg = document.getElementById('dlg-geodiag');
  const addrEl = document.getElementById('geodiag-addr');
  const linesEl = document.getElementById('geodiag-lines');
  const hintEl = document.getElementById('geodiag-hint');
  addrEl.textContent = (a.ext_id ? a.ext_id + ' · ' : '') + a.street +
    (a.plz ? ' · ' + a.plz : '') + (a.ort ? ' ' + a.ort : '');
  linesEl.textContent = 'Wird geladen…';
  hintEl.classList.add('hidden');
  dlg.showModal();
  try {
    const res = await appApi.geocodeDiagnose(a.id);
    linesEl.textContent = res.lines.join('\n');
    // Log-Pfad-Hinweis (falls verfügbar), damit der Nutzer die Datei findet.
    try {
      const d = await appApi.dataStatus();
      if (d && d.logPath) {
        hintEl.innerHTML = 'Die Diagnose wurde zusätzlich in <code>' + esc(d.logPath) +
          '</code> geschrieben (Geocoding-Log, für Support teilbar).';
        hintEl.classList.remove('hidden');
      }
    } catch { /* Hinweis optional – kein Crash. */ }
  } catch (e) {
    linesEl.textContent = 'Fehler: ' + e.message;
  }
}
document.getElementById('geodiag-close').addEventListener('click', () =>
  document.getElementById('dlg-geodiag').close());

// --- v0.8.13: Manueller Pin (Backup, falls Geocoding nicht klappt) ---------
// Der Nutzer setzt den Pin selbst auf der Karte: Dialog mit Mini-Karte, ein
// Klick setzt/verschiebt den Marker, „Pin speichern" schreibt lat/lon +
// geocode_status='manual'. Ein manuell gesetzter Pin wird vom Geocoding NICHT
// überschrieben (geocodeSet zählt 'manual' als erledigt, s. services.js).
// Muster wie promptGeoChoice: Karte erst NACH showModal() anlegen (Container
// wäre vorher 0×0), makeCachedTileLayer, close-Listener räumt die Map auf.
function openManualPin(a) {
  if (typeof L === 'undefined') { toast('Karte nicht verfügbar', 'err'); return; }
  const dlg = document.getElementById('dlg-manual-pin');
  document.getElementById('manual-pin-addr').textContent =
    (a.ext_id ? a.ext_id + ' · ' : '') + a.street +
    (a.plz ? ' · ' + a.plz : '') + (a.ort ? ' ' + a.ort : '');
  const coordsEl = document.getElementById('manual-pin-coords');
  coordsEl.classList.add('hidden');
  coordsEl.textContent = '';
  const saveBtn = document.getElementById('manual-pin-save');
  saveBtn.disabled = true;

  // Map der vorherigen Abfrage entsorgen (Dialog wird wiederverwendet).
  if (dlg.__pinMap) { dlg.__pinMap.remove(); dlg.__pinMap = null; }
  const mapEl = document.getElementById('manual-pin-map');
  mapEl.innerHTML = '';

  // Beim Schließen (Speichern/Abbrechen/Escape) die Map aufräumen.
  dlg.addEventListener('close', () => {
    if (dlg.__pinMap) { dlg.__pinMap.remove(); dlg.__pinMap = null; }
    mapEl.innerHTML = '';
  }, { once: true });

  document.getElementById('manual-pin-cancel').onclick = () => dlg.close();
  saveBtn.onclick = async () => {
    const lat = dlg.__pinLat, lon = dlg.__pinLon;
    if (lat == null || lon == null) return;
    // v0.8.20: Wenn die Adresse bereits geocodet ist, wird vor dem
    // Überschreiben mit dem manuellen Pin gefragt.
    const isGeocoded = (a.geocode_status === 'confirmed' || a.geocode_status === 'interpolated' || a.geocode_status === 'manual')
      && a.lat != null && a.lon != null;
    if (isGeocoded) {
      // v0.8.24: App-Dialog statt natives window.confirm (Windows-Style).
      const ok = await confirmDialog({
        title: 'Kodierung überschreiben',
        text: `„${a.ext_id || '#' + a.id}" ist bereits geocodet. Soll die vorhandene Kodierung durch den manuellen Pin überschrieben werden?`,
        okText: 'Überschreiben',
      });
      if (!ok) return;
    }
    await appApi.manualPin(a.id, lat, lon);
    dlg.close();
    toast('Pin gespeichert: ' + (a.ext_id || '#' + a.id), 'ok');
    await refreshAddresses();
  };

  dlg.showModal();

  // Karte erst NACH showModal() anlegen (s. o.). Startpunkt: bestehende
  // Koordinaten der Adresse, sonst die aktuelle Kartenansicht.
  const map = L.map(mapEl, { zoomControl: true, attributionControl: false });
  dlg.__pinMap = map;
  makeCachedTileLayer().addTo(map);
  const hasCoords = a.lat != null && a.lon != null;
  const center = hasCoords ? [a.lat, a.lon] : (state.map ? state.map.getCenter() : [51.1, 10.2]);
  const zoom = hasCoords ? 15 : (state.map ? state.map.getZoom() : 6);
  map.setView(center, zoom);

  const pinIcon = L.divIcon({
    className: '',
    html: '<div class="manual-pin-marker">🖐</div>',
    iconSize: [28, 28], iconAnchor: [14, 14],
  });
  let marker = null;
  map.on('click', (e) => {
    // Leaflet: e.latlng hat lat/lng (NICHT lon) – daher explizit umbenennen.
    const lat = e.latlng.lat, lon = e.latlng.lng;
    if (marker) marker.setLatLng([lat, lon]);
    else marker = L.marker([lat, lon], { icon: pinIcon, zIndexOffset: 1000 }).addTo(map);
    dlg.__pinLat = lat; dlg.__pinLon = lon;
    coordsEl.textContent = lat.toFixed(6) + ', ' + lon.toFixed(6);
    coordsEl.classList.remove('hidden');
    saveBtn.disabled = false;
  });
}

// --- Geocoding-Abfrage -----------------------------------------------------
// Punkt 5: Statt Roh-Koordinaten (hilft dem Anwender nicht) zeigt der Dialog
// einen Kartenausschnitt mit nummerierten Kandidaten-Markern UND eine
// strukturierte Liste (Straße/Hausnr + PLZ/Ort). Nummer in Liste und auf der
// Karte stimmen überein; Hover hebt beide Seiten hervor.
function promptGeoChoice(address, results) {
  return new Promise((resolve) => {
    // v1.0.0-rc6 (Issue #6): Ungültige Koordinaten (null/NaN/undefined)
    // filtern — ein einziger solcher Kandidat würde fitBounds auf ein
    // NaN-Center setzen -> Leaflet wirft "Attempted to load an infinite
    // number of tiles" (unhandled Promise, UI-Fehler-Box).
    const valid = results.filter((r) =>
      Number.isFinite(r.lat) && Number.isFinite(r.lon));
    const dlg = document.getElementById('dlg-geo');
    document.getElementById('dlg-geo-q').textContent =
      `Mehrere Treffer für „${address.street}“ (${address.plz} ${address.ort}):` +
      (valid.length < results.length
        ? ` (${results.length - valid.length} ohne gültige Koordinaten ausgeblendet)`
        : '');

    // --- Strukturierte Kandidaten-Liste (keine Roh-Koordinaten) ---
    const opts = document.getElementById('dlg-geo-opts');
    opts.innerHTML = '';
    valid.forEach((r, i) => {
      const b = document.createElement('button');
      b.className = 'geo-opt';
      b.innerHTML = `
        <span class="geo-num">${i + 1}</span>
        <span class="geo-txt">
          <span class="geo-main">${esc(r.street)} ${esc(r.number || '')}</span>
          <span class="sub">${esc(r.plz || '')} ${esc(r.ort || '')}${r.interpolated ? ' · (interpoliert)' : ''}</span>
        </span>`;
      opts.appendChild(b);
    });

    // --- Kartenausschnitt mit nummerierten Markern ---
    // Map der vorherigen Abfrage entsorgen (Dialog wird wiederverwendet).
    if (dlg.__geoMap) { dlg.__geoMap.remove(); dlg.__geoMap = null; }
    const mapEl = document.getElementById('dlg-geo-map');
    mapEl.innerHTML = '';

    let settled = false;
    const finish = (r) => {
      if (settled) return;
      settled = true;
      if (dlg.__geoMap) { dlg.__geoMap.remove(); dlg.__geoMap = null; }
      mapEl.innerHTML = '';
      if (dlg.open) dlg.close();
      resolve(r);
    };
    // Escape/Backdrop schließt den Dialog ebenfalls: ohne diesen Listener
    // würde das Promise nie settle und der Geocoding-Loop hängen bleiben.
    dlg.addEventListener('close', () => finish(null), { once: true });

    opts.querySelectorAll('.geo-opt').forEach((b, i) => {
      b.addEventListener('click', () => finish(valid[i]));
    });
    document.getElementById('dlg-geo-cancel').onclick = () => finish(null);

    dlg.showModal();

    // Karte erst NACH showModal() anlegen: vorher ist der Dialog display:none,
    // der Container hat Größe 0×0 und Leaflet könnte die Größe nicht berechnen.
    // v1.0.0-rc6 (Issue #6): Die Karte ist SEKUNDÄR (die Liste ist die
    // Auswahl) — ein Karten-Fehler darf den Dialog/Loop NICHT abbrechen.
    // Deshalb try/catch: bei einem Leaflet-Fehler bleibt der Dialog offen,
    // die Liste funktioniert, und der Fehler landet in der Diagnose.
    try {
      const map = L.map(mapEl, { zoomControl: true, attributionControl: false });
      dlg.__geoMap = map;
      makeCachedTileLayer().addTo(map);
      // v1.0.0-rc6 (Issue #6): Alle Punkte auf (nahezu) derselben Koordinate
      // (gleiche Hausnummer, mehrere OSM-Knoten) -> fitBounds mit
      // flächengleichen Bounds ist degeneriert. Dann fix auf den Punkt
      // zoomen (setView) statt fitBounds.
      const pts = valid.map((r) => [r.lat, r.lon]);
      const samePoint = pts.every((p) =>
        Math.abs(p[0] - pts[0][0]) < 1e-7 && Math.abs(p[1] - pts[0][1]) < 1e-7);
      if (samePoint) {
        map.setView(pts[0], 18);
      } else {
        map.fitBounds(L.latLngBounds(pts), { padding: [24, 24], maxZoom: 16 });
      }
      valid.forEach((r, i) => {
        const icon = L.divIcon({
          className: '',
          html: `<div class="geo-pin">${i + 1}</div>`,
          iconSize: [22, 22], iconAnchor: [11, 11],
        });
        L.marker([r.lat, r.lon], { icon, zIndexOffset: 1000 }).addTo(map);
      });

      // Hover: Listenzeile hebt den passenden Karten-Marker hervor.
      const pins = [...mapEl.querySelectorAll('.geo-pin')];
      opts.querySelectorAll('.geo-opt').forEach((b, i) => {
        b.addEventListener('mouseenter', () => pins[i] && pins[i].classList.add('hot'));
        b.addEventListener('mouseleave', () => pins[i] && pins[i].classList.remove('hot'));
      });
    } catch (e) {
      // Karte fehlgeschlagen (z. B. Leaflet "infinite number of tiles"):
      // Dialog + Liste bleiben nutzbar, Fehler in die Diagnose-Log-Datei.
      try {
        if (window.api && typeof window.api.diagLog === 'function') {
          window.api.diagLog('Geo-Dialog-Karte: ' + (e && e.message ? e.message : e));
        }
      } catch { /* egal */ }
      if (dlg.__geoMap) { dlg.__geoMap.remove(); dlg.__geoMap = null; }
      mapEl.innerHTML = '<div class="geo-map-fallback">Karte nicht verfügbar – Auswahl über die Liste unten.</div>';
    }

    // Fokus auf die erste Option (Tastaturbedienung: Tab/Enter).
    // rAF + setTimeout(0) als doppelte Absicherung (s. openAddrDialog).
    const focusFirst = () => {
      const first = opts.querySelector('.geo-opt');
      if (first && document.activeElement !== first) first.focus();
    };
    requestAnimationFrame(focusFirst);
    setTimeout(focusFirst, 0);
  });
}
