import { messages } from './feature';

export default function LoginPage() {
  const t = messages.useT();
  return <h1>{t('title')}</h1>;
}
