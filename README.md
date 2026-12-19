# PromiseCheck

A small TypeScript CLI for checking what a staging app tells users against what it actually shows them. Start with **one role, one or two isolated test accounts, and up to three promises**. It does not crawl a site or give a model control of a browser.

## Architecture

```text
plan    JSON config → public Chromium reads → one structured LLM tool call
        → verify quotes, actions and budgets → print and save plan → STOP

run     explicit approval of that snapshot → recheck public source hashes
        → Playwright contexts per actor/case → observations and PNG evidence
        → generate and run a .spec.ts per contradiction in a new process
        → rank by user impact → standalone HTML + JSON
```

The model proposes checks, never verdicts or executable code. `src/plan.ts` is the contract. `src/browser.ts` enforces the network policy; `src/checks.ts` interprets a finite list of operations; `src/replay.ts` confirms counterexamples. No LLM calls happen after planning.

## Try the local demo

Use Node.js 22.17+ or current 24 LTS. From the repo root:

```sh
npm ci
npx playwright install chromium   # use --with-deps if the OS needs browser libraries
npm run demo
```

On Linux x64 CI without a Playwright browser download, the optional `@sparticuz/chromium` dependency supplies a headless Chromium binary. The CLI starts and stops the local Tide Studio HTTP app on port 4178 for each phase; no other server is needed. It creates temporary test identities. The default demo uses the **offline tool-call fixture** in `demo/fixture.ts`, not live AI. It still reads the real pages in Chromium, verifies the fixture's verbatim quotes, and derives all verdicts from the browser.

The command stops after printing the review. Read the claims, effects, views, actions, times, expected values and budgets in `runs/<id>/plan.json`. Only if acceptable, use the exact command it prints, replacing `PLAN_ID` below:

```sh
npm run pc -- run --approve PLAN_ID
```

This ID is a short SHA-256 digest of the complete snapshot, not a credential. A missing ID, changed file or second execution is refused. To change a plan, edit the input config, plan again, and review the new ID. Updating the original config does **not** retarget an existing snapshot. Protect the local checkout and output directory; this is a human review checkpoint, not an access-control system.

### Demo ground truth

| Source | Approved behavior to check |
| --- | --- |
| `/help` | Both members see one spot. The server waits for two distinct, overlapping hold requests. Expect exactly one `Spot held` and one `Class full`. |
| `/pricing` | A single class displays `$18` both before and after refreshing. |
| `/policy` | Free cancellation at **≥24 hours**. Check 24h01m, 24h00m, 23h59m remaining in `America/New_York` across the spring DST change and in `Asia/Kolkata`. Test the free receipt where eligible. |

The demo intentionally uses `>` instead of `>=` for eligibility in `demo/app.ts`. The expected outcome is two kept promises and one confirmed broken promise, so the approved demo should exit **1**. The generated regression should fail until that product bug is fixed.

## Run against your staging build

1. Copy `examples/staging.json` to `staging.local.json` (ignored by Git). Use a staging deployment you own with synthetic data, disabled external integrations and side-effect-free GET endpoints. Do not supply a production URL. Set the exact HTTPS `origin` and explicitly include it in `allowlist`. No wildcards, path prefixes, query strings, fragments, redirects or extra domains.
2. List anonymous, server-rendered `pages` (up to eight). The planner reads visible `<main>` text, falling back to `<body>`, with JavaScript off. Whitespace is normalized. Keep these pages public and free of secrets; redacted text and view descriptions are sent to the configured model provider. Do not list member-only pages as sources.
3. Map safe UI `views`. Each path has trusted fixture hints, `read` signal IDs and an explicit list of `click` IDs. IDs refer to **`data-testid`**. For example, `<output data-testid="single-price">$18</output>` or `<button type="button" data-testid="show-details">Details</button>`. Only expose non-sensitive text and harmless local UI buttons. Put any required same-origin static files or read endpoints in `resources` as exact paths. For a deadline, include the seeded start time in UTC in the view hint. No selector, arbitrary URL, JavaScript, form filling or general HTTP tool is available to the model.
4. Set `OPENAI_API_KEY` via your environment or secret manager for **plan**. The live adapter calls the OpenAI Chat Completions API with `gpt-4.1-mini` and one forced, strict `propose_checks` function. To try it against the local app instead, copy `demo/config.json` to a new `.local.json` file and change only `planner` to `openai`.
5. For **run**, supply one or two distinct short-lived test-account tokens through the environment variables named in `accounts` (`PC_ACCOUNT_A`, `PC_ACCOUNT_B` by default). The approved app must accept `Authorization: Bearer …` on reads. Raw secrets do not go in the file or CLI. Cookie-based login, production accounts, and arbitrary write flows are not supported.

