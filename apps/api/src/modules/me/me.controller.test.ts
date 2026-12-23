// The wiring of the mail of /me (T-447): the controller sends through the mail gate of sign-in, never straight through the mailer. The
// route itself (the letter in the account lane after a password change) is me.integration.ts.
import 'reflect-metadata';
import { Inject } from '@nestjs/common';
import { describe, expect, it } from 'vitest';
import { AUTH_MAIL, MAIL_GATE } from '../auth/tokens.ts';
import { MeController } from './me.controller.ts';

/** The tokens of the constructor (`@Inject`), by position; Nest keeps them as `self:paramtypes`. */
function injected(target: object): unknown[] {
  const declared: unknown = Reflect.getMetadata('self:paramtypes', target);
  if (!Array.isArray(declared)) return [];
  return declared.map((entry: unknown): unknown => (typeof entry === 'object' && entry !== null && 'param' in entry ? entry.param : undefined));
}

describe('MeController mail (T-447)', () => {
  it('injects the mail gate (a share of the process mailer) and not the bare mailer', () => {
    const tokens = injected(MeController);
    expect(tokens).toContain(MAIL_GATE);
    expect(tokens).not.toContain(AUTH_MAIL);
  });

  it('the reading of the tokens sees a bare mailer where one is injected (the check above is not vacuous)', () => {
    class Bypass {
      constructor(@Inject(AUTH_MAIL) readonly mail: unknown) {}
    }
    expect(injected(Bypass)).toEqual([AUTH_MAIL]);
  });
});
