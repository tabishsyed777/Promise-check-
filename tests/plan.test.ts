import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { appendFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { sample } from '../demo/fixture.js';
import { approvedPlan, directory, parseConfig, savePlan, stepBudget, validateProposal } from '../src/plan.js';
import { propose } from '../src/planner.js';
import { Deadline } from '../src/safety.js';

const demo = parseConfig(JSON.parse(readFileSync('demo/config.json', 'utf8')));
const sources = sample.map(c => ({ path: c.source, text: c.quote }));

test('staging requires an exact allowlisted HTTPS origin and account references, not passwords', () => {
  const stage = parseConfig(JSON.parse(readFileSync('examples/staging.json', 'utf8')));
  for (const origin of ['http://staging.example.test', 'https://test:password@staging.example.test', 'https://staging.example.test/extra']) {
    assert.throws(() => parseConfig({ ...stage, origin, allowlist: [origin] }));
  }
  assert.throws(() => parseConfig({ ...stage, origin: 'https://other.example.test' }), /allowlist/);
  assert.throws(() => parseConfig({ ...stage, accounts: ['password'] }));
  assert.throws(() => parseConfig({ ...stage, planner: 'fixture' }));
  for (const path of ['//other.example.test', '/a/../other', '/%2e%2e', '/page?key=something', '/help#topic']) {
    assert.throws(() => parseConfig({ ...stage, pages: [path] }));
  }
});

test('quotes must occur verbatim on the named page and cannot be repeated', () => {
  const claim = sample[0]!;
  const check = (value: unknown) => validateProposal(demo, { promises: [value] }, sources);
  assert.throws(() => check({ ...claim, source: '/pricing' }), /verbatim/);
  assert.throws(() => check({ ...claim, quote: claim.quote + '!' }), /verbatim/);
  assert.throws(() => validateProposal(demo, { promises: [claim, claim] }), /Duplicate/);
  assert.throws(() => validateProposal(demo, { promises: [] }), /no testable/);
  assert.throws(() => validateProposal(demo, { promises: [...sample, claim] }));
  assert.deepEqual(check({ ...claim, cases: [] })[0]?.cases, []);
});

test('tool arguments cannot add scripting, controls, navigation or extra actors', () => {
  const claim = sample[1]!;
  const item = claim.cases[0]!;
  const check = (change: object) => validateProposal(demo, { promises: [{ ...claim, cases: [{ ...item, ...change }] }] });
  assert.throws(() => check({ script: 'fake-code' }));
  assert.throws(() => check({ path: '/not-listed' }), /view/);
  assert.throws(() => check({ steps: [{ op: 'click', id: 'other' }, ...item.steps] }), /unlisted/);
  assert.throws(() => check({ steps: [{ op: 'expect', id: 'unknown', texts: ['x'] }] }), /unlisted/);
  assert.throws(() => check({ steps: [{ op: 'reload' }] }), /observable/);
  assert.throws(() => check({ zones: ['Not/AZone'] }), /time zone/);
  assert.throws(() => check({ zones: ['UTC', 'UTC'] }), /observation per actor/);
  assert.throws(() => validateProposal({ ...demo, accounts: ['PC_ACCOUNT_A'] }, { promises: sample }), /accounts/);
});

test('step limit includes both actors, source checks and worst-case replay', () => {
  assert.deepEqual(stepBudget(demo, sample), { steps: 35, replays: 16, total: 51 });
  const config = { ...demo, limits: { ...demo.limits, steps: 50 } };
  assert.throws(() => validateProposal(config, { promises: sample }), /step budget/);
});

test('approval binds the entire serialized snapshot, including config', async t => {
  await assert.rejects(approvedPlan(''), /approval/);
  await assert.rejects(approvedPlan('../not-a-plan'), /approval/);
  const plan = await propose(demo, sources, new Deadline(2));
  const id = await savePlan(plan);
  t.after(() => rm(directory(id), { recursive: true, force: true }));
  assert.deepEqual(await approvedPlan(id), plan);
  await appendFile(join(directory(id), 'plan.json'), ' ');
  await assert.rejects(approvedPlan(id), /changed/);
});
