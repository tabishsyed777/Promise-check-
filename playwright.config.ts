import { defineConfig } from '@playwright/test';

// Only generated regressions. The normal suite uses node:test.
export default defineConfig({
  testDir: './runs',
  testMatch: /[/\\]regressions[/\\]p[1-3]\.spec\.ts$/,
  respectGitIgnore: false,
  timeout: 180_000,
  workers: 1,
  retries: 0,
  reporter: 'line',
  use: { trace: 'off', video: 'off', screenshot: 'off' },
});
