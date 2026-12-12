import { readFileSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { directory, stepBudget, type Plan, type Scenario } from './plan.js';
import type { Attempt, Finding, Verdict } from './checks.js';

const impactOrder = { high: 0, medium: 1, low: 2 };
const statusOrder = { broken: 0, unclear: 1, kept: 2 };

export function resultReport(id: string, plan: Plan, findings: Finding[], chromium: string, elapsedMs: number) {
  const { config, promises, usage } = plan;
  const results = findings.map(f => ({ ...promises[f.number - 1]!, ...f })).sort((a, b) =>
    impactOrder[a.impact] - impactOrder[b.impact] || statusOrder[a.verdict] - statusOrder[b.verdict]);
  const count = (status: Verdict) => results.filter(f => f.verdict === status).length;
  const limitations = [
    ...(usage.model === 'offline fixture' ? ['Extraction and planning used a fixed tool-call fixture. No live model was tested.'] : []),
    config.mode === 'demo' ? 'Only the local demo was tested. No customer staging site or production account was used.'
      : 'Only allowlisted reads and local UI effects were permitted. Server writes were blocked.',
    'Fixed times change the browser clock, not server time. These checks cannot prove billing, refunds or message delivery.',
    'Verdicts cover only the quoted copy, approved cases and observed UI. A two-member check is not a load test.',
  ];
  return {
    id, app: config.app, origin: config.origin, mode: config.mode, role: config.role,
    finishedAt: new Date().toISOString(), chromium, elapsedMs, usage, limits: config.limits,
    reservedSteps: stepBudget(config, promises).total,
    totals: { broken: count('broken'), kept: count('kept'), unclear: count('unclear') },
    results, limitations,
  };
}

export type Report = ReturnType<typeof resultReport>;
const html = (s: string) => s.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&#39;');
const badge = (status: Verdict) => `<span class="badge ${status}">${status}</span>`;
const readings = (values: string[]) => values.map(html).join(' &nbsp;+&nbsp; ');

function evidence(dir: string, item: Scenario, attempt: Attempt, label: string) {
  const context = `${html(item.at ?? 'Live clock')} · ${item.zones.map(html).join(' + ')}`;
  const rows = attempt.events.map(event => {
    const observation = event.expected ? `<div class="values"><div><small>Expected</small>${readings(event.expected)}</div>
      <div><small>Observed</small>${event.observed ? readings(event.observed) : 'Not observed'}</div></div>` : '';
    const images = event.screenshots.map((file, i) => {
      const image = readFileSync(join(dir, file)).toString('base64');
      return `<details class="image"><summary>Screenshot ${i + 1} · ${html(item.zones[i]!)}</summary>
        <img loading="lazy" alt="${html(event.action)} for actor ${i + 1}" src="data:image/png;base64,${image}"></details>`;
    }).join('');
    return `<li>${html(event.action)}${observation}${images}</li>`;
  }).join('');
  return `<details class="attempt"><summary><b>${label}</b><code>${context}</code>${badge(attempt.verdict)}</summary>
    <ol>${rows}</ol>${attempt.reason ? `<p>${html(attempt.reason)}</p>` : ''}</details>`;
}

function finding(dir: string, result: Report['results'][number]) {
  const { number, impact, verdict, attempts, cases, replay } = result;
  const counterexample = attempts.findIndex(a => a.verdict === 'broken');
  let mismatch = '';
  if (counterexample !== -1) {
    const event = attempts[counterexample]!.events.at(-1)!;
    const item = cases[counterexample]!;
    mismatch = `<div class="mismatch"><div><small>Expected</small>${readings(event.expected!)}</div>
      <div><small>Observed</small><b>${readings(event.observed!)}</b></div>
      <div><small>First mismatch · Case ${counterexample + 1}</small>${html(item.at ?? item.path)}<br>${item.zones.map(html).join(' + ')}</div></div>`;
  }
  const rows = attempts.map((a, i) => evidence(dir, cases[i]!, a, `Case ${i + 1}`)).join('');
  let regression = '';
  if (replay) {
    const source = readFileSync(join(dir, replay.file), 'utf8');
    regression = `<div class="replay"><b>${replay.confirmed ? 'Confirmed by replay' : 'Not confirmed'}</b>
      <details><summary>Playwright test · ${html(replay.file)}</summary><pre>${html(source)}</pre></details></div>`;
  }
  const rerun = replay?.attempt ? evidence(dir, cases[replay.caseNumber - 1]!, replay.attempt, 'Replay') : '';
  return `<article class="${verdict}">
    <div class="line"><code>P0${number}</code>${badge(verdict)}<span class="impact">${impact} impact</span><code class="source">${html(result.source)}</code></div>
    <blockquote>“${html(result.quote)}”</blockquote><p>${html(result.effect)}</p>
    ${mismatch}<div class="reason">${html(result.reason)}</div>${regression}
    ${rows ? `<details class="traces"><summary>Steps &amp; screenshots <span>${attempts.length} ${attempts.length === 1 ? 'case' : 'cases'}${rerun ? ' + replay' : ''}</span></summary>${rows}${rerun}</details>` : ''}
  </article>`;
}

export function renderReport(report: Report) {
  const { app, id, mode, results, totals, usage, origin } = report;
  const styles = readFileSync(new URL('./report.css', import.meta.url), 'utf8');
  const count = (['broken', 'kept', 'unclear'] as const).map(s =>
    `<div class="${s}"><strong>${totals[s]}</strong>${badge(s)}</div>`).join('');
  const role = html(report.role);
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'">
    <meta name="viewport" content="width=device-width,initial-scale=1">
    <title>${html(app)} · PromiseCheck</title><style>${styles}</style></head><body>
    <header><div class="wrap line"><div class="brand"><svg aria-hidden="true" viewBox="0 0 32 32" width="30" height="30"><path d="M3 6a3 3 0 0 1 3-3h20a3 3 0 0 1 3 3v16a3 3 0 0 1-3 3H14l-8 5v-5a3 3 0 0 1-3-3Z" fill="#155346"/><path d="m9 14 5 5 9-10" stroke="#d0f38a" stroke-width="3" fill="none"/></svg>PromiseCheck</div>
    <code>${mode} / ${id}</code></div></header>
    <main class="wrap"><section class="overview"><div><small>Release report · ${html(report.finishedAt.slice(0, 10))}</small>
    <h1>${html(app)}</h1><code>${html(origin)} · ${role}</code></div><div class="counts">${count}</div></section>
    <div class="line section"><h2>Promises</h2><span>Highest user impact first</span></div>
    ${results.map(r => finding(directory(id), r)).join('')}
    <section class="scope"><h2>Verification limits</h2><ul>${report.limitations.map(l => `<li>${html(l)}</li>`).join('')}</ul>
    <div class="meta">Chromium ${html(report.chromium)} · ${(report.elapsedMs / 1000).toFixed(1)} s · ${report.reservedSteps}/${report.limits.steps} steps reserved · ${html(usage.model)} · $${usage.reservedUsd.toFixed(4)} reserved</div>
    </section></main></body></html>`;
}

export async function saveReport(report: Report) {
  const dir = directory(report.id);
  await writeFile(join(dir, 'report.json'), JSON.stringify(report, null, 2) + '\n', { mode: 0o600 });
  await writeFile(join(dir, 'report.html'), renderReport(report), { mode: 0o600 });
}
