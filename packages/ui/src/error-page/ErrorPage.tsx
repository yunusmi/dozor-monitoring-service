import { useEffect, useRef, useState, type ReactNode } from 'react';
import { DozorMark } from '../brand';
import { cx } from '../internal/cx';
import { ErrorArt } from './ErrorArt';
import { ERROR_PAGE_TONE, type ErrorPageKind } from './model';
import './error-page.css';

export interface ErrorPageProps {
  kind: ErrorPageKind;
  /** The heading ("Такой страницы нет"). */
  title: string;
  /** The text under it, with the countdown already put in. */
  text: string;
  /** The way out: buttons or links of the app (the kit knows no router). */
  actions?: ReactNode;
  /**
   * `screen`: the whole window, with the logo and the language switch on top (no session, a public host). `panel`: inside the panel,
   * where the menu stays and the page takes the place of the screen (ER4): no top row.
   */
  placement?: 'screen' | 'panel';
  /** Default: 1 on a screen of its own, 2 inside the panel (the panel's page title is the h1). */
  headingLevel?: 1 | 2 | 3;
  /** Left of the footer, usually "Ошибка 404"; maintenance, offline and update have none. */
  footStart?: ReactNode;
  /** Right of the footer: the contact address, or "Работает на Dozor" on a status page. */
  footEnd?: ReactNode;
  /** Right of the top row (screen only): the language switch. */
  topEnd?: ReactNode;
  /** Left of the top row (screen only). Default: the Dozor sign and name; null leaves the place empty (a status page, ER5). */
  brand?: ReactNode;
  /** Said once by a screen reader when the page opens (a countdown is never read out every second). */
  announce?: string;
  /** The heading takes the focus when the page opens (ERRORS.md "Доступность"). Default true. */
  autoFocus?: boolean;
  /** Stops the animation of the picture (screenshots); reduced motion stops it anyway. */
  still?: boolean;
  lang?: string;
  className?: string;
}

/** The element that owns the focus "by default" after a navigation: the body, or the app's <main>. */
function focusIsFree(): boolean {
  const active = document.activeElement;
  return active === null || active === document.body || active.tagName === 'MAIN';
}

/**
 * One error page of Dozor (ERRORS.md, mockups ER1-ER8): picture, heading, text, the way out, the footer and the bars of the last checks.
 * Presentation only: no router, no fetch, no text of its own. Renders on the server (static pages, T-540).
 */
export function ErrorPage({
  kind,
  title,
  text,
  actions,
  placement = 'screen',
  headingLevel,
  footStart,
  footEnd,
  topEnd,
  brand,
  announce,
  autoFocus = true,
  still = false,
  lang,
  className,
}: ErrorPageProps) {
  const heading = useRef<HTMLHeadingElement>(null);
  // The first words only: a countdown that changes must not be read again. A live region is filled AFTER it is in the page, otherwise
  // screen readers do not announce it.
  const first = useRef(announce);
  const [said, setSaid] = useState('');
  useEffect(() => {
    const words = first.current;
    if (words === undefined || words === '') return undefined;
    const timer = setTimeout(() => { setSaid(words); }, 150);
    return () => { clearTimeout(timer); };
  }, []);
  const Heading = `h${headingLevel ?? (placement === 'panel' ? 2 : 1)}` as const;

  useEffect(() => {
    // No loader before an error page (ERRORS.md): the opening loader of the host (packages/ui/src/loader) goes at once.
    document.documentElement.setAttribute('data-no-loader', '');
    document.querySelector('.dzl')?.remove();
  }, []);

  useEffect(() => {
    if (!autoFocus) return undefined;
    const node = heading.current;
    if (node === null || !focusIsFree()) return undefined;
    node.focus({ preventScroll: true });
    // an app may move the focus to its <main> right after a navigation: the heading takes it back once
    const frame = requestAnimationFrame(() => {
      if (focusIsFree()) node.focus({ preventScroll: true });
    });
    return () => { cancelAnimationFrame(frame); };
  }, [autoFocus]);

  const tone = ERROR_PAGE_TONE[kind];
  return (
    <div className={cx('dze', still && 'dze-still', className)} data-tone={tone} data-kind={kind} {...(placement === 'panel' ? { 'data-in': 'panel' } : {})} lang={lang}>
      {placement === 'screen' && (
        <div className="dze-top">
          {brand === undefined ? (
            <span className="dze-logo">
              <DozorMark size={28} />
              {BRAND_NAME}
            </span>
          ) : (
            <span className="dze-logo">{brand}</span>
          )}
          {topEnd}
        </div>
      )}
      <div className="dze-main">
        <ErrorArt kind={kind} />
        <div className="dze-copy">
          <Heading ref={heading} tabIndex={-1} className="dze-title">{title}</Heading>
          <p>{text}</p>
          {actions !== undefined && actions !== null && <div className="dze-acts">{actions}</div>}
        </div>
      </div>
      <div className="dze-foot">
        <span>{footStart}</span>
        <span className="dze-foot-end">{footEnd}</span>
      </div>
      <div className="dze-bars" aria-hidden="true" />
      {announce !== undefined && <p role="status" className="dz-sr-only">{said}</p>}
    </div>
  );
}

/** The product name next to the sign: a name, not a text to translate. */
const BRAND_NAME = 'Dozor';
