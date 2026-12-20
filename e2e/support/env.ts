// Targets of the suite. Fail closed: anything that is not this machine is refused before the first request.
const LOCAL = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

export const WEB_URL = process.env['DOZOR_E2E_WEB_URL'] ?? `http://127.0.0.1:${process.env['DOZOR_E2E_WEB_PORT'] ?? 5120}`;
/** Mailpit of the dev stand (infra/dev/README.md): sign-up codes and alert mail are read from it. */
export const MAILPIT_URL =
  process.env['DOZOR_E2E_MAILPIT_URL'] ?? `http://127.0.0.1:${process.env['DOZOR_DEV_MAILPIT_UI_PORT'] ?? 18259}`;

export function assertLocal(name: string, raw: string): void {
  const host = new URL(raw).hostname;
  if (!LOCAL.has(host)) throw new Error(`${name} points to non-local host "${host}": the e2e suite runs on a local stand only`);
}

assertLocal('web', WEB_URL);
assertLocal('mailpit', MAILPIT_URL);
