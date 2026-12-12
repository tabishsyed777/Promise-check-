import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import { CheckError, ensure, normalize, redact } from './safety.js';

export const DEMO_ORIGIN = 'http://127.0.0.1:4178';
export const MODEL = 'gpt-4.1-mini';
const unique = (items: string[]) => new Set(items).size === items.length;
const plain = (length: number) => z.string().min(1).max(length).refine(s => s === normalize(s) && s === redact(s));
const localPath = z.string().max(180).regex(/^\/[a-zA-Z0-9._~/-]*$/)
  .refine(path => !path.includes('//') && !path.split('/').some(part => part === '.' || part === '..'));
const identifier = z.string().regex(/^[a-zA-Z][a-zA-Z0-9_-]{0,49}$/);
const origin = z.string().max(200).refine(value => {
  const url = URL.parse(value);
  return url?.origin === value && (url.protocol === 'https:' || value === DEMO_ORIGIN);
});

const configSchema = z.strictObject({
  app: plain(60),
  mode: z.enum(['staging', 'demo']),
  planner: z.enum(['openai', 'fixture']),
  origin,
  allowlist: z.array(origin).min(1).max(10).refine(unique),
  role: identifier,
  accounts: z.array(z.string().regex(/^PC_ACCOUNT_[A-Z0-9_]{1,40}$/)).min(1).max(2).refine(unique),
  pages: z.array(localPath).min(1).max(8).refine(unique),
  resources: z.array(localPath).max(60).refine(unique),
  views: z.array(z.strictObject({
    path: localPath,
    hint: plain(500),
    read: z.array(identifier).min(1).max(20).refine(unique),
    click: z.array(identifier).max(10).refine(unique),
  })).max(12),
  limits: z.strictObject({
    steps: z.int().min(1).max(120),
    seconds: z.int().min(1).max(180),
    modelUsd: z.number().min(0).max(1),
  }),
}).refine(c => c.allowlist.includes(c.origin), 'Origin is outside the allowlist')
  .refine(c => c.mode === 'demo' ? c.origin === DEMO_ORIGIN : c.origin !== DEMO_ORIGIN && c.planner === 'openai',
    'The local demo origin and offline planner are reserved for the demo')
  .refine(c => unique(c.views.map(v => v.path)), 'Duplicate view path');

export type Config = z.infer<typeof configSchema>;
export type Source = { path: string; text: string };

export function parseConfig(value: unknown): Config {
  const result = configSchema.safeParse(value);
  if (!result.success) {
    const issue = result.error.issues[0]!;
    const field = issue.path.length ? issue.path.join('.') : 'root';
    const detail = issue.code === 'custom' && !issue.path.length ? `: ${issue.message}` : '';
    throw new CheckError(`Invalid staging configuration (${redact(field)})${detail}.`);
  }
  ensure(result.data.pages.length <= result.data.limits.steps, 'Not enough steps to read the source pages.');
  return result.data;
}

// The only language the model may output. No free-form selectors, scripts,
// credentials, network calls, shell commands, or code-generation tools.
const step = z.union([
  z.strictObject({ op: z.literal('expect'), id: identifier, texts: z.array(plain(120)).min(1).max(2) }),
  z.strictObject({ op: z.literal('click'), id: identifier }),
  z.strictObject({ op: z.literal('reload') }),
]);
const scenario = z.strictObject({
  path: localPath,
  at: z.iso.datetime({ precision: 0 }).nullable(),
  zones: z.array(plain(48)).min(1).max(2),
  steps: z.array(step).min(1).max(8),
});
export const proposalSchema = z.strictObject({
  promises: z.array(z.strictObject({
    source: localPath,
    quote: plain(400).refine(q => q.length >= 12 && !q.includes('[redacted]')),
    impact: z.enum(['high', 'medium', 'low']),
    effect: plain(180),
    cases: z.array(scenario).max(8),
  })).max(3),
});

