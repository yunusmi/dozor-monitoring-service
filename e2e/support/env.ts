// Targets of the suite. Fail closed: anything that is not this machine is refused before the first request.
// The ports come from the slot (the same rule as e2e/stand.mjs), so two slots never share a port; variables override them.
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const LOCAL = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

export const SLOT = process.env['DOZOR_E2E_SLOT'] ?? 't120a';

/** api 3100 + n, web 5200 + n (5200-5999, clear of the vite default 5173), n = first 16 bits of sha1(slot) mod 800. Keep in step with slotPorts of e2e/stand.mjs. */
export function slotPorts(slot: string): { api: number; web: number } {
  const n = parseInt(createHash('sha1').update(slot).digest('hex').slice(0, 4), 16) % 800;
  return { api: 3100 + n, web: 5200 + n };
}

const WEB_PORT = Number(process.env['DOZOR_E2E_WEB_PORT'] ?? slotPorts(SLOT).web);
export const WEB_URL = process.env['DOZOR_E2E_WEB_URL'] ?? `http://127.0.0.1:${WEB_PORT}`;
/** Mailpit of the dev stand (infra/dev/README.md): sign-up codes and alert mail are read from it. */
export const MAILPIT_URL =
  process.env['DOZOR_E2E_MAILPIT_URL'] ?? `http://127.0.0.1:${process.env['DOZOR_DEV_MAILPIT_UI_PORT'] ?? 18259}`;
/** The state file of e2e/stand.mjs for this slot. */
export const STAND_STATE = join(tmpdir(), `dozor-e2e-${SLOT}`, 'state.json');

export function assertLocal(name: string, raw: string): void {
  const host = new URL(raw).hostname;
  if (!LOCAL.has(host)) throw new Error(`${name} points to non-local host "${host}": the e2e suite runs on a local stand only`);
}

assertLocal('web', WEB_URL);
assertLocal('mailpit', MAILPIT_URL);
