import { messages } from './feature';

export default function WelcomePage() {
  const t = messages.useT();
  return <h1>{t('welcome')}</h1>;
}
