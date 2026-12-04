import { ShieldStar } from '@phosphor-icons/react/dist/ssr/ShieldStar';
import { useState, type FormEvent } from 'react';
import { Button } from '@dozor/ui/button';
import { Card } from '@dozor/ui/card';
import { Field } from '@dozor/ui/field';
import { Input } from '@dozor/ui/input';
import { isOperatorCredential } from '../auth/credential';
import { useSession } from '../auth/Session';
import { useI18n } from '../i18n/I18n';

export function SignInPage() {
  const { t } = useI18n();
  const { signIn, notice } = useSession();
  const [value, setValue] = useState('');
  const [invalid, setInvalid] = useState(false);

  const submit = (event: FormEvent): void => {
    event.preventDefault();
    const credential = value.trim();
    if (!isOperatorCredential(credential)) {
      setInvalid(true);
      return;
    }
    setInvalid(false);
    // The field is emptied: the key lives in the session (memory), not in the DOM.
    setValue('');
    signIn(credential);
  };

  const error = invalid ? t('signin.invalid') : notice === 'rejected' ? t('signin.rejected') : undefined;
  return (
    <main className="adm-signin">
      <form onSubmit={submit} noValidate>
        <Card title={t('signin.title')} titleLevel={2} kicker={<ShieldStar size={16} aria-hidden="true" />}>
          <Field label={t('signin.label')} hint={t('signin.hint')} error={error} required>
            {(control) => (
              <Input
                {...control}
                type="password"
                autoComplete="off"
                autoCapitalize="off"
                spellCheck={false}
                value={value}
                onChange={(e) => {
                  setValue(e.target.value);
                }}
              />
            )}
          </Field>
          <Button type="submit" variant="primary">
            {t('signin.submit')}
          </Button>
        </Card>
      </form>
    </main>
  );
}
