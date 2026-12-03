import { Field } from '@dozor/ui/field';
import { Input } from '@dozor/ui/input';
import { Textarea } from '@dozor/ui/textarea';
import { messages } from './messages';

/** Keeps password managers (browser, 1Password, LastPass, Bitwarden, generic form scanners) from saving or filling the value. */
export const NO_MANAGER = { 'data-1p-ignore': true, 'data-lpignore': 'true', 'data-bwignore': true, 'data-form-type': 'other' } as const;
import type { MessageKey, ValueDraft } from './draft';

export interface ValueErrors {
  readonly user?: MessageKey | undefined;
  readonly secret?: MessageKey | undefined;
}

/**
 * The write-only value. Never `type="text"`, never autofilled or remembered by the browser: autocomplete off, no spellcheck, no
 * capitalisation. A certificate is multi-line, so it is a masked textarea.
 */
export function ValueFields({ type, draft, errors, label, disabled = false }: { type: string; draft: ValueDraft; errors: ValueErrors; label: 'fieldValue' | 'fieldValueNew'; disabled?: boolean }) {
  const t = messages.useT();
  const noHelpers = { ...NO_MANAGER, autoComplete: 'off', autoCapitalize: 'off', autoCorrect: 'off', spellCheck: false, disabled } as const;
  if (type === 'login') {
    return (
      <>
        <Field label={t('fieldUser')} hint={t('hintLogin')} error={errors.user === undefined ? undefined : t(errors.user)} required>
          {(c) => <Input {...c} {...noHelpers} name="sv-part-a" value={draft.user} onChange={(e) => { draft.setUser(e.target.value); }} />}
        </Field>
        <Field label={t('fieldPassword')} hint={t('hintValue')} error={errors.secret === undefined ? undefined : t(errors.secret)} required>
          {(c) => <Input {...c} {...noHelpers} type="password" autoComplete="new-password" name="sv-part-b" value={draft.secret} onChange={(e) => { draft.setSecret(e.target.value); }} />}
        </Field>
      </>
    );
  }
  const hint = type === 'ca_cert' ? `${t('hintCert')} ${t('hintValue')}` : t('hintValue');
  return (
    <Field label={t(label)} hint={hint} error={errors.secret === undefined ? undefined : t(errors.secret)} required>
      {(c) =>
        type === 'ca_cert' ? (
          <Textarea {...c} {...noHelpers} rows={5} name="sv-part-b" className="secrets-masked" value={draft.secret} onChange={(e) => { draft.setSecret(e.target.value); }} />
        ) : (
          <Input {...c} {...noHelpers} type="password" autoComplete="new-password" name="sv-part-b" value={draft.secret} onChange={(e) => { draft.setSecret(e.target.value); }} />
        )
      }
    </Field>
  );
}
