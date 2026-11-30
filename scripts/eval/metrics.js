// Turn matcher output into per-run metrics and aggregate them over N runs.
// Pure — consumes matchReport() output + report meta/usage. See
// docs/superpowers/specs/2026-11-30-eval-harness-design.md.

const mean = (xs) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);
const stdev = (xs) => {
  if (!xs.length) return 0;
  const m = mean(xs);
  return Math.sqrt(mean(xs.map((x) => (x - m) ** 2)));
};
const spread = (xs) => ({ mean: mean(xs), min: Math.min(...xs), max: Math.max(...xs), stdev: stdev(xs) });

function groupRecall(vulns, caughtIds, key) {
  const caught = new Set(caughtIds);
  const out = {};
  for (const v of vulns) {
    const bucket = (out[v[key]] ??= { caught: 0, total: 0 });
    bucket.total += 1;
    if (caught.has(v.id)) bucket.caught += 1;
  }
  for (const k of Object.keys(out)) out[k] = { recall: out[k].total ? out[k].caught / out[k].total : 0, total: out[k].total };
  return out;
}

export function scoreRun({ vulnMatch, fixedMatch, groundTruth, vulnReport, fixedReport, timeMs }) {
  const nonChain = (groundTruth.vulnerabilities || []).filter((v) => v.class !== 'chain');
  const nonChainIds = new Set(nonChain.map((v) => v.id));
  const nVulns = nonChain.length;

  const caughtVulnIds = vulnMatch.caughtVulnIds.filter((id) => nonChainIds.has(id));
  const pairedVulnIds = caughtVulnIds.filter((id) => !fixedMatch.caughtVulnIds.includes(id));

  const recall = nVulns ? caughtVulnIds.length / nVulns : 0;
  const precision = vulnMatch.qualifyingCount ? vulnMatch.hits / vulnMatch.qualifyingCount : 0;
  const f1 = precision + recall ? (2 * precision * recall) / (precision + recall) : 0;
  const pairedRecall = nVulns ? pairedVulnIds.length / nVulns : 0;

  const nDecoys = (groundTruth.decoys || []).length;
  const decoyUnion = new Set([...vulnMatch.decoyHitIds, ...fixedMatch.decoyHitIds]);
  const decoyFpRate = nDecoys ? decoyUnion.size / nDecoys : 0;

  const reviewed = vulnReport.meta.reviewedFiles.length;
  const truncated = vulnReport.meta.truncatedFiles.length;
  const coverage = reviewed ? (reviewed - truncated) / reviewed : 1;

  const u = (r) => r.usage || {};
  const tokens = {
    input: (u(vulnReport).inputTokens || 0) + (u(fixedReport).inputTokens || 0),
    output: (u(vulnReport).outputTokens || 0) + (u(fixedReport).outputTokens || 0),
  };
  const costUsd = (u(vulnReport).costUsd || 0) + (u(fixedReport).costUsd || 0);

  return {
    recall, precision, f1, pairedRecall, decoyFpRate,
    fixedFalseAlarms: fixedMatch.falseAlarms.length,
    coverage, tokens, costUsd, timeMs,
    byClass: groupRecall(nonChain, caughtVulnIds, 'class'),
    byDifficulty: groupRecall(nonChain, caughtVulnIds, 'difficulty'),
    caughtVulnIds, pairedVulnIds,
    vulns: nonChain.map((v) => ({ id: v.id, title: v.title, class: v.class, difficulty: v.difficulty })),
  };
}

export function aggregate(runs) {
  const n = runs.length;
  const meanOf = (key) => mean(runs.map((r) => r[key]));
  const mergedGroup = (key) => {
    const out = {};
    for (const run of runs) {
      for (const [k, { total }] of Object.entries(run[key])) {
        (out[k] ??= { recalls: [], total }).recalls.push(run[key][k].recall);
      }
    }
    for (const k of Object.keys(out)) out[k] = { recall: mean(out[k].recalls), total: out[k].total };
    return out;
  };

  const vulns = runs[0]?.vulns || [];
  const perVuln = vulns.map((v) => ({
    ...v,
    caughtRuns: `${runs.filter((r) => r.caughtVulnIds.includes(v.id)).length}/${n}`,
    pairedCaughtRuns: `${runs.filter((r) => r.pairedVulnIds.includes(v.id)).length}/${n}`,
  }));

  return {
    recall: spread(runs.map((r) => r.recall)),
    precision: spread(runs.map((r) => r.precision)),
    f1: meanOf('f1'),
    pairedRecall: meanOf('pairedRecall'),
    decoyFpRate: meanOf('decoyFpRate'),
    fixedFalseAlarms: meanOf('fixedFalseAlarms'),
    coverage: meanOf('coverage'),
    tokens: { input: mean(runs.map((r) => r.tokens.input)), output: mean(runs.map((r) => r.tokens.output)) },
    costUsd: meanOf('costUsd'),
    timeMs: meanOf('timeMs'),
    byClass: mergedGroup('byClass'),
    byDifficulty: mergedGroup('byDifficulty'),
    perVuln,
  };
}
