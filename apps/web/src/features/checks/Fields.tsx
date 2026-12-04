import { Field } from '@dozor/ui/field';
import { Input } from '@dozor/ui/input';
import { Select } from '@dozor/ui/select';
import { Toggle } from '@dozor/ui/toggle';
import { Button } from '@dozor/ui/button';
import { Link } from '@tanstack/react-router';
import type { ReactNode } from 'react';
import type { SecretInfo } from './contract';
import { messages } from './messages';
import type { Errors, FieldDef, MessageKey, Problem, Values } from './model';

export interface SecretsState {
  readonly status: 'loading' | 'ready' | 'forbidden' | 'error';
  readonly list: readonly SecretInfo[];
  readonly retry: () => void;
}

/** Writes the text of a problem (with its parameters). */
export function useProblemText(): (p: Problem | undefined) => string | undefined {
  const t = messages.useT();
  return (p) => (p === undefined ? undefined : t(p.key, p.params));
}

interface SecretSelectProps {
  readonly id: string;
  readonly label: MessageKey;
  readonly type: string;
  readonly value: string;
  readonly required: boolean;
  readonly hint: MessageKey | undefined;
  readonly error: string | undefined;
  readonly secrets: SecretsState;
  readonly onChange: (v: string) => void;
  readonly wide: boolean;
}

/**
 * A secret is chosen by NAME from the list of the company (never typed, never shown). Only secrets of the type the field takes are offered.
 * While the list is not there the select stays, disabled, with the reason and a way to retry: the form does not look broken.
 */
function SecretSelect({ id, label, type, value, required, hint, error, secrets, onChange, wide }: SecretSelectProps) {
  const t = messages.useT();
  const options = secrets.list.filter((s) => s.type === type);
  // a name the server does not list (or of another type) stays selectable as it is: the form never silently drops it
  const known = options.some((s) => s.name === value);
  const empty = secrets.status === 'ready' && options.length === 0;
  let note: ReactNode = hint === undefined ? null : t(hint);
  if (secrets.status === 'loading') note = t('secretsLoading');
  else if (secrets.status === 'forbidden') note = t('secretsErrorForbidden');
  else if (secrets.status === 'error') {
    note = (
      <span className="chk-inline">
        {t('secretsError')}{' '}
        <Button variant="ghost" onClick={secrets.retry}>{t('secretsRetry')}</Button>
      </span>
    );
  } else if (empty) {
    note = (
      <span className="chk-inline">
        {t('secretNone')} <Link to="/settings/secrets">{t('secretCreate')}</Link>
      </span>
    );
  }
  return (
    <Field label={t(label)} hint={note} error={error} required={required} className={wide ? 'chk-wide' : ''}>
      {(c) => (
        <Select {...c} name={id} value={value} disabled={secrets.status !== 'ready'} onChange={(e) => { onChange(e.target.value); }}>
          <option value="">{t('secretPick')}</option>
          {value !== '' && !known && <option value={value}>{value}</option>}
          {options.map((s) => <option key={s.name} value={s.name}>{s.name}</option>)}
        </Select>
      )}
    </Field>
  );
}

interface FieldProps {
  readonly def: FieldDef;
  readonly values: Values;
  readonly errors: Errors;
  readonly secrets: SecretsState;
  readonly onChange: (id: string, v: string) => void;
}

function OneField({ def, values, errors, secrets, onChange }: FieldProps) {
  const t = messages.useT();
  const text = useProblemText();
  const value = values[def.id] ?? '';
  const error = text(errors[def.id]);
  const hint = def.hint === undefined ? undefined : t(def.hint);
  const unit = def.unit === undefined ? null : <span className="chk-unit">{t(def.unit)}</span>;
  const set = (v: string): void => { onChange(def.id, v); };

  if (def.type === 'bool') {
    return (
      <div className="chk-bool chk-wide">
        <Toggle checked={value === '1'} onChange={(on) => { set(on ? '1' : ''); }} label={t(def.label)} />
      </div>
    );
  }
  if (def.type === 'secret') {
    return <SecretSelect id={def.id} label={def.label} type={def.secret ?? 'password'} value={value} required={def.required === true} hint={def.hint} error={error} secrets={secrets} onChange={set} wide={def.wide === true} />;
  }
  if (def.type === 'select') {
    return (
      <Field label={t(def.label)} hint={hint} error={error} className={def.wide === true ? 'chk-wide' : ''}>
        {(c) => (
          <Select {...c} name={def.id} value={value} onChange={(e) => { set(e.target.value); }}>
            {(def.options ?? []).map((o) => <option key={o.value} value={o.value}>{o.labelKey === undefined ? o.label : t(o.labelKey)}</option>)}
          </Select>
        )}
      </Field>
    );
  }
  const input = (c: Parameters<Parameters<typeof Field>[0]['children']>[0]) => (
    <Input
      {...c}
      name={def.id}
      value={value}
      className={def.mono === true ? 'chk-mono' : undefined}
      {...(def.type === 'int' ? { inputMode: 'numeric' as const } : {})}
      autoComplete="off"
      autoCapitalize="off"
      spellCheck={false}
      onChange={(e) => { set(e.target.value); }}
    />
  );
  if (def.group === 'rules') {
    // "Сбой, если": the rule on the left, a small input and its unit on the right (K1)
    return (
      <Field label={t(def.label)} hint={hint} error={error} required={def.required === true} className="chk-rule">
        {(c) => <span className="chk-rule-input">{input(c)}{unit}</span>}
      </Field>
    );
  }
  return (
    <Field label={t(def.label)} hint={hint} error={error} required={def.required === true} className={def.wide === true ? 'chk-wide' : ''}>
      {input}
    </Field>
  );
}

/** The fields of one kind, grouped as in K1: "Подключение" and "Сбой, если". */
export function KindFields({ fields, values, errors, secrets, onChange }: { fields: readonly FieldDef[]; values: Values; errors: Errors; secrets: SecretsState; onChange: (id: string, v: string) => void }) {
  const t = messages.useT();
  const visible = fields.filter((f) => f.when === undefined || f.when(values));
  const conn = visible.filter((f) => f.group === 'conn');
  const rules = visible.filter((f) => f.group === 'rules');
  const render = (f: FieldDef) => <OneField key={f.id} def={f} values={values} errors={errors} secrets={secrets} onChange={onChange} />;
  return (
    <>
      {conn.length > 0 && (
        <section className="chk-section" aria-labelledby="chk-conn">
          <h2 id="chk-conn" className="chk-kicker">{t('secConnection')}</h2>
          <div className="chk-grid">{conn.map(render)}</div>
        </section>
      )}
      {rules.length > 0 && (
        <section className="chk-section" aria-labelledby="chk-rules">
          <h2 id="chk-rules" className="chk-kicker">{t('secFails')}</h2>
          <div className="chk-rules">{rules.map(render)}</div>
        </section>
      )}
    </>
  );
}