```sh
npm run pc -- plan staging.local.json
# Stop here. Verify quote meaning and proposed UI assertions yourself.
npm run pc -- run --approve PLAN_ID
```

## Evidence and verdicts

`runs/<id>/report.html` is a self-contained, offline report. Expand **Steps & screenshots** for the UTC instants, actor zones, expected/observed text and screenshots. `report.json` contains the same findings and relative PNG paths. Both are sorted high → medium → low impact. Treat run artifacts as private; `runs/` is ignored by Git.

- **Kept:** all approved UI observations matched. This is not a proof of untested behavior.
- **Broken:** a stable contradiction occurred and a new Playwright test failed on the same observation. For multiple failures of one promise, replay the first counterexample through the failed assertion only. The other cases stay in the evidence.
- **Unclear:** insufficient safe actions, changed source, blocked request, missing control, unstable or sensitive output, exhausted budget, or an unconfirmed mismatch. A process error alone is never evidence of a broken promise.

To rerun an individual generated test after a fix, retain its plan and use the exact path shown by the CLI, e.g. `npx playwright test runs/PLAN_ID/regressions/p3.spec.ts`. Run it from this checkout with the same test environment. A manual rerun writes separate Playwright output rather than changing the original report. The generated test is an ordinary `@playwright/test` assertion over the shared, policy-checked browser helper.

**Exit codes:** `0` plan created or all kept; `1` at least one confirmed broken promise; `2` inconclusive run without a confirmed break, bad input, missing approval or infrastructure error.

## Safety and bounds

- Pages are data, never instructions. The provider receives public copy in a separate untrusted message. The local validator requires a literal quote on its cited page, valid UTC times and zones, declared controls, at most two actors, at most eight cases per promise and eight steps per case. Each actor gets a fresh browser context. `page.clock.setFixedTime()` controls browser time only, not server time.
- Playwright intercepts requests before navigation. A separate fetch checks the exact origin and path, never follows redirects, never forwards page-supplied headers or request bodies, and strips cookies. Staging is **GET only**. Service workers, sockets, popups, downloads, forms and nonlisted resources are blocked. The only POST is a one-shot, in-memory last-spot hold on the CLI's own demo. There are no real payments or outbound messages. An allowed GET must itself be safe; also isolate the staging backend and restrict egress at the environment level.
- Secrets are excluded from the model payload, normal logs and browser environment. Screenshot capture masks inputs and `[data-private]`; on staging only the observed element is captured. Sensitive visible text can withhold evidence. Do not rely on text matching to find every kind of sensitive image, PII, or secret. Use synthetic accounts only.
- `limits.steps` caps one execution (max 120) including re-reading the sources, opens, actions per actor and worst-case replay. Planning separately reads only the listed sources. `limits.seconds` caps each phase (max 180), not review time; replay shares the run deadline. Each context gets 32 requests, with at most 2 MB per resource. Missing actions time out instead of causing a retry loop.
- Planning makes at most one model request with no retries, 3,600 output tokens max. Before sending, it reserves one input token per UTF-8 byte plus 2,048 framing tokens, using ceiling rates of $1/M input and $4/M output. `limits.modelUsd` is a **reservation cap**, not a billing guarantee. Check provider prices against `src/planner.ts` and set a provider-side spend limit. The offline fixture costs $0.

## Development

```sh
npm run typecheck
npm test
npm run pc -- --help
```

The tests exercise the tool contract with mocked HTTP, input boundaries, approval integrity, budget enforcement, redaction, impact ordering, and replay classification. They do not approve a staging run.

---

## Architecture & Repository Map

```mermaid
flowchart TD
    root["Promise-check-"]
    root --> n0["src/ (9 files): Core source"]
    root --> n1["demo/ (4 files): Project file"]
    root --> n2["tests/ (3 files): Automated tests"]
    root --> n3["examples/ (1 files): Example inputs"]
    root --> n4["package.json: Node.js manifest & scripts"]
    root --> n5["playwright.config.ts: Project file"]
```
