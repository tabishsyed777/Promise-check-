import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium, type Browser, type BrowserContext, type Page } from '@playwright/test';
import { startDemo } from '../demo/app.js';
import { DEMO_ORIGIN, type Config, type Source } from './plan.js';
import { boundedFetch, CheckError, Deadline, ensure, messageOf, normalize, redact } from './safety.js';

export type Session = { config: Config; browser: Browser; tokens: string[]; deadline: Deadline };

async function launch(deadline: Deadline) {
  // Do not expose test or model credentials to the browser process.
  const env: Record<string, string> = {};
  for (const name of ['HOME', 'PATH', 'TMPDIR', 'LANG', 'SystemRoot', 'LD_LIBRARY_PATH']) {
    if (process.env[name]) env[name] = process.env[name];
  }
  let executablePath: string | undefined;
  // Optional matching headless shell for minimal Linux CI images without the
  // Playwright browser CDN. Use just the binary, not the vendor's launch flags.
  if (process.platform === 'linux' && process.arch === 'x64' && !existsSync(chromium.executablePath())) {
    const pkg = '@sparticuz/chromium';
    const binary = await import(pkg).catch(() => null);
    if (binary) {
      executablePath = await binary.default.executablePath();
      const archive = new URL('../bin/al2023.tar.br', import.meta.resolve(pkg));
      const libs = await binary.inflate(fileURLToPath(archive));
      env.LD_LIBRARY_PATH = join(libs, 'lib');
      env.FONTCONFIG_PATH = join(tmpdir(), 'fonts');
    }
  }
  return chromium.launch({
    executablePath, env, headless: true, timeout: deadline.remaining(15_000),
    args: ['--disable-background-networking', '--host-resolver-rules=MAP * ~NOTFOUND',
      '--force-webrtc-ip-handling-policy=disable_non_proxied_udp'],
  });
}

export async function withBrowser<T>(config: Config, deadline: Deadline, authenticated: boolean,
  task: (session: Session) => Promise<T>): Promise<T> {
  const tokens: string[] = [];
  if (authenticated) {
    for (const key of config.accounts) {
      const token = config.mode === 'demo' ? randomUUID() : process.env[key];
      ensure(token && /^[a-zA-Z0-9._~+/=-]{8,4096}$/.test(token), `Provide a staging test token in ${key}.`);
      ensure(!tokens.includes(token), 'Use distinct test accounts for concurrent checks.');
      tokens.push(token);
    }
  }
  const stopDemo = config.mode === 'demo' ? await startDemo(tokens) : undefined;
  let browser: Browser | undefined;
  let timer: NodeJS.Timeout | undefined;
  try {
    browser = await launch(deadline).catch(() => {
      throw new CheckError('Cannot launch Chromium. Run npx playwright install --with-deps chromium.');
    });
    timer = setTimeout(() => void browser?.close().catch(() => {}), deadline.remaining());
    return await task({ config, browser, tokens, deadline });
  } finally {
    clearTimeout(timer);
    await browser?.close().catch(() => {});
    await stopDemo?.();
  }
}

// Exact matches only: no other hosts (even if also listed), arbitrary paths,
// query strings, forms, or staging writes. Only the owned in-memory demo can
// receive one POST, armed explicitly by its approved hold button.
export function permits(config: Config, path: string, url: string, method: string, document: boolean, hold = false) {
  if (!config.allowlist.includes(config.origin)) return false;
  if (method === 'GET') {
    return document ? url === config.origin + path : config.resources.some(p => url === config.origin + p);
  }
  return method === 'POST' && !document && hold && config.mode === 'demo' && config.origin === DEMO_ORIGIN
    && path === '/last-spot' && url === DEMO_ORIGIN + '/api/hold';
}

export type Actor = {
  context: BrowserContext;
  page: Page;
  arm: (id: string) => void;
  check: () => void;
};

export async function newActor(session: Session, path: string, index?: number, timezoneId = 'UTC'): Promise<Actor> {
  const { config, browser, tokens, deadline } = session;
  const token = index === undefined ? undefined : tokens[index];
  ensure(index === undefined ? config.pages.includes(path) : token && config.views.some(v => v.path === path),
    'View or test account not authorized.');
  const context = await browser.newContext({
    timezoneId, viewport: { width: 1040, height: 620 }, locale: 'en-US',
    serviceWorkers: 'block', acceptDownloads: false, javaScriptEnabled: index !== undefined,
  });
  context.setDefaultTimeout(deadline.remaining(4000));
  const page = await context.newPage();
  let blocked = '';
  let requests = 0;
  let hold = false;
  const block = () => { blocked ||= 'The browser blocked a request or action outside the approved view.'; };
  context.on('page', popup => { block(); void popup.close().catch(() => {}); });
  page.on('dialog', dialog => { block(); void dialog.dismiss().catch(() => {}); });
  page.on('download', block);
  page.on('pageerror', () => { blocked ||= 'The page raised a script error.'; });
  page.on('framenavigated', frame => {
    if (frame !== page.mainFrame() || frame.url() !== config.origin + path) block();
  });
  await context.routeWebSocket('**/*', socket => { block(); void socket.close(); });
  await context.route('**/*', async route => {
    const req = route.request();
    const document = req.isNavigationRequest();
    try {
      ensure(++requests <= 32, 'The resource budget for this browser context ran out.');
      if (blocked || !permits(config, path, req.url(), req.method(), document, hold)) {
        block();
        await route.abort('blockedbyclient');
        return;
      }
      if (req.method() === 'POST') hold = false;
      // Fulfill with a separate, non-redirecting request; route.continue can
      // follow a redirect without a second Playwright policy decision.
      const { headers, body } = await boundedFetch(req.url(), {
        method: req.method(), headers: token ? { Authorization: `Bearer ${token}` } : {},
      }, deadline.remaining(4000), 2_000_000);
      const responseHeaders: Record<string, string> = {
        'content-type': headers.get('content-type') ?? 'application/octet-stream',
        'cache-control': 'no-store', 'x-dns-prefetch-control': 'off',
      };
      if (document) {
        const restrictions = "default-src 'none';script-src 'self' 'unsafe-inline';style-src 'self' 'unsafe-inline';" +
          "img-src 'self' data:;font-src 'self';connect-src 'self';base-uri 'none';form-action 'none';worker-src 'none'";
        responseHeaders['content-security-policy'] = [headers.get('content-security-policy'), restrictions].filter(Boolean).join(', ');
      }
      await route.fulfill({ status: 200, headers: responseHeaders, body });
    } catch (error) {
      blocked ||= messageOf(error, 'A browser request failed or timed out.');
      await route.abort('failed').catch(() => {});
    }
  });
  return {
    page, context,
    arm(id) { hold = id === 'hold'; },
    check() {
      deadline.remaining();
      ensure(!blocked, blocked);
      ensure(page.url() === config.origin + path, 'The page left the approved view.');
    },
  };
}

// Always read public copy without script execution, clicks or account headers.
export async function readSource(session: Session, path: string): Promise<Source> {
  const actor = await newActor(session, path);
  try {
    const { page } = actor;
    await page.goto(session.config.origin + path);
    const main = page.locator('main');
    const text = normalize(await (await main.count() === 1 ? main : page.locator('body')).innerText());
    actor.check();
    ensure(text.length > 0 && text.length <= 12_000, 'A source was empty or exceeded 12,000 visible characters.');
    return { path, text: redact(text, session.tokens) };
  } catch (error) {
    throw new CheckError(messageOf(error, 'Cannot read a listed source in the anonymous browser.'));
  } finally {
    await actor.context.close().catch(() => {});
  }
}
