import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { newActor, readSource, type Actor, type Session } from './browser.js';
import { digest, type Plan, type Scenario } from './plan.js';
import { CheckError, ensure, messageOf, normalize, redact } from './safety.js';

export type Verdict = 'kept' | 'broken' | 'unclear';
export type Event = { action: string; expected?: string[]; observed?: string[]; screenshots: string[] };
export type Attempt = { verdict: Verdict; events: Event[]; reason?: string };
export type Finding = {
  number: number;
  verdict: Verdict;
  reason: string;
  attempts: Attempt[];
  replay?: { file: string; caseNumber: number; confirmed: boolean; attempt?: Attempt };
};

// The identity of the member who wins a race is not part of the promise.
export function sameValues(left: string[], right: string[]) {
  return JSON.stringify(left.toSorted()) === JSON.stringify(right.toSorted());
}

async function click(actor: Actor, id: string) {
  const button = actor.page.getByTestId(id).and(actor.page.locator('button[type="button"]'));
  const label = `${id} ${await button.innerText()} ${await button.getAttribute('aria-label') ?? ''}`;
  ensure(!/pay|purchase|checkout|charge|order|buy|send|message|invite|e-?mail|notify|sms|subscribe/i.test(label),
    'Skipped a payment or communication control.');
  actor.arm(id);
  await button.click();
}

async function observe(session: Session, actors: Actor[], id: string, expected: string[]) {
  const elements = actors.map(a => a.page.getByTestId(id));
  await Promise.all(elements.map(el => el.waitFor({ state: 'visible' })));
  const until = Date.now() + session.deadline.remaining(1800);
  let previous: string[] = [];
  let stableSince = 0;
  for (;;) {
    actors.forEach(a => a.check());
    const values = await Promise.all(elements.map(async el => normalize(await el.innerText())));
    ensure(values.every(t => t.length <= 160 && redact(t, session.tokens) === t),
      'An observation was too long or contained sensitive text.');
    if (values.some((value, i) => previous[i] !== value)) stableSince = Date.now();
    previous = values;
    const ready = values.every(t => t && !/^(?:loading|pending|please wait)[. …]*$/i.test(t));
    const match = sameValues(values, expected);
    if (ready && Date.now() - stableSince >= (match ? 70 : 400) && (match || Date.now() >= until)) return values;
    if (Date.now() >= until) throw new CheckError('No stable, non-empty observation was available.');
    await pause(80);
  }
}

// Capture only the inspected signal on staging. The local demo contains no
// customer data, so full-viewport images there can also show the simulated time.
async function screenshot(session: Session, actor: Actor, id: string | undefined, directory: string, name: string) {
  const { page } = actor;
  const target = session.config.mode === 'demo' ? page : id && page.getByTestId(id);
  ensure(target, 'No safe screenshot target.');
  const visible = normalize(await page.locator('body').innerText());
  ensure(redact(visible, session.tokens) === visible, 'Screenshot withheld: the page may contain private text.');
  const image = await target.screenshot({
    type: 'png', animations: 'disabled', caret: 'hide', timeout: session.deadline.remaining(3000),
    mask: [page.locator('input, textarea, [contenteditable], [data-private]')],
  });
  const file = `shots/${name}.png`;
  await writeFile(join(directory, file), image, { mode: 0o600 });
  return file;
}

// All actors finish each action before advancing. There is no model loop at
// execution time: this interpreter can only consume the approved finite list.
export async function exercise(session: Session, item: Scenario, directory: string, prefix: string): Promise<Attempt> {
  const actors: Actor[] = [];
  const events: Event[] = [{ action: `Open ${item.path}`, screenshots: [] }];
  const verify = () => actors.forEach(a => a.check());
  try {
    session.deadline.remaining();
    for (const [i, zone] of item.zones.entries()) {
      const actor = await newActor(session, item.path, i, zone);
      actors.push(actor);
      if (item.at) await actor.page.clock.setFixedTime(new Date(item.at));
    }
    await Promise.all(actors.map(a => a.page.goto(session.config.origin + item.path)));
    verify();
    for (const [i, step] of item.steps.entries()) {
      const event: Event = { action: step.op === 'reload' ? 'Refresh' : `${step.op === 'click' ? 'Click' : 'Read'} ${step.id}`, screenshots: [] };
      events.push(event);
      if (step.op === 'click') {
        await Promise.all(actors.map(a => click(a, step.id)));
      } else if (step.op === 'reload') {
        await Promise.all(actors.map(a => a.page.reload()));
      } else {
        event.expected = step.texts;
        event.observed = await observe(session, actors, step.id, step.texts);
        event.screenshots = await Promise.all(actors.map((a, actor) =>
          screenshot(session, a, step.id, directory, `${prefix}-s${i + 1}-${actor + 1}`)));
        verify();
        if (!sameValues(event.observed, event.expected)) {
          return { verdict: 'broken', events, reason: 'The visible result contradicted the approved expectation.' };
        }
      }
      verify();
    }
    return { verdict: 'kept', events };
  } catch (error) {
    let reason = messageOf(error, 'A control was missing, the browser timed out, or evidence could not be captured.');
    try { verify(); session.deadline.remaining(); }
    catch (problem) { reason = messageOf(problem, reason); }
    if (session.config.mode === 'demo' && actors.length && Date.now() < session.deadline.end) {
      events.at(-1)!.screenshots = await Promise.all(actors.map((a, i) =>
        screenshot(session, a, undefined, directory, `${prefix}-error-${i + 1}`))).catch(() => []);
    }
    return { verdict: 'unclear', events, reason };
  } finally {
    await Promise.allSettled(actors.map(a => a.context.close()));
  }
}

export async function checkAll(session: Session, plan: Plan, directory: string): Promise<Finding[]> {
  const unavailable = new Map<string, string>();
  for (const source of plan.sources) {
    try {
      const { text } = await readSource(session, source.path);
      const quotes = plan.promises.filter(c => c.source === source.path);
      if (digest(text) !== source.sha256 || !quotes.every(c => text.includes(c.quote))) {
        unavailable.set(source.path, 'Source copy changed after approval. Review a new plan.');
      }
    } catch (error) {
      unavailable.set(source.path, messageOf(error, 'Could not recheck the source.'));
    }
  }
  const findings: Finding[] = [];
  for (const [index, claim] of plan.promises.entries()) {
    const number = index + 1;
    const attempts: Attempt[] = [];
    const skipped = unavailable.get(claim.source);
    if (skipped || !claim.cases.length) {
      findings.push({ number, attempts, verdict: 'unclear', reason: skipped ?? 'No safe test was proposed for this promise.' });
      continue;
    }
    for (const [k, item] of claim.cases.entries()) {
      attempts.push(await exercise(session, item, directory, `p${number}-c${k + 1}`));
    }
    const verdict = attempts.some(a => a.verdict === 'broken') ? 'broken'
      : attempts.every(a => a.verdict === 'kept') ? 'kept' : 'unclear';
    findings.push({ number, attempts, verdict, reason: verdict === 'kept' ? 'All approved observations matched.'
      : verdict === 'broken' ? 'Counterexample awaiting confirmation.' : 'At least one case could not be verified.' });
  }
  return findings;
}
