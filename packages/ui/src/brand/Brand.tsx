import { useId } from 'react';
import { cx } from '../internal/cx';
import { LOGO_VIEWBOX, MARK_PATH, SMALL_MAX, WORD_PATH, WORD_TRANSFORM } from './geometry';
import './brand.css';

/**
 * The state the mark shows (the live favicon of design_handoffs/dozor-brand): `ok` the calm grey dot, `incident` the accent dot (a
 * little larger), `offline` the whole mark in the grey of "no link". Without a status the mark is the brand itself: the accent dot.
 */
export type MarkStatus = 'ok' | 'incident' | 'offline';

/**
 * `theme` (default) follows the tokens: body var(--color-text), dot var(--color-accent), in both themes. `dark` / `light` pin the
 * colours of logo-on-dark / logo-on-light for a ground that does not follow the theme.
 */
export type BrandTone = 'theme' | 'dark' | 'light';

export interface DozorMarkProps {
  /** Pixel size of the square; up to 24 px the small geometry is used (thicker stroke, no glow). Default 24. */
  size?: number;
  status?: MarkStatus;
  tone?: BrandTone;
  /** Text alternative ("Dozor"); without it the mark is decoration (aria-hidden), as next to a visible name. */
  label?: string;
  className?: string;
}

function a11y(label: string | undefined) {
  return label === undefined || label === '' ? { 'aria-hidden': true as const, focusable: 'false' as const } : { role: 'img', 'aria-label': label };
}

function Glow({ id }: { id: string }) {
  // the glow of mark-on-dark; the flood colour comes from CSS (var(--color-accent)), and the light theme switches the filter off
  return (
    <defs>
      <filter id={id} x="-100%" y="-100%" width="300%" height="300%">
        <feGaussianBlur stdDeviation="2.6" result="b" />
        <feFlood className="dz-brand-flood" floodOpacity=".9" />
        <feComposite in2="b" operator="in" result="c" />
        <feMerge>
          <feMergeNode in="c" />
          <feMergeNode in="SourceGraphic" />
        </feMerge>
      </filter>
    </defs>
  );
}

export function DozorMark({ size = 24, status, tone = 'theme', label, className }: DozorMarkProps) {
  const glowId = useId();
  const small = size <= SMALL_MAX;
  // the glow only where the source has it: the large mark with the accent dot (brand or incident)
  const glow = !small && status !== 'ok' && status !== 'offline';
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox="0 0 64 64"
      width={size}
      height={size}
      className={cx('dz-brand', 'dz-mark', `dz-brand-${tone}`, status !== undefined && `dz-mark-${status}`, small && 'dz-mark-small', className)}
      {...a11y(label)}
    >
      {glow && <Glow id={glowId} />}
      <path className="dz-brand-body" d={MARK_PATH} strokeWidth={small ? 7 : 5} strokeLinejoin="round" fill="none" />
      <circle className="dz-brand-dot" cx={small ? 32 : 30} cy="32" r={status === 'incident' ? 6 : 5.5} {...(glow ? { filter: `url(#${glowId})` } : {})} />
    </svg>
  );
}

export interface DozorLogoProps {
  /** Height in px; the width follows the logo (about 3.7 times the height). Default 28. */
  height?: number;
  /** `dark` / `light`: the colours of logo-on-dark / logo-on-light; default follows the theme tokens. */
  variant?: BrandTone;
  label?: string;
  className?: string;
}

/** Mark and word (logo-on-*). The word is drawn in curves, so no font is needed and nothing is text to translate. */
export function DozorLogo({ height = 28, variant = 'theme', label, className }: DozorLogoProps) {
  const glowId = useId();
  const width = Math.round((height * 177.76) / 48 * 100) / 100;
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox={LOGO_VIEWBOX}
      width={width}
      height={height}
      className={cx('dz-brand', 'dz-logo', `dz-brand-${variant}`, className)}
      {...a11y(label)}
    >
      <Glow id={glowId} />
      <path className="dz-brand-body" d={MARK_PATH} strokeWidth={5} strokeLinejoin="round" fill="none" />
      <circle className="dz-brand-dot" cx="30" cy="32" r="5.5" filter={`url(#${glowId})`} />
      <path className="dz-brand-word" transform={WORD_TRANSFORM} d={WORD_PATH} />
    </svg>
  );
}
