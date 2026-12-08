import fs from 'node:fs';
import path from 'node:path';
import { SEVERITY_ORDER } from './config.js';
import { blocksGate } from './findings.js';
import { sumUsage } from './opencodeClient.js';

const SEVERITY_EMOJI = { critical: '🟥', major: '🟧', minor: '🟨', info: '🟦' };

const withGateDefaults = (config) => ({ securityOnly: true, proofGate: false, ...config });

// Display split: status/category/proof decide blocking-vs-lead; severity does
// not (below-gate findings are still listed with the blocking ones, as in P2①).
export const isBlocking = (f, config) => blocksGate(f, { ...withGateDefaults(config), severityGate: 'info' });

/**
 * Aggregate review-unit results into a structured report + markdown.
 * @returns {object} report
 */
export function buildReport({ mode, meta, results, contextWarning, contextSecrets = 0, config, findings: refined, suppression }) {
  const { off, suppressedCount, staleBaseline, pendingSuppressions } = suppression
    ?? { off: false, suppressedCount: 0, staleBaseline: [], pendingSuppressions: [] };
  const findings = [];
  const summaries = [];
  const errors = [];

  for (const r of results) {
    if (!refined) for (const f of r.findings || []) findings.push(f);
    if (r.summary) summaries.push({ label: r.label, summary: r.summary });
    if (r.error) errors.push({ label: r.label, error: r.error });
  }

  if (refined) findings.push(...refined);

  // Suppressed findings stay in `findings` but do not count anywhere below.
  const active = findings.filter((f) => !f.suppressed);
  const counts = { critical: 0, major: 0, minor: 0, info: 0 };
  for (const f of active) counts[f.severity] = (counts[f.severity] || 0) + 1;

  const maxSeverity = highestSeverity(active);
  const gateConfig = withGateDefaults(config);
  const gateFailed = active.some((f) => blocksGate(f, gateConfig));
  const leadCount = active.filter((f) => !isBlocking(f, config)).length;

  return {
    mode,
    generatedAt: new Date().toISOString(),
    model: config.model,
    severityGate: config.severityGate,
    securityOnly: config.securityOnly !== false,
    proofGate: Boolean(config.proofGate),
    meta,
    contextWarning: contextWarning || null,
    counts,
    maxSeverity,
    gateFailed,
    leadCount,
    status: errors.length ? 'incomplete' : 'complete',
    totalFindings: active.length,
    suppressedCount,
    staleBaseline,
    pendingSuppressions,
    suppressionsOff: off,
    usage: priceUsage(sumUsage(results.map(result => result.usage)), config),
    // Secret values replaced before review calls: in each reviewed batch, plus the context once.
    secretsMasked: results.reduce((sum, result) => sum + (result.secretsMasked ?? 0), contextSecrets),
    findings: sortFindings(findings),
    summaries,
    errors,
  };
}

/**
 * Apply a price from config.prices for the model, if one is set. It replaces
 * OpenCode's own cost, and cached input is billed at the input price.
 */
export function priceUsage(usage, config) {
  const price = config.prices?.[config.model];
  if (!price || usage.inputTokens == null) return usage;
  const costUsd = (usage.inputTokens * price.input + usage.outputTokens * price.output) / 1e6;
  return { ...usage, costUsd, partial: Boolean(usage.tokensPartial), priced: 'settings' };
}

function highestSeverity(findings) {
  let max = null;
  for (const f of findings) {
    if (!max || SEVERITY_ORDER.indexOf(f.severity) > SEVERITY_ORDER.indexOf(max)) max = f.severity;
  }
  return max;
}

function sortFindings(findings) {
  return [...findings].sort((a, b) => {
    const s = SEVERITY_ORDER.indexOf(b.severity) - SEVERITY_ORDER.indexOf(a.severity);
    if (s !== 0) return s;
    return String(a.file).localeCompare(String(b.file));
  });
}

/** Warning for files whose over-long lines were clipped before review. */
export function truncationWarning(files) {
  return `Lines over the batch size limit were clipped before review in: ${files.join(', ')}`;
}

