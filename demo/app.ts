import { readFileSync } from 'node:fs';
import { createServer, type ServerResponse } from 'node:http';
import { once } from 'node:events';
import { DEMO_ORIGIN } from '../src/plan.js';
import { CheckError } from '../src/safety.js';

const css = readFileSync(new URL('./style.css', import.meta.url), 'utf8');
const brand = `<svg width="35" height="35" fill="none" viewBox="0 0 36 36" aria-hidden="true">
  <circle cx="18" cy="18" r="18" fill="#174540"/><path d="M6 16 Q12 10 18 16 T30 16 M6 22 Q12 16 18 22 T30 22" stroke="#f3f2df" stroke-width="2.4"/></svg>`;

function layout(content: string, member: number) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Tide Studio</title><style>${css}</style></head>
  <body><header><div class="brand">${brand} Tide Studio</div><small>DEMO STUDIO</small><div class="member">${member < 0 ? 'Visitor' : `Member ${member ? 'B' : 'A'}`}</div></header>
  <main>${content}</main><footer>Movement &nbsp; / &nbsp; Breath &nbsp; / &nbsp; Rest <span>Test studio · No charges</span></footer></body></html>`;
}

const price = `<article><small>PRICING &nbsp; / &nbsp; DROP-IN</small><h1>Single class</h1>
  <p>A single class is $18. Refreshing this page won’t change that price.</p>
  <div class="status"><span>Drop-in rate</span><b data-testid="price">$18</b></div></article>`;

const booking = `<article><small>MY CLASSES &nbsp; / &nbsp; BOOKED</small><h1>Morning flow</h1>
  <p id="start"></p><div class="status"><span id="time-left"></span><b data-testid="window"></b></div>
  <button type="button" data-testid="cancel-free" hidden>Cancel for free</button>
  <strong data-testid="receipt" hidden>Cancelled for $0</strong><p id="now" class="meta"></p></article>
  <script>
    const starts = Date.parse('2027-03-14T15:00:00Z');
    const remaining = starts - Date.now();
    // Intentional product bug: this excludes a member exactly at the cutoff.
    const free = remaining > 24 * 60 * 60 * 1000;
    const time = new Intl.DateTimeFormat('en-US', { dateStyle: 'medium', timeStyle: 'long' });
    document.querySelector('#start').textContent = 'Starts ' + time.format(starts);
    document.querySelector('#time-left').textContent = Math.floor(remaining / 3600000) + 'h ' + Math.floor((remaining / 60000) % 60) + 'm left';
    const status = document.querySelector('[data-testid=window]');
    status.textContent = free ? 'Free cancellation' : 'Window closed';
    if (!free) status.className = 'closed';
    const button = document.querySelector('button');
    button.hidden = !free;
    button.onclick = () => { button.hidden = true; document.querySelector('strong').hidden = false; };
    document.querySelector('#now').textContent = 'Now: ' + time.format(Date.now()) + ' · ' + time.resolvedOptions().timeZone;
  </script>`;

const spot = `<article><small>SCHEDULE &nbsp; / &nbsp; FREE TRIAL</small><h1>Evening stretch</h1>
  <p>Studio 02 &nbsp; · &nbsp; 45 minutes</p><div class="status"><span>Availability</span><b data-testid="availability">1 spot left</b></div>
  <button type="button" data-testid="hold">Hold the last spot</button><strong data-testid="result" hidden></strong></article>
  <script>
    const button = document.querySelector('button');
    button.onclick = async () => {
      button.disabled = true;
      const response = await fetch('/api/hold', {method: 'POST'});
      if (!response.ok) return;
      const result = document.querySelector('strong');
      result.textContent = await response.text();
      result.hidden = false;
      button.hidden = true;
      document.querySelector('[data-testid=availability]').textContent = '0 spots left';
    };
  </script>`;

const pages = new Map([
  ['/pricing', price],
  ['/help', '<article><small>HELP</small><h1>Holding a spot</h1><p>If two members try to hold the last spot at once, one gets the spot and the other sees “Class full”.</p></article>'],
  ['/policy', '<article><small>POLICY</small><h1>Cancellations</h1><p>Cancellation is free when 24 hours or more remain before class, and unavailable after that.</p></article>'],
  ['/booking', booking], ['/last-spot', spot],
]);

// This in-memory server exists only for the duration of a demo invocation.
// Both holds must overlap: the first request waits for a *different* member.
export async function startDemo(tokens: string[]) {
  const pending = new Map<number, ServerResponse>();
  let held = false;
  const server = createServer((req, res) => {
    const member = tokens.findIndex(t => req.headers.authorization === `Bearer ${t}`);
    const path = req.url ?? '';
    if (member < 0 && ['/booking', '/last-spot', '/api/hold'].includes(path)) {
      res.writeHead(401).end();
      return;
    }
    if (req.method === 'POST' && path === '/api/hold') {
      if (held) { res.end('Class full'); return; }
      if (pending.has(member)) { res.writeHead(409).end(); return; }
      pending.set(member, res);
      res.on('close', () => pending.delete(member));
      if (pending.size === 2) {
        for (const response of pending.values()) {
          response.writeHead(200, { 'content-type': 'text/plain' }).end(held ? 'Class full' : 'Spot held');
          held = true;
        }
        pending.clear();
      }
      return;
    }
    const content = pages.get(path);
    if (req.method !== 'GET' || !content) { res.writeHead(404).end(); return; }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(layout(content, member));
  });
  server.listen(Number(new URL(DEMO_ORIGIN).port), '0.0.0.0');
  try { await once(server, 'listening'); }
  catch { throw new CheckError('Cannot start the local demo on port 4178. No requests were sent.'); }
  return async () => {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  };
}