const planSchema = z.strictObject({
  version: z.literal(1),
  createdAt: z.iso.datetime(),
  config: configSchema,
  sources: z.array(z.strictObject({ path: localPath, sha256: z.string().regex(/^[a-f0-9]{64}$/) })),
  usage: z.strictObject({
    model: z.enum([MODEL, 'offline fixture']),
    input: z.int().nonnegative(), output: z.int().nonnegative(), reservedUsd: z.number().nonnegative(),
  }),
  ...proposalSchema.shape,
});

export type Plan = z.infer<typeof planSchema>;
export type Claim = Plan['promises'][number];
export type Scenario = Claim['cases'][number];
export type Step = Scenario['steps'][number];

// Charge an implicit open and every operation per actor. Reserve one complete
// counterexample replay per promise, even if the first pass stops early.
export function stepBudget(config: Config, promises: Claim[]) {
  let steps = config.pages.length; // source recheck at execution
  let replays = 0;
  for (const claim of promises) {
    const counts = claim.cases.map(c => c.zones.length * (1 + c.steps.length));
    steps += counts.reduce((a, b) => a + b, 0);
    replays += Math.max(0, ...counts);
  }
  return { steps, replays, total: steps + replays };
}

export function validateProposal(config: Config, value: unknown, sources?: Source[]): Claim[] {
  const proposal = proposalSchema.safeParse(value);
  ensure(proposal.success, 'Invalid tool arguments. Expected one to three quoted promises with bounded steps.');
  const { promises } = proposal.data;
  ensure(promises.length, 'The planner returned no testable promises. Nothing to approve.');
  ensure(unique(promises.map(p => p.quote)), 'Duplicate promise.');
  for (const claim of promises) {
    ensure(config.pages.includes(claim.source), 'An unlisted source was proposed.');
    if (sources) {
      const page = sources.find(s => s.path === claim.source);
      ensure(page?.text.includes(claim.quote), 'A proposed quote is not present verbatim on its cited page.');
    }
    for (const item of claim.cases) {
      const view = config.views.find(v => v.path === item.path);
      ensure(view, 'An unapproved view was proposed.');
      ensure(item.zones.length <= config.accounts.length, 'Not enough test accounts for this plan.');
      for (const zone of item.zones) {
        try { new Intl.DateTimeFormat('en', { timeZone: zone }); }
        catch { throw new CheckError('A time zone was not recognized.'); }
      }
      ensure(item.steps.at(-1)?.op === 'expect', 'Every case must end with an observable check.');
      for (const action of item.steps) {
        if (action.op === 'expect') {
          ensure(view.read.includes(action.id), 'The plan reads an unlisted control.');
          ensure(action.texts.length === item.zones.length, 'Expected one observation per actor.');
        } else if (action.op === 'click') {
          ensure(view.click.includes(action.id), 'The plan clicks an unlisted control.');
        }
      }
    }
  }
  ensure(stepBudget(config, promises).total <= config.limits.steps, 'The proposed plan and replays exceed the step budget.');
  return promises;
}

export const digest = (text: string) => createHash('sha256').update(text).digest('hex');
export const directory = (id: string) => join('runs', id);
export const approval = (bytes: string) => digest(bytes).slice(0, 16);

export async function savePlan(plan: Plan) {
  const data = JSON.stringify(planSchema.parse(plan), null, 2) + '\n';
  const id = approval(data);
  await mkdir(directory(id), { recursive: true, mode: 0o700 });
  await writeFile(join(directory(id), 'plan.json'), data, { flag: 'wx', mode: 0o600 });
  return id;
}

export async function approvedPlan(id: string): Promise<Plan> {
  ensure(/^[0-9a-f]{16}$/.test(id), 'Explicit approval is required: run --approve <plan-id>.');
  const raw = await readFile(join(directory(id), 'plan.json'), 'utf8').catch(() => {
    throw new CheckError('No matching plan was found. Review a new plan before running.');
  });
  ensure(approval(raw) === id, 'The approved plan changed. Generate and review a new plan.');
  const plan = planSchema.parse(JSON.parse(raw));
  validateProposal(plan.config, { promises: plan.promises });
  return plan;
}

export function describe(step: Step) {
  if (step.op === 'reload') return 'refresh';
  if (step.op === 'click') return `click ${step.id}`;
  return `${step.id} = ${step.texts.map(t => JSON.stringify(t)).join(' + ')}`;
}
