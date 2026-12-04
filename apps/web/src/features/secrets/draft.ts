import { useCallback, useState } from 'react';
import { SecretName, SecretValue, hasControl, parseLoginSecret } from '../../app/public';
import type { messages } from './messages';

export type MessageKey = Parameters<ReturnType<typeof messages.useT>>[0];

export interface ValueDraft {
  readonly secret: string;
  readonly user: string;
  readonly setSecret: (v: string) => void;
  readonly setUser: (v: string) => void;
  /** Drops what was typed. Called the moment a submit is accepted: a value does not stay in the state of the screen. */
  readonly clear: () => void;
  /** The text to send (`user:password` for a login), or the key of an error message. */
  readonly compose: () => { readonly ok: true; readonly value: string } | { readonly ok: false; readonly user?: MessageKey; readonly secret?: MessageKey };
}

/** The typed value of a secret of `type`; the only place in the feature that holds one. */
export function useValueDraft(type: string): ValueDraft {
  const [secret, setSecret] = useState('');
  const [user, setUser] = useState('');
  const clear = useCallback(() => { setSecret(''); setUser(''); }, []);
  const compose: ValueDraft['compose'] = () => {
    if (type === 'login') {
      const userError: MessageKey | undefined = user === '' ? 'errorUserRequired' : user.includes(':') ? 'errorUserColon' : hasControl(user) ? 'errorUserControl' : undefined;
      const secretError: MessageKey | undefined = secret === '' ? 'errorPasswordRequired' : !SecretValue.safeParse(`${user}:${secret}`).success || (userError === undefined && parseLoginSecret(`${user}:${secret}`) === null) ? 'errorValueLong' : undefined;
      if (userError !== undefined || secretError !== undefined) return { ok: false, ...(userError ? { user: userError } : {}), ...(secretError ? { secret: secretError } : {}) };
      return { ok: true, value: `${user}:${secret}` };
    }
    if (secret === '') return { ok: false, secret: 'errorValueRequired' };
    if (!SecretValue.safeParse(secret).success) return { ok: false, secret: 'errorValueLong' };
    return { ok: true, value: secret };
  };
  return { secret, user, setSecret, setUser, clear, compose };
}

export function nameError(name: string): MessageKey | undefined {
  if (name === '') return 'errorNameRequired';
  return SecretName.safeParse(name).success ? undefined : 'errorNameFormat';
}
