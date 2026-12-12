// Only deliberately written messages cross the CLI/report boundary. Playwright,
// HTTP and validation errors can contain headers, page text or entire payloads.
export class CheckError extends Error {}

export function ensure(condition: unknown, message: string): asserts condition {
  if (!condition) throw new CheckError(message);
}

export function messageOf(error: unknown, fallback: string): string {
  return error instanceof CheckError ? error.message : fallback;
}

export function normalize(text: string): string {
  return text.replace(/\s+/gu, ' ').trim();
}

export function redact(text: string, extra: string[] = []): string {
  const credentials = Object.entries(process.env)
    .filter(([name]) => name === 'OPENAI_API_KEY' || name.startsWith('PC_ACCOUNT_'))
    .map(([, value]) => value);
  for (const value of [...credentials, ...extra]) {
    if (value) text = text.replaceAll(value, '[redacted]');
  }
  return text
    .replace(/\b(?:bearer\s+|(?:password|token|api[_-]?key)\s*[:=]\s*)[^\s,;]+/gi, '[redacted]')
    .replace(/\b[\w.+-]+@[\w.-]+\.[\w-]+\b/g, '[redacted]')
    .replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/gu, '');
}

export class Deadline {
  readonly end: number;

  constructor(seconds: number) {
    this.end = Date.now() + 1000 * seconds;
  }

  remaining(max = Infinity): number {
    const left = this.end - Date.now();
    ensure(left > 0, 'The wall-clock budget ran out.');
    return Math.min(max, left);
  }
}

// Never follow a redirect with an account or model credential. Count actual
// (decompressed) bytes, not just the server's Content-Length.
export async function boundedFetch(url: string, init: RequestInit, timeout: number, maxBytes: number) {
  const response = await fetch(url, { ...init, redirect: 'manual', signal: AbortSignal.timeout(timeout) });
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    throw new CheckError(`Request refused (HTTP ${response.status}); redirects are not followed.`);
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    bytes += value.byteLength;
    if (bytes > maxBytes) {
      await reader.cancel();
      throw new CheckError('A response exceeded the byte limit.');
    }
    chunks.push(value);
  }
  return { headers: response.headers, body: Buffer.concat(chunks) };
}
