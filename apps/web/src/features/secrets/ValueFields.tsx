import { Field } from '@dozor/ui/field';
import { Input } from '@dozor/ui/input';
import { Textarea } from '@dozor/ui/textarea';
import { messages } from './messages';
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
  const noHelpers = { autoComplete: 'off', autoCapitalize: 'off', autoCorrect: 'off', spellCheck: false, disabled } as const;
  if (type === 'login') {
    return (
      <>
        <Field label={t('fieldUser')} hint={t('hintLogin')} error={errors.user === undefined ? undefined : t(errors.user)} required>
          {(c) => <Input {...c} {...noHelpers} name="secret-login" value={draft.user} onChange={(e) => { draft.setUser(e.target.value); }} />}
        </Field>
        <Field label={t('fieldPassword')} hint={t('hintValue')} error={errors.secret === undefined ? undefined : t(errors.secret)} required>
          {(c) => <Input {...c} {...noHelpers} type="password" name="secret-value" value={draft.secret} onChange={(e) => { draft.setSecret(e.target.value); }} />}
        </Field>
      </>
    );
  }
  const hint = type === 'ca_cert' ? `${t('hintCert')} ${t('hintValue')}` : t('hintValue');
  return (
    <Field label={t(label)} hint={hint} error={errors.secret === undefined ? undefined : t(errors.secret)} required>
      {(c) =>
        type === 'ca_cert' ? (
          <Textarea {...c} {...noHelpers} rows={5} name="secret-value" className="secrets-masked" value={draft.secret} onChange={(e) => { draft.setSecret(e.target.value); }} />
        ) : (
          <Input {...c} {...noHelpers} type="password" name="secret-value" value={draft.secret} onChange={(e) => { draft.setSecret(e.target.value); }} />
        )
      }
    </Field>
  );
}
