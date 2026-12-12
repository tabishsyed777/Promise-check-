import { spawn } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { withBrowser } from './browser.js';
import { exercise, sameValues, type Attempt, type Finding } from './checks.js';
import { approvedPlan, directory, type Plan, type Scenario } from './plan.js';
import { Deadline, ensure } from './safety.js';

// Only this fixed template emits code. The approved scenario is JSON data and
// its prefix is checked against the immutable plan again in the test worker.
export function specSource(id: string, number: number, caseNumber: number, item: Scenario) {
  const assertion = item.steps.at(-1);
  ensure(assertion?.op === 'expect', 'Missing regression assertion.');
  const literal = JSON.stringify(item, null, 2).replaceAll('\n', '\n  ');
  return `import { test, expect } from '@playwright/test';
import { replayApproved } from '../../../src/replay.js';

test('P${number} · case ${caseNumber} · ${assertion.id}', async ({}, testInfo) => {
  const actual = await replayApproved('${id}', ${number}, ${caseNumber}, ${literal}, testInfo.outputDir);
  expect(actual).toEqual(${JSON.stringify(assertion.texts.toSorted())});
});
`;
}

export async function replayApproved(id: string, number: number, caseNumber: number, item: Scenario, outputDir: string) {
  const plan = await approvedPlan(id);
  const approved = plan.promises[number - 1]?.cases[caseNumber - 1];
  ensure(approved && isDeepStrictEqual(item, { ...approved, steps: approved.steps.slice(0, item.steps.length) }),
    'This regression no longer matches its approved scenario.');
  const automatic = process.env.PC_CONFIRM === id;
  const dir = automatic ? directory(id) : outputDir;
  await mkdir(join(dir, 'shots'), { recursive: true, mode: 0o700 });
  const end = automatic ? Number(process.env.PC_END) : Infinity;
  const seconds = Math.min(plan.config.limits.seconds, (end - Date.now()) / 1000);
  ensure(seconds > 0, 'No time left to confirm.');
  const attempt = await withBrowser(plan.config, new Deadline(seconds), true, session =>
    exercise(session, item, dir, `replay-p${number}`));
  await writeFile(join(dir, `replay-p${number}.json`), JSON.stringify(attempt, null, 2), { mode: 0o600 });
  const observed = attempt.events.at(-1)?.observed;
  ensure(attempt.verdict !== 'unclear' && attempt.events.length === item.steps.length + 1 && observed,
    'The approved observation was unreachable. See the replay evidence.');
  return observed.toSorted();
}

async function runTest(id: string, file: string, plan: Plan, deadline: Deadline): Promise<number | null> {
  const env: NodeJS.ProcessEnv = { PC_CONFIRM: id, PC_END: String(deadline.end) };
  const keys = ['HOME', 'PATH', 'TMPDIR', 'LANG', 'SystemRoot', 'LD_LIBRARY_PATH', 'PLAYWRIGHT_BROWSERS_PATH'];
  if (plan.config.mode === 'staging') keys.push(...plan.config.accounts);
  for (const k of keys) env[k] = process.env[k];
  const remaining = deadline.remaining();
  const cli = fileURLToPath(import.meta.resolve('@playwright/test/cli'));
  const args = [cli, 'test', `${directory(id)}/${file}`, '--config=playwright.config.ts',
    `--global-timeout=${remaining}`, `--output=${directory(id)}/pw-output`];
  return new Promise(resolve => {
    const child = spawn(process.execPath, args, { stdio: 'ignore', env, timeout: remaining });
    child.once('error', () => resolve(null));
    child.once('exit', code => resolve(code));
  });
}

export function reproduced(first: Attempt, replay: Attempt, code: number | null) {
  const before = first.events.at(-1);
  const after = replay.events.at(-1);
  return code === 1 && first.verdict === 'broken' && replay.verdict === 'broken'
    && first.events.length === replay.events.length && before?.action === after?.action
    && !!before?.expected && !!after?.expected && sameValues(before.expected, after.expected)
    && !!before.observed && !!after.observed && sameValues(before.observed, after.observed);
}

export async function confirm(id: string, plan: Plan, finding: Finding, deadline: Deadline): Promise<Finding> {
  if (finding.verdict !== 'broken') return finding;
  const { number } = finding;
  const index = finding.attempts.findIndex(a => a.verdict === 'broken');
  const first = finding.attempts[index]!;
  const scenario = plan.promises[number - 1]!.cases[index]!;
  // Stop at the first contradiction. Never click downstream of a failed check.
  const item = { ...scenario, steps: scenario.steps.slice(0, first.events.length - 1) };
  const file = `regressions/p${number}.spec.ts`;
  await mkdir(join(directory(id), 'regressions'), { recursive: true, mode: 0o700 });
  await writeFile(join(directory(id), file), specSource(id, number, index + 1, item), { flag: 'wx', mode: 0o600 });
  const code = await runTest(id, file, plan, deadline).catch(() => null);
  const path = join(directory(id), `replay-p${number}.json`);
  const attempt: Attempt | undefined = await readFile(path, 'utf8').then(data => JSON.parse(data)).catch(() => undefined);
  const confirmed = !!attempt && reproduced(first, attempt, code);
  return {
    ...finding,
    verdict: confirmed ? 'broken' : 'unclear',
    reason: confirmed ? 'The generated Playwright test failed on the same observation in a fresh browser.'
      : code === 0 ? 'The Playwright test passed on replay. The first mismatch was not reproducible.'
      : 'The replay was incomplete or showed a different result. The mismatch is unconfirmed.',
    replay: { file, caseNumber: index + 1, confirmed, attempt },
  };
}
