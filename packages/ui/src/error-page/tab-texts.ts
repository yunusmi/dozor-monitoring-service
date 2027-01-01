// The tab titles of the error pages (ERRORS.md "Доступность": «Страница не найдена · Dozor»). Apart from the other texts: the panel
// needs them at start (the title of the tab), the pages themselves load later.

export const ERROR_PAGE_TAB_TEXTS = {
  ru: {
    tabNotFound: 'Страница не найдена',
    tabIncidentNotFound: 'Инцидент не найден',
    tabForbidden: 'Нет доступа',
    tabSignedOut: 'Сессия закончилась',
    tabGone: 'Ссылка больше не работает',
    tabRateLimited: 'Слишком много запросов',
    tabServer: 'Ошибка сервера',
    tabUnavailable: 'Dozor не отвечает',
    tabMaintenance: 'Плановые работы',
    tabOffline: 'Нет интернета',
    tabUpdate: 'Вышла новая версия',
  },
  en: {
    tabNotFound: 'Page not found',
    tabIncidentNotFound: 'Incident not found',
    tabForbidden: 'No access',
    tabSignedOut: 'Session ended',
    tabGone: 'Link no longer works',
    tabRateLimited: 'Too many requests',
    tabServer: 'Server error',
    tabUnavailable: 'Dozor isn’t responding',
    tabMaintenance: 'Planned maintenance',
    tabOffline: 'You’re offline',
    tabUpdate: 'A new version is out',
  },
} as const satisfies Record<'ru' | 'en', Record<string, string>>;

export type ErrorPageTabKey = keyof (typeof ERROR_PAGE_TAB_TEXTS)['ru'];
