// The cascade of the shell: at equal specificity the LATER rule wins, so app.css (placement of the shell) must come after the CSS of
// the UI kit in the emitted stylesheet. The import order of main.tsx makes it so; this plugin checks the real bundle, because a
// bundler may order CSS differently from the source (and a test of the source text cannot see that).
import type { Plugin } from 'vite';

/** First rule of app.css and rules of the kit components the shell is built from. */
export const APP_MARKER = '.app-skip';
export const KIT_MARKERS: readonly string[] = ['.dz-sidebar', '.dz-menu', '.dz-btn', '.dz-drawer', '.dz-dialog'];

/** Problems of the order in one stylesheet: a kit rule that is first met AFTER the app's own rules would override them. */
export function cssOrderProblems(css: string): string[] {
  const app = css.indexOf(APP_MARKER);
  if (app < 0) return [];
  const problems: string[] = [];
  for (const marker of KIT_MARKERS) {
    const at = css.indexOf(marker);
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

/**
 * The page links several stylesheets (the bundler splits CSS per chunk), so the cascade is what they make TOGETHER, in link order:
 * a kit rule in an earlier file is fine, the app's own rules in the same file may name kit classes as overrides.
 */
export function cssOrderProblemsOfPage(html: string, cssOf: (href: string) => string | undefined): string[] {
  const css = linkedStylesheets(html).map((href) => cssOf(href) ?? '').join('\n');
  return cssOrderProblems(css);
}

export function cssOrderPlugin(): Plugin {
  return {
    name: 'dozor-css-order',
    apply: 'build',
    transformIndexHtml: {
      order: 'post',
      handler(html, ctx) {
        const bundle = ctx.bundle;
        if (bundle === undefined) return undefined;
        const problems = cssOrderProblemsOfPage(html, (href) => {
          const file = bundle[href.replace(/^[./]+/, '').replace(/^\//, '')] ?? Object.values(bundle).find((f) => href.endsWith(f.fileName));
          if (file === undefined || file.type !== 'asset') return undefined;
          return typeof file.source === 'string' ? file.source : new TextDecoder().decode(file.source);
        });
        if (problems.length > 0) throw new Error(`CSS order of the linked stylesheets of ${ctx.filename}:\n- ${problems.join('\n- ')}`);
        return undefined;
      },
    },
  };
}
