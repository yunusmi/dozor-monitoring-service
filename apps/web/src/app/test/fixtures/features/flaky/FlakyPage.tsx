import { messages } from './feature';

export default function FlakyPage() {
  const t = messages.useT();
  return <h1>{t('title')}</h1>;
}
