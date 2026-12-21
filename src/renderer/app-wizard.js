'use strict';
// Renderer – Erststart-Wizard (Neuaufbau: Download → Master → Geocoding-Index
// → Routing-Graph → Routing-Service).
// Lade-Reihenfolge (index.html): diag.js → leaflet.js → … → app-wizard.js → app.js.

const wizard = { step: 1, running: false, slugs: [] };

function initWizard() {
  appApi.bundeslaender().then((bls) => {
    const wrap = document.getElementById('wiz-bl-list');
    wrap.innerHTML = ''; // Defensive: vor dem Rendern leeren (kein Duplizieren)
    const checked = new Set(state.settings && state.settings.bundeslaender);
    for (const bl of bls) {
      const label = document.createElement('label');
      label.innerHTML = `<input type="checkbox" value="${bl.slug}" ${checked.has(bl.slug) ? 'checked' : ''}> ${bl.name}`;
      wrap.appendChild(label);
    }
  });
  document.getElementById('wiz-all').addEventListener('click', () => setAllBl(true));
  document.getElementById('wiz-none').addEventListener('click', () => setAllBl(false));
  document.getElementById('wiz-next').addEventListener('click', onWizardNext);
  document.getElementById('wiz-back').addEventListener('click', () => wizardShowStep(1));
  document.getElementById('wiz-later').addEventListener('click', () => {
    // v0.8.9: Nur für die Session unterdrücken (sessionStorage). Beim
    // nächsten Start erscheint der Banner wieder, solange die Daten
    // unvollständig sind (früher: localStorage -> dauerhaft weg).
    sessionStorage.setItem('wizardDismissed', '1');
    document.getElementById('dlg-wizard').close();
  });
}

function setAllBl(v) {
  document.querySelectorAll('#wiz-bl-list input').forEach((i) => (i.checked = v));
}

function wizardShowStep(n) {
  for (let i = 1; i <= 6; i++) {
    document.getElementById('wpane-' + i).classList.toggle('hidden', i !== n);
    const st = document.querySelector('.wstep[data-step="' + i + '"]');
    st.classList.toggle('active', i === n);
    st.classList.toggle('done', i < n);
  }
  wizard.step = n;
  document.getElementById('wiz-back').disabled = n !== 1;
}

async function openWizard() {
  const d = await appApi.dataStatus();
  // Startschritt: falls Master-Daten schon da, mit Geocoding beginnen.
  wizard.step = d.hasMaster ? 4 : 1;
  wizard.running = false;
  const next = document.getElementById('wiz-next');
  next.textContent = 'Weiter';
  next.disabled = false;
  document.getElementById('wiz-dl-log').innerHTML = '';
  document.getElementById('wiz-dl-progress').classList.add('hidden');
  document.querySelector('#wiz-dl-progress .bar').style.width = '0%';
  wizardShowStep(wizard.step);
  document.getElementById('dlg-wizard').showModal();
}

async function onWizardNext() {
  const next = document.getElementById('wiz-next');
  if (wizard.running) return;
  if (wizard.step === 6) { document.getElementById('dlg-wizard').close(); return; }
  if (wizard.step === 1) {
    const slugs = [...document.querySelectorAll('#wiz-bl-list input:checked')].map((i) => i.value);
    if (slugs.length === 0) { toast('Wählen Sie mindestens ein Bundesland', 'err'); return; }
    wizard.slugs = slugs;
  }
  await runWizardPipeline();
}

async function runWizardPipeline() {
  wizard.running = true;
  const next = document.getElementById('wiz-next');
  next.disabled = true;
  next.textContent = 'Arbeite…';
  try {
    if (wizard.step <= 2) {
      wizardShowStep(2);
      document.getElementById('wiz-dl-text').textContent =
        `Lade ${wizard.slugs.length} Bundesländer…`;
      document.getElementById('wiz-dl-progress').classList.remove('hidden');
      const res = await appApi.downloadBundeslaender(wizard.slugs);
      const log = document.getElementById('wiz-dl-log');
      for (const r of res) log.innerHTML += `<div>✓ ${r.slug} (${(r.size / 1048576).toFixed(1)} MB)</div>`;
    }
    if (wizard.step <= 3) {
      wizardShowStep(3);
      await appApi.buildMaster();
    }
    if (wizard.step <= 4) {
      wizardShowStep(4);
      const n = await appApi.buildGeocodeIndex();
      document.querySelector('#wpane-4 .wiz-busy').textContent =
        `✅ ${n} Straßen im Geocoding-Index`;
    }
    if (wizard.step <= 5) {
      wizardShowStep(5);
      await appApi.importGraph();
    }
    wizardShowStep(6);
    await appApi.startRouting();
    wizard.running = false;
    next.textContent = 'Fertig';
    next.disabled = false;
    // v0.8.9: Kein wizardDone-Flag mehr: Der Assistent wird beim Start
    // angeboten, solange die Daten unvollständig sind (hasCompleteData).
    // Nach erfolgreichem Abschluss sind die Daten komplett -> kein Banner.
    await refreshDataStatus();
  } catch (e) {
    wizard.running = false;
    const log = document.getElementById('wiz-dl-log');
    log.innerHTML += `<div style="color:var(--err)">✗ ${esc(e.message)}</div>`;
    toast('Fehler: ' + e.message, 'err');
    next.disabled = false;
    next.textContent = 'Erneut versuchen';
  }
}
