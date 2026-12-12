import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { sample } from '../demo/fixture.js';
import { permits } from '../src/browser.js';
import { sameValues, type Attempt, type Finding } from '../src/checks.js';
import { parseConfig } from '../src/plan.js';
import { propose } from '../src/planner.js';
import { reproduced, specSource } from '../src/replay.js';
import { renderReport, resultReport } from '../src/report.js';
import { Deadline } from '../src/safety.js';

const demo = parseConfig(JSON.parse(readFileSync('demo/config.json', 'utf8')));
const stage = parseConfig(JSON.parse(readFileSync('examples/staging.json', 'utf8')));

test('only literal staging documents and listed GET resources can be fulfilled', () => {
  const doc = stage.origin + '/pricing';
  assert.ok(permits(stage, '/pricing', doc, 'GET', true));
  assert.ok(permits(stage, '/pricing', stage.origin + '/static/app.css', 'GET', false));
  assert.ok(!permits(stage, '/pricing', doc + '?q=extra', 'GET', true));
  assert.ok(!permits(stage, '/pricing', stage.origin + '.other.test/pricing', 'GET', true));
  assert.ok(!permits(stage, '/pricing', stage.origin + '/help', 'GET', true));
  assert.ok(!permits(stage, '/pricing', stage.origin + '/unlisted.js', 'GET', false));
  assert.ok(!permits(stage, '/pricing', doc, 'POST', true));
  assert.ok(!permits(stage, '/last-spot', stage.origin + '/api/hold', 'POST', false, true));
  const url = demo.origin + '/api/hold';
  assert.ok(!permits(demo, '/last-spot', url, 'POST', false));
  assert.ok(permits(demo, '/last-spot', url, 'POST', false, true));
});

test('concurrent expectations compare multisets, not the identity of the winner', () => {
  const expected = ['Spot held', 'Class full'];
  assert.ok(sameValues(['Class full', 'Spot held'], expected));
  assert.ok(!sameValues(['Spot held', 'Spot held'], expected));
  assert.ok(!sameValues(['Spot held'], expected));
});

test('a failing test process is not enough to confirm a broken promise', () => {
  const attempt = (value: string): Attempt => ({ verdict: 'broken', events: [
    { action: 'Read price', expected: ['$18'], observed: [value], screenshots: [] },
  ] });
  assert.ok(reproduced(attempt('$20'), attempt('$20'), 1));
  assert.ok(!reproduced(attempt('$20'), attempt('$21'), 1));
  assert.ok(!reproduced(attempt('$20'), attempt('$20'), 0));
  assert.ok(!reproduced(attempt('$20'), { verdict: 'unclear', events: [] }, 1));
  assert.ok(!reproduced(attempt('$20'), attempt('$20'), null));
});

test('regression source serializes expected text as data and uses a Playwright assertion', () => {
  const item = structuredClone(sample[1]!.cases[0]!);
  const value = 'say "hello"; `text`';
  item.steps.push({ op: 'expect', id: 'price', texts: [value] });
  const spec = specSource('0000000000000000', 2, 1, item);
  assert.ok(spec.includes(`expect(actual).toEqual(${JSON.stringify([value])});`));
  assert.ok(spec.includes('replayApproved('));
});

test('the offline report sorts by impact, escapes page text and retains limitations', async () => {
  const sources = sample.map(c => ({ path: c.source, text: c.quote }));
  const plan = await propose(demo, sources, new Deadline(2));
  plan.promises[2]!.quote = 'Text <em>not markup</em>';
  const findings: Finding[] = [1, 2, 3].map(number => ({ number, attempts: [], reason: 'No evidence', verdict: 'unclear' }));
  const report = resultReport('abc', plan, findings, '100', 123);
  assert.deepEqual(report.results.map(f => f.number), [3, 1, 2]);
  assert.equal(report.totals.unclear, 3);
  const html = renderReport(report);
  assert.match(html, /&lt;em&gt;not markup/);
  assert.doesNotMatch(html, /<em>not markup/);
  assert.match(html, /No live model/);
});
