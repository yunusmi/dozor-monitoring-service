// WCAG 2.x contrast helpers (pure). Public as `@dozor/ui/contrast`: apps can check their own text/background pairs against the tokens.
export type Rgb = readonly [number, number, number];

export function parseHex(hex: string): Rgb {
  const m = /^#([0-9a-f]{6})$/i.exec(hex.trim());
  if (!m || m[1] === undefined) throw new Error(`not a #rrggbb colour: ${JSON.stringify(hex)}`);
  const n = parseInt(m[1], 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

export function luminance([r, g, b]: Rgb): number {
  const lin = (c: number): number => {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
}

/** `fg` painted over `bg` with opacity `alpha` (0..1). Throws on an alpha outside 0..1 or NaN. */
export function blend(fg: Rgb, bg: Rgb, alpha: number): Rgb {
  if (!(alpha >= 0 && alpha <= 1)) throw new Error(`alpha must be within 0..1, got ${String(alpha)}`);
  const mix = (f: number, b: number): number => Math.round(f * alpha + b * (1 - alpha));
  return [mix(fg[0], bg[0]), mix(fg[1], bg[1]), mix(fg[2], bg[2])];
}

/**
 * Resolves a token value to a colour over `backdrop`: `#rrggbb` or `color-mix(in srgb, #rrggbb N%, transparent)` (the divider tokens).
 * Anything else throws, so a misspelled or unsupported value can never be read as black.
 */
export function resolveColor(value: string, backdrop: Rgb): Rgb {
  const mix = /^color-mix\(in srgb, (#[0-9a-f]{6}) (\d{1,3}(?:\.\d+)?)%, transparent\)$/i.exec(value.trim());
  if (mix?.[1] !== undefined && mix[2] !== undefined) return blend(parseHex(mix[1]), backdrop, Number(mix[2]) / 100);
  return parseHex(value);
}

export function contrastRatio(a: Rgb, b: Rgb): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return ((hi ?? 0) + 0.05) / ((lo ?? 0) + 0.05);
}

export interface TokenPair {
  name: string;
  /** Token name of the text (or mark) colour, e.g. "--color-accent". */
  fg: string;
  /** Token name of what it sits on. */
  bg: string;
  /** Extra opacity of the foreground (text at 55%, a paragraph with opacity .8). */
  alpha?: number;
  /** The background is `bg` with this token mixed over it at `alpha` (a button hover: accent at 12% over the surface). */
  bgTint?: { token: string; alpha: number };
  /** Required ratio: 4.5 text, 3 for non-text (outlines, marks). */
  min: number;
}

function token(tokens: Readonly<Record<string, string>>, name: string): string {
  const value = tokens[name];
  if (value === undefined) throw new Error(`unknown token ${name}`);
  return value;
}

/** Contrast of a pair under one theme's token values. An unknown (misspelled) token throws instead of being read as black. */
export function tokenRatio(tokens: Readonly<Record<string, string>>, pair: TokenPair): number {
  const base = parseHex(token(tokens, pair.bg));
  const bg = pair.bgTint === undefined ? base : blend(resolveColor(token(tokens, pair.bgTint.token), base), base, pair.bgTint.alpha);
  const fg = resolveColor(token(tokens, pair.fg), bg);
  return contrastRatio(pair.alpha === undefined ? fg : blend(fg, bg, pair.alpha), bg);
}
