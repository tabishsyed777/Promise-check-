import { existsSync } from 'node:fs';
import { mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { readSource, withBrowser } from './browser.js';
import { checkAll } from './checks.js';
import { approvedPlan, describe, directory, parseConfig, savePlan, stepBudget, type Plan } from './plan.js';
import { propose } from './planner.js';
import { confirm } from './replay.js';
import { resultReport, saveReport } from './report.js';
import { CheckError, Deadline, ensure, messageOf, redact } from './safety.js';

const help = `PromiseCheck · pre-release browser QA

  npm run demo                              Plan the local demo only
  npm run pc -- plan path/to/config.json    Read sources and propose checks
  npm run pc -- run --approve <plan-id>     Execute one reviewed plan

Only run against authorized test environments. Review the quoted copy,
controls, time zones, expected values and limits before approving.`;

function review(id: string, plan: Plan) {
  const { config, usage, promises } = plan;
  const budget = stepBudget(config, promises);
  console.log(`\nPromiseCheck · REVIEW REQUIRED · ${config.app} (${config.mode})`);
  console.log(`Target: ${config.origin} · role: ${config.role} · ${config.accounts.length} test account(s)`);
  console.log(`Planner: ${usage.model} · $${usage.reservedUsd.toFixed(4)} reserved · no model calls during execution`);
  console.log(`Run: ${budget.steps} steps + up to ${budget.replays} replay steps / ${config.limits.steps} · ${config.limits.seconds}s limit`);
  console.log('Page quotes are untrusted data. Two zones in one case mean two parallel actors.');
  for (const [index, claim] of promises.entries()) {
    console.log(`\nP${index + 1} · ${claim.impact.toUpperCase()} · ${config.origin}${claim.source}`);
    console.log(`  ${JSON.stringify(claim.quote)}\n  Impact: ${claim.effect}`);
    if (!claim.cases.length) console.log('  No safe check available; will report unclear.');
    for (const [i, item] of claim.cases.entries()) {
      console.log(`  ${i + 1}. ${item.path} · ${item.at ?? 'live clock'} · ${item.zones.join(' + ')}`);
      console.log(`     ${item.steps.map(describe).join(' → ')}`);
    }
  }
  console.log(`\nStopped before testing. Review ${directory(id)}/plan.json.`);
  console.log(`To approve this exact plan once: npm run pc -- run --approve ${id}`);
}

async function plan(path: string) {
  let data: unknown;
  try { data = JSON.parse(await readFile(path, 'utf8')); }
  catch { throw new CheckError('Cannot read the configuration. Supply a JSON file.'); }
  const config = parseConfig(data);
  const deadline = new Deadline(config.limits.seconds);
  const sources = await withBrowser(config, deadline, false, async session => {
    const pages = [];
    for (const path of config.pages) pages.push(await readSource(session, path));
    return pages;
  });
  const proposal = await propose(config, sources, deadline);
  review(await savePlan(proposal), proposal);
}

async function run(id: string) {
  const plan = await approvedPlan(id);
  const dir = directory(id);
  const shots = join(dir, 'shots');
  ensure(!existsSync(shots), 'This plan has already been used. Review a fresh plan for another run.');
  const start = Date.now();
  const deadline = new Deadline(plan.config.limits.seconds);
  console.log(`\nPromiseCheck · executing reviewed plan ${id}`);
  const { browser, checks } = await withBrowser(plan.config, deadline, true, async session => {
    // Atomically consume approval before the first authenticated navigation.
    await mkdir(shots, { mode: 0o700 });
    return { browser: session.browser.version(), checks: await checkAll(session, plan, dir) };
  });
  const findings = [];
  for (const finding of checks) {
    if (finding.verdict === 'broken') console.log(`P${finding.number} · rerunning counterexample with Playwright…`);
    findings.push(await confirm(id, plan, finding, deadline));
  }
  const report = resultReport(id, plan, findings, browser, Date.now() - start);
  await saveReport(report);
  for (const result of report.results) {
    console.log(`\n${result.impact.toUpperCase()} · ${result.verdict.toUpperCase()} · P${result.number} ${result.source}`);
    console.log(`  ${JSON.stringify(result.quote)}\n  ${result.reason}`);
    const event = result.attempts.find(a => a.verdict === 'broken')?.events.at(-1);
    if (event) console.log(`  Expected: ${JSON.stringify(event.expected)} · observed: ${JSON.stringify(event.observed)}`);
    if (result.replay) console.log(`  Test: ${dir}/${result.replay.file}`);
  }
  const { broken, kept, unclear } = report.totals;
  console.log(`\n${broken} broken · ${kept} kept · ${unclear} unclear · Chromium ${browser}`);
  console.log(`Evidence: ${dir}/report.html and report.json`);
  console.log(`Limits: ${report.limitations.join(' ')}`);
  process.exitCode = broken ? 1 : unclear ? 2 : 0;
}

async function main([command, ...args]: string[]) {
  if (!command || command === '--help' || command === '-h') return console.log(help);
  if (command === 'plan' && args.length === 1) return plan(args[0]!);
  if (command === 'run') {
    ensure(args.length === 2 && args[0] === '--approve', 'Explicit approval is required: run --approve <plan-id>.');
    return run(args[1]!);
  }
  throw new CheckError('Use npm run pc -- --help for command syntax.');
}

main(process.argv.slice(2)).catch(error => {
  console.error('PromiseCheck:', redact(messageOf(error, 'Could not complete the operation. Check the configuration and output directory.')));
  process.exitCode = 2;
});
