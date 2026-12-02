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

export function cssOrderPlugin(): Plugin {
  return {
    name: 'dozor-css-order',
    apply: 'build',
    generateBundle(_options, bundle) {
      for (const file of Object.values(bundle)) {
        if (file.type !== 'asset' || !file.fileName.endsWith('.css')) continue;
        const css = typeof file.source === 'string' ? file.source : new TextDecoder().decode(file.source);
        const problems = cssOrderProblems(css);
        if (problems.length > 0) this.error(`CSS order of ${file.fileName}:\n- ${problems.join('\n- ')}`);
      }
    },
  };
}