/** Render the report as markdown. */
export function renderMarkdown(report) {
  const lines = [];
  lines.push(`# Code Review Report`);
  lines.push('');
  lines.push(`- **Mode:** ${report.mode}`);
  lines.push(`- **Model:** ${report.model}`);
  lines.push(`- **Generated:** ${report.generatedAt}`);
  if (report.meta?.description) lines.push(`- **Scope:** ${report.meta.description}`);
  const gateStatus = report.errors.length ? '⚠️ review incomplete' : report.gateFailed ? '❌ FAILED' : '✅ passed';
  lines.push(`- **Severity gate:** \`${report.severityGate}\` → ${gateStatus}`);
  const { totalTokens, inputTokens, outputTokens, costUsd, partial } = report.usage ?? {};
  const tokens = totalTokens == null
    ? 'Unavailable'
    : `${totalTokens.toLocaleString('en-US')} (${inputTokens.toLocaleString('en-US')} input, ${outputTokens.toLocaleString('en-US')} output)`;
  const cost = costUsd == null ? 'Unavailable' : costUsd.toLocaleString('en-US', {
    style: 'currency', currency: 'USD', maximumFractionDigits: 8,
  });
  lines.push(`- **Tokens:** ${tokens}`);
  lines.push(`- **Estimated review cost (USD):** ${cost}`);
  if (report.usage?.priced === 'settings') lines.push('- The cost uses the price set for this model in the settings.');
  if (partial) lines.push('- Some usage or pricing data was unavailable.');
  if (report.suppressionsOff) lines.push('- **Suppressions:** off (no base to read them from).');
  if (report.secretsMasked) lines.push(`- **Secrets masked:** ${report.secretsMasked} value(s) were replaced before reaching the model.`);
  lines.push('');

  if (report.contextWarning) {
    lines.push(`> ⚠️ **${report.contextWarning}**`);
    lines.push('');
  }
  if (report.meta?.truncatedFiles?.length) {
    lines.push(`> ⚠️ **${truncationWarning(report.meta.truncatedFiles)}**`);
    lines.push('');
  }

  lines.push(`## Summary`);
  lines.push('');
  if (report.errors.length) {
    lines.push(`**Review incomplete.** Failed batches: ${report.errors.length}.`);
  }
  const split = { securityOnly: report.securityOnly, proofGate: report.proofGate };
  const suppressed = report.findings.filter((f) => f.suppressed);
  const active = report.findings.filter((f) => !f.suppressed);
  const blocking = active.filter((f) => isBlocking(f, split));
  const leads = active.filter((f) => !isBlocking(f, split));
  const bc = { critical: 0, major: 0, minor: 0, info: 0 };
  for (const f of blocking) bc[f.severity] = (bc[f.severity] || 0) + 1;
  if (!report.errors.length || report.totalFindings) {
    const scope = report.errors.length ? ' in completed batches' : '';
    lines.push(
      `Found **${blocking.length}** finding(s)${scope}. ` +
        `${bc.critical} critical, ${bc.major} major, ${bc.minor} minor, ${bc.info} info.` +
        (leads.length ? ` Plus ${leads.length} lead(s), not blocking.` : '') +
        (report.suppressedCount > 0 ? ` Plus ${report.suppressedCount} suppressed.` : '')
    );
  }
  lines.push('');

  const renderList = (list) => {
    for (const f of list) {
      const emoji = SEVERITY_EMOJI[f.severity] || '•';
      const loc = f.line ? `${f.file}:${f.line}` : f.file;
      lines.push(`### ${emoji} [${f.severity}] ${loc} — ${f.category}`);
      lines.push('');
      lines.push(f.message);
      if (f.checkedReason) {
        lines.push('');
        lines.push(`**Checker:** ${f.checkedReason}`);
      }
      if (f.suggestion) {
        lines.push('');
        lines.push(`**Suggestion:** ${f.suggestion}`);
      }
      lines.push('');
    }
  };
  if (blocking.length) {
    lines.push(`## Findings`);
    lines.push('');
    renderList(blocking);
  }
  if (leads.length) {
    lines.push(`## Leads (not blocking)`);
    lines.push('');
    renderList(leads);
  }
  if (!active.length && !report.errors.length) {
    lines.push('No issues found. ✅');
    lines.push('');
  }
  if (suppressed.length) {
    lines.push(`## Suppressed (${suppressed.length})`);
    lines.push('');
    for (const f of suppressed) {
      renderList([f]);
      lines.splice(lines.length - 1, 0, '', `**Suppressed:** ${f.suppressed.by} — ${f.suppressed.reason || 'no reason given'}`);
    }
  }
  if (report.staleBaseline?.length) {
    lines.push(`## Stale baseline entries (${report.staleBaseline.length})`);
    lines.push('');
    for (const e of report.staleBaseline) lines.push(`- \`${e.file}\` · ${e.category} · \`${e.code}\``);
    lines.push('');
  }
  if (report.pendingSuppressions?.length) {
    lines.push(`## Suppressions not yet on the base branch (${report.pendingSuppressions.length})`);
    lines.push('');
    lines.push(
      'These suppressions count once they are merged. A small pull request adding ' +
        'this to `.review-baseline.json` unblocks this one.'
    );
    lines.push('');
    lines.push('```json', JSON.stringify(report.pendingSuppressions, null, 2), '```', '');
  }

  if (report.summaries.length) {
    lines.push('## Batch summaries');
    lines.push('');
    for (const { label, summary } of report.summaries) {
      lines.push(`### ${label}`, '', summary, '');
    }
  }

  if (report.errors.length) {
    lines.push(`## Review Errors`);
    lines.push('');
    for (const e of report.errors) lines.push(`- \`${e.label}\`: ${e.error}`);
    lines.push('');
  }

  return lines.join('\n');
}

/** Write report.json and report.md to `outDir`. Returns the file paths. */
export function writeReportFiles(report, outDir = process.cwd()) {
  const jsonPath = path.join(outDir, 'review-report.json');
  const mdPath = path.join(outDir, 'review-report.md');
  fs.writeFileSync(jsonPath, JSON.stringify(report, null, 2));
  fs.writeFileSync(mdPath, renderMarkdown(report));
  return { jsonPath, mdPath };
}
