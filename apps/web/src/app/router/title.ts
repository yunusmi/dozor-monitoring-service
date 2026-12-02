import { useRouterState } from '@tanstack/react-router';
import { appMessages } from '../i18n/app-messages';
import { useRefT } from '../i18n/useRefT';
import type { MessageRef } from '../i18n/messages';

declare module '@tanstack/react-router' {
  interface StaticDataRouteOption {
    /** Page title of a feature route (set by buildRouter from the feature contract). */
    title?: MessageRef;
  }
}

/** Title of the current page in the current language: the deepest matched route with a title; fixed titles for 404 and errors. */
export function usePageTitle(): string | null {
  const t = appMessages.useT();
  const refT = useRefT();
  const state = useRouterState({
    select: (s) => ({
      matches: s.matches.map((m) => ({ title: m.staticData.title, status: m.status })),
    }),
  });
  if (state.matches.some((m) => m.status === 'notFound')) return t('notFoundTitle');
  if (state.matches.some((m) => m.status === 'error')) return t('errorTitle');
  for (let i = state.matches.length - 1; i >= 0; i -= 1) {
    const title = state.matches[i]?.title;
    if (title !== undefined) return refT(title);
  }
  return null;
}
