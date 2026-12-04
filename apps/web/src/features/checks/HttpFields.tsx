import { Button } from '@dozor/ui/button';
import { Field } from '@dozor/ui/field';
import { Input } from '@dozor/ui/input';
import { Select } from '@dozor/ui/select';
import { Plus } from '@phosphor-icons/react/dist/ssr/Plus';
import { X } from '@phosphor-icons/react/dist/ssr/X';
import { HTTP_CHECK_METHODS } from './contract';
import { useProblemText, type SecretsState } from './Fields';
import { messages } from './messages';
import type { Errors, HeaderRow, Values } from './model';

const NO_AUTOFILL = { autoComplete: 'off', autoCapitalize: 'off', spellCheck: false } as const;

interface HttpProps {
  readonly values: Values;
  readonly headers: readonly HeaderRow[];
  readonly errors: Errors;
  readonly secrets: SecretsState;
  readonly onValue: (id: string, v: string) => void;
  readonly onHeaders: (rows: readonly HeaderRow[]) => void;
  readonly newId: () => string;
}

/** S4: method and path from the base URL, conditions of success ("+ условие") and headers (a credential is only ever a secret). */
export function HttpFields({ values, headers, errors, secrets, onValue, onHeaders, newId }: HttpProps) {
  const t = messages.useT();
  const text = useProblemText();
  const jsonOn = values['jsonOn'] === '1';
  const timeOn = values['timeOn'] === '1';
  const secretOptions = secrets.list.filter((s) => s.type === 'token' || s.type === 'password' || s.type === 'login');
  const patchHeader = (id: string, patch: Partial<HeaderRow>): void => { onHeaders(headers.map((h) => (h.id === id ? { ...h, ...patch } : h))); };

  return (
    <>
      <section className="chk-section" aria-labelledby="chk-req">
        <h2 id="chk-req" className="chk-kicker">{t('secConnection')}</h2>
        <div className="chk-http-row">
          <Field label={t('fMethod')}>
            {(c) => (
              <Select {...c} name="method" value={values['method'] ?? 'GET'} onChange={(e) => { onValue('method', e.target.value); }}>
                {HTTP_CHECK_METHODS.map((m) => <option key={m} value={m}>{m}</option>)}
              </Select>
            )}
          </Field>
          <Field label={t('fPath')} error={text(errors['path'])} required>
            {(c) => (
              <span className="chk-path">
                <span className="chk-path-base" aria-hidden="true">{'{base_url}'}</span>
                <Input {...c} {...NO_AUTOFILL} name="path" className="chk-mono chk-path-input" value={values['path'] ?? ''} onChange={(e) => { onValue('path', e.target.value); }} />
              </span>
            )}
          </Field>
        </div>
      </section>

      <section className="chk-section" aria-labelledby="chk-cond">
        <h2 id="chk-cond" className="chk-kicker">{t('secConditions')}</h2>
        <div className="chk-cond">
          <Field label={t('condStatus')} hint={t('condStatusHint')} error={text(errors['status'])} required>
            {(c) => <Input {...c} {...NO_AUTOFILL} name="status" className="chk-mono" value={values['status'] ?? ''} onChange={(e) => { onValue('status', e.target.value); }} />}
          </Field>
          {jsonOn && (
            <div className="chk-cond-row">
              <Field label={t('condJson')} hint={t('condJsonPath')} error={text(errors['jsonPath'])} required>
                {(c) => <Input {...c} {...NO_AUTOFILL} name="jsonPath" className="chk-mono" value={values['jsonPath'] ?? ''} onChange={(e) => { onValue('jsonPath', e.target.value); }} />}
              </Field>
              <Field label={t('condJsonEquals')} error={text(errors['jsonEquals'])}>
                {(c) => <Input {...c} {...NO_AUTOFILL} name="jsonEquals" className="chk-mono" value={values['jsonEquals'] ?? ''} onChange={(e) => { onValue('jsonEquals', e.target.value); }} />}
              </Field>
              <Button variant="ghost" className="chk-x" icon={<X size={16} aria-hidden="true" />} aria-label={`${t('removeCond')}: ${t('condJson')}`} onClick={() => { onValue('jsonOn', ''); }} />
            </div>
          )}
          {timeOn && (
            <div className="chk-cond-row chk-cond-row-time">
              <Field label={t('condTime')} error={text(errors['maxMs'])} required>
                {(c) => (
                  <span className="chk-rule-input">
                    <Input {...c} {...NO_AUTOFILL} inputMode="numeric" name="maxMs" className="chk-mono" value={values['maxMs'] ?? ''} onChange={(e) => { onValue('maxMs', e.target.value); }} />
                    <span className="chk-unit">{t('unitMs')}</span>
                  </span>
                )}
              </Field>
              <Button variant="ghost" className="chk-x" icon={<X size={16} aria-hidden="true" />} aria-label={`${t('removeCond')}: ${t('condTime')}`} onClick={() => { onValue('timeOn', ''); }} />
            </div>
          )}
          <div className="chk-add">
            {!jsonOn && <Button variant="ghost" onClick={() => { onValue('jsonOn', '1'); }}>{t('addJson')}</Button>}
            {!timeOn && <Button variant="ghost" onClick={() => { onValue('timeOn', '1'); }}>{t('addTime')}</Button>}
          </div>
        </div>
      </section>

      <section className="chk-section" aria-labelledby="chk-headers">
        <h2 id="chk-headers" className="chk-kicker">{t('secHeaders')}</h2>
        {headers.map((h) => {
          const nameError = text(errors[`header:${h.id}:name`]);
          const valueError = text(errors[`header:${h.id}`]);
          const looksSecret = h.mode === 'literal' && /^(bearer|basic)\s/i.test(h.value.trim());
          const label = h.name.trim() === '' ? t('removeHeaderUnnamed') : t('removeHeader', { name: h.name.trim() });
          return (
            <div key={h.id} className="chk-header-row">
              <Field label={t('headerName')} error={nameError}>
                {(c) => <Input {...c} {...NO_AUTOFILL} name={`h-${h.id}`} className="chk-mono" value={h.name} onChange={(e) => { patchHeader(h.id, { name: e.target.value }); }} />}
              </Field>
              <Field label={t('headerMode')}>
                {(c) => (
                  <Select {...c} value={h.mode} onChange={(e) => { patchHeader(h.id, { mode: e.target.value === 'literal' ? 'literal' : 'secret' }); }}>
                    <option value="secret">{t('modeSecret')}</option>
                    <option value="literal">{t('modeLiteral')}</option>
                  </Select>
                )}
              </Field>
              {h.mode === 'secret' ? (
                <>
                  <Field label={t('headerSecret')} error={valueError} hint={secrets.status === 'ready' ? undefined : secrets.status === 'forbidden' ? t('secretsErrorForbidden') : secrets.status === 'loading' ? t('secretsLoading') : t('secretsError')}>
                    {(c) => (
                      <Select {...c} value={h.secret} disabled={secrets.status !== 'ready'} onChange={(e) => { patchHeader(h.id, { secret: e.target.value }); }}>
                        <option value="">{t('secretPick')}</option>
                        {h.secret !== '' && !secretOptions.some((s) => s.name === h.secret) && <option value={h.secret}>{h.secret}</option>}
                        {secretOptions.map((s) => <option key={s.name} value={s.name}>{s.name}</option>)}
                      </Select>
                    )}
                  </Field>
                  <Field label={t('headerPrefix')} hint={t('headerPrefixHint')}>
                    {(c) => <Input {...c} {...NO_AUTOFILL} className="chk-mono" value={h.prefix} onChange={(e) => { patchHeader(h.id, { prefix: e.target.value }); }} />}
                  </Field>
                </>
              ) : (
                <Field label={t('headerText')} error={valueError} hint={looksSecret ? t('headerLooksSecret') : undefined} className="chk-header-wide">
                  {(c) => <Input {...c} {...NO_AUTOFILL} className="chk-mono" value={h.value} onChange={(e) => { patchHeader(h.id, { value: e.target.value }); }} />}
                </Field>
              )}
              <Button variant="ghost" className="chk-x" icon={<X size={16} aria-hidden="true" />} aria-label={label} onClick={() => { onHeaders(headers.filter((x) => x.id !== h.id)); }} />
            </div>
          );
        })}
        <div className="chk-add">
          <Button variant="ghost" icon={<Plus size={14} aria-hidden="true" />} onClick={() => { onHeaders([...headers, { id: newId(), name: '', mode: 'secret', value: '', secret: '', prefix: '' }]); }}>{t('addHeader')}</Button>
        </div>
      </section>
    </>
  );
}
