// The cascade of the shell: at equal specificity the LATER rule wins, so app.css (placement of the shell) must come after the CSS of
// the UI kit in the emitted stylesheet. The import order of main.tsx makes it so; this plugin checks the real bundle, because a
// bundler may order CSS differently from the source (and a test of the source text cannot see that).
import type { Plugin } from 'vite';

/** First rule of app.css and rules of the kit components the shell is built from. */
export const APP_MARKER = '.app-skip';
export const KIT_MARKERS: readonly string[] = ['.dz-sidebar', '.dz-menu', '.dz-btn', '.dz-drawer', '.dz-dialog'];

const CLASS_CHAR = /[A-Za-z0-9_-]/;
const SELECTOR_START = /[{};,(&]/;

/**
 * Index of the first rule of the kit that STARTS with `marker`, or -1. A marker counts only at the start of a selector (the
 * stylesheet start, or after `{` `}` `;` `,`; not after a combinator or as a part of a compound such as `.x .dz-btn`) and only when
 * it ends at a class boundary (`.dz-menu` is not `.dz-menu-wrap`). `(` and `&` also start a selector (`:is(.dz-btn)`, nested
 * `&.dz-btn`). Comments are ignored; strings are NOT tokenised. Compound forms that put something before the marker
 * (`button.dz-btn`, `.is-open.dz-dialog`) stay undetected on purpose. Text, not a CSS parser: enough for the
 * minified output of the bundler.
 */
export function kitRuleIndex(css: string, marker: string): number {
  const text = css.replace(/\/\*[\s\S]*?\*\//g, (c) => ' '.repeat(c.length));
  for (let at = text.indexOf(marker); at >= 0; at = text.indexOf(marker, at + 1)) {
    if (CLASS_CHAR.test(text[at + marker.length] ?? '')) continue;
    let before = at - 1;
    while (before >= 0 && /\s/.test(text[before] ?? '')) before--;
    if (before < 0 || SELECTOR_START.test(text[before] ?? '')) return at;
  }
  return -1;
}

/** Problems of the order in one stylesheet: a kit rule that is first met AFTER the app's own rules would override them. */
export function cssOrderProblems(css: string): string[] {
  const app = css.indexOf(APP_MARKER);
  if (app < 0) return [];
  const problems: string[] = [];
  for (const marker of KIT_MARKERS) {
    const at = kitRuleIndex(css, marker);
    if (at < 0) continue;
    if (at > app) problems.push(`${marker} comes after ${APP_MARKER}: the kit would override app.css at equal specificity`);
  }
  return problems;
}

/** The stylesheets of an html page in the order the browser applies them (a later link wins at equal specificity). */
export function linkedStylesheets(html: string): string[] {
  const out: string[] = [];
  for (const tag of html.match(/<link\b[^>]*>/gi) ?? []) {
    if (!/\brel=["']?stylesheet/i.test(tag)) continue;
    const href = /\bhref=["']?([^"'\s>]+)/i.exec(tag)?.[1];
    if (href !== undefined) out.push(href);
  }
  return out;
}

export type BundleAsset = { readonly type: 'asset'; readonly fileName: string; readonly source: string | Uint8Array };
export type BundleChunk = { readonly type: 'chunk'; readonly fileName: string };
export type CssOrderBundle = Readonly<Record<string, BundleAsset | BundleChunk>>;

/**
 * The page links several stylesheets (the bundler splits CSS per chunk), so the cascade is what they make TOGETHER, in link order:
 * a kit rule in an earlier file is fine, the app's own rules in the same file may name kit classes as overrides.
 * Fails closed if any linked stylesheet is missing or if none of the linked stylesheets contains APP_MARKER.
 */
export function cssOrderProblemsOfPage(html: string, cssOf: (href: string) => string | undefined): string[] {
  const problems: string[] = [];
  const parts: string[] = [];
  for (const href of linkedStylesheets(html)) {
    const css = cssOf(href);
    if (css === undefined) problems.push(`linked stylesheet "${href}" was not found in the bundle`);
    else parts.push(css);
  }
  const combined = parts.join('\n');
  if (!combined.includes(APP_MARKER)) {
    problems.push(`no linked stylesheet contains ${APP_MARKER}: the CSS order check looked at nothing`);
  }
  return [...problems, ...cssOrderProblems(combined)];
}

function decodeSource(source: string | Uint8Array): string {
  return typeof source === 'string' ? source : new TextDecoder().decode(source);
}

function findBundleAsset(bundle: CssOrderBundle, href: string): BundleAsset | undefined {
  const normalized = href.replace(/^[./]+/, '').replace(/^\//, '');
  const direct = bundle[normalized];
  const entry = direct ?? Object.values(bundle).find((f) => f.fileName === normalized || href.endsWith(`/${f.fileName}`) || href === f.fileName);
  if (entry === undefined || entry.type !== 'asset') return undefined;
  return entry;
}

/**
 * Checks both the linked stylesheets of the page and that no unlinked CSS asset in the bundle carries a kit marker rule.
 * Any stylesheet linked from the page but outside the bundle fails the build ON PURPOSE (fail closed): the check cannot see its
 * rules, so it cannot vouch for the cascade.
 */
export function cssOrderProblemsOfBundle(html: string, bundle: CssOrderBundle | undefined): string[] {
  if (bundle === undefined) {
    return ['ctx.bundle is undefined: CSS order check requires a build bundle'];
  }
  const linkedFiles = new Set<string>();
  const problems = cssOrderProblemsOfPage(html, (href) => {
    const asset = findBundleAsset(bundle, href);
    if (asset === undefined) return undefined;
    linkedFiles.add(asset.fileName);
    return decodeSource(asset.source);
  });
  for (const entry of Object.values(bundle)) {
    if (entry.type !== 'asset' || !entry.fileName.endsWith('.css')) continue;
    if (linkedFiles.has(entry.fileName)) continue;
    const css = decodeSource(entry.source);
    for (const marker of KIT_MARKERS) {
      if (kitRuleIndex(css, marker) >= 0) {
        problems.push(`unlinked stylesheet "${entry.fileName}" contains kit rule ${marker}: a lazy CSS chunk could override ${APP_MARKER}`);
      }
    }
  }
  return problems;
}

export function cssOrderPlugin(): Plugin {
  return {
    name: 'dozor-css-order',
    apply: 'build',
    transformIndexHtml: {
      order: 'post',
      handler(html, ctx) {
        const problems = cssOrderProblemsOfBundle(html, ctx.bundle);
        if (problems.length > 0) throw new Error(`CSS order of the linked stylesheets of ${ctx.filename}:\n- ${problems.join('\n- ')}`);
        return undefined;
      },
    },
  };
}
