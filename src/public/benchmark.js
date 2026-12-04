// Benchmark scoreboard: renders the eval harness's results JSON (read-only).
const pct = (x) => (x == null ? '—' : `${(x * 100).toFixed(1)}%`);
const show = (id, on) => $(id).classList.toggle('hidden', !on);

function renderVulns(perVuln = []) {
  if (!perVuln.length) { $('vulns').innerHTML = '<p class="faint">No per-vulnerability data.</p>'; return; }
  const rows = perVuln.map((v) => {
    const [k, n] = String(v.caughtRuns || '0/0').split('/');
    const found = Number(k) > 0;
    return `<tr>
      <td>${escapeHtml(v.id)}</td>
      <td>${escapeHtml(v.title || '')}</td>
      <td><span class="chip">${escapeHtml(v.class || '')}</span></td>
      <td>${escapeHtml(v.difficulty || '')}</td>
      <td class="${found ? 'ok' : 'bad'}">${found ? 'found' : 'missed'} ${escapeHtml(v.caughtRuns || '')}</td>
      <td>${escapeHtml(v.pairedCaughtRuns || '')}</td>
    </tr>`;
  }).join('');
  $('vulns').innerHTML = `<table class="data"><thead><tr>
    <th>ID</th><th>Title</th><th>Class</th><th>Difficulty</th><th>Caught</th><th>Paired</th>
    </tr></thead><tbody>${rows}</tbody></table>`;
}

function renderAlarms(falseAlarms = []) {
  $('alarms-count').textContent = `${falseAlarms.length}`;
  if (!falseAlarms.length) { $('alarms').innerHTML = '<p class="faint">None.</p>'; return; }
  $('alarms').innerHTML = falseAlarms.map((a) => `<div class="finding">
    <span class="chip ${escapeHtml(a.severity || '')}">${escapeHtml(a.severity || '')}</span>
    <code>${a.run ? `run ${a.run} · ` : ''}${escapeHtml(a.version || '')}: ${escapeHtml(a.file || '')}:${a.line ?? '?'}</code>
    ${a.decoy ? `<span class="chip warn">decoy ${escapeHtml(a.decoy)}</span>` : ''}
    <span>${escapeHtml(a.message || '')}</span>
  </div>`).join('');
}

function render(data) {
  const empty = !data.results;
  show('empty', empty);
  for (const id of ['summary', 'summary2', 'vulns-panel', 'alarms-panel', 'history-panel']) show(id, !empty);
  if (empty) { $('bench-meta').textContent = ''; return; }

  const r = data.results;
  const a = r.aggregate || {};
  $('bench-title').textContent = `Benchmark — ${r.case ?? ''}`;
  $('bench-meta').textContent = [r.model && `model ${r.model}`, r.runs && `${r.runs} run(s)`,
    r.generatedAt && `generated ${fmtWhen(r.generatedAt)}`].filter(Boolean).join(' · ');

  const spread = (m) => (m && m.min != null ? `min ${pct(m.min)}, max ${pct(m.max)}, sd ${(m.stdev ?? 0).toFixed(3)}` : '');
  $('s-recall').textContent = pct(a.recall?.mean);
  $('s-recall-note').textContent = spread(a.recall);
  $('s-precision').textContent = pct(a.precision?.mean);
  $('s-precision-note').textContent = spread(a.precision);
  $('s-f1').textContent = pct(a.f1);
  $('s-paired').textContent = pct(a.pairedRecall);
  $('s-coverage').textContent = pct(a.coverage);
  $('s-decoy').textContent = pct(a.decoyFpRate);
  $('s-fixedfa').textContent = a.fixedFalseAlarms != null ? `${a.fixedFalseAlarms} on fixed` : '';
  $('s-cost').textContent = fmtCost(a.costUsd);
  $('s-time').textContent = a.timeMs != null ? `${(a.timeMs / 1000).toFixed(1)}s` : '—';

  const vulns = r.perVuln || [];
  $('vulns-count').textContent = `${vulns.filter((v) => Number(String(v.caughtRuns).split('/')[0]) > 0).length}/${vulns.length} caught`;
  renderVulns(vulns);
  renderAlarms(r.falseAlarms || []);

  const history = data.history || [];
  $('history-count').textContent = `${history.length}`;
  $('history').innerHTML = history.length
    ? history.slice().reverse().map((h) => `<li>
        <code>${escapeHtml(h.name)}</code>
        <span class="chip ok">recall ${pct(h.recall)}</span>
        <span class="chip">precision ${pct(h.precision)}</span>
      </li>`).join('')
    : '<li class="faint">None.</li>';
}

async function load() {
  try {
    const res = await api('/api/benchmark');
    if (!res.ok) throw new Error('request failed');
    render(await res.json());
  } catch {
    show('empty', true);
    $('empty').textContent = 'Could not load benchmark results.';
  }
}

load();
