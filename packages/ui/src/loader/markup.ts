import { LOGO_VIEWBOX, WORD_PATH, WORD_TRANSFORM } from '../brand/geometry.ts';

const captions = {
  site: ['Мониторинг и дежурства', 'Monitoring and on-call'],
  docs: ['Документация', 'Documentation'],
  status: ['Статус сервисов', 'Service status'],
  panel: ['Панель управления', 'Control panel'],
  demo: ['Демо', 'Demo'],
} as const;

// A single stroke, ending with the mark traced counterclockwise from its baseline.
const pulse = 'M-760 50 H-96 l8 -10 l8 10 h10 l9 -26 l12 36 l9 -20 l5 10 H30 A18 18 0 0 0 30 14 H20 V50';
const ping = '<circle class="dzl-ping" cx="30" cy="32" r="5.5"/>';

/** Only static strings and trusted brand geometry enter this HTML. */
export function loaderHtml(kind: keyof typeof captions, locale: 'ru' | 'en' = 'ru'): string {
  const panel = kind === 'panel' || kind === 'demo';
  const short = kind === 'docs' || kind === 'status';
  const [ru, en] = captions[kind];
  return `<div class="dzl${short ? ' dzl-short' : ''}" aria-hidden="true"${panel ? ' data-wait="on"' : ''}>
  <svg class="dzl-logo" viewBox="${LOGO_VIEWBOX}" focusable="false">
    <path class="dzl-trail" d="${pulse}"/><path class="dzl-pulse" d="${pulse}"/>
    ${ping}${ping}<circle class="dzl-dot" cx="30" cy="32" r="5.5"/>
    <g class="dzl-word"><path transform="${WORD_TRANSFORM}" d="${WORD_PATH}"/></g>
  </svg>
  <p class="dzl-note"${panel ? ' data-en="' + en + '"' : ''}>${locale === 'en' ? en : ru}</p>
  <div class="dzl-bars"></div>
</div>${panel ? '<div id="dzl-status" class="dz-sr-only" role="status"></div>' : ''}`;
}
