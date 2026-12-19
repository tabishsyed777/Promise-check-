# Contributing to PromiseCheck

Use the bundled demo or an authorized staging site. Keep planning separate from execution and avoid real customer accounts.

## Reproduce the change

Use Node.js 22.17 or later. Inspect the generated plan before approving any browser actions.

```sh
npm ci
npx playwright install chromium
npm run typecheck
npm test
npm run demo
```

## What to include in a pull request

Include the quoted promise, expected browser evidence and actual verdict. For a changed matcher, include a near miss that must stay unverified. Remove cookies and session identifiers from any traces.

Start from a new branch off `main`. Keep the change focused and include a regression case for any bug fix. Describe what you ran and which checks you skipped. Use synthetic examples and remove credentials, local paths and customer data from logs before sharing them.
