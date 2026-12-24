import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { KIT_MARKERS, kitRuleIndex } from './css-order';

// T-475: the stylesheets of the features end up in LAZY chunks, which the page does not link. The css-order plugin fails the
// production build when such a chunk has a rule that starts with a kit class (`.dz-dialog.x`), because a late kit rule could
// reorder the cascade of the shell. This test finds the same mistake in the source, long before an image build does.
const featuresDir = fileURLToPath(new URL('../../features', import.meta.url));

function featureStylesheets(): string[] {
  return readdirSync(featuresDir, { recursive: true, encoding: 'utf8' })
    .filter((name) => name.endsWith('.css'))
    .map((name) => join(featuresDir, name))
    .sort();
}

/** Kit markers that start a selector in `css`, the way the plugin counts them. */
function kitRulesIn(css: string): string[] {
  return KIT_MARKERS.filter((marker) => kitRuleIndex(css, marker) >= 0);
}

describe('stylesheets of the features (lazy chunks)', () => {
  it('the check sees the forms that broke the build and lets the feature-first form through', () => {
    expect(kitRulesIn('.dz-dialog.oncall-create { width: min(560px, 100%); }')).toEqual(['.dz-dialog']);
    expect(kitRulesIn('.a { b: c }\n.dz-btn.svc-row-menu:hover, .dz-btn.svc-row-menu[aria-expanded="true"] { color: red; }')).toEqual(['.dz-btn']);
    expect(kitRulesIn('.oncall-create.dz-dialog { width: 1px; }\n.svc-row-menu.dz-btn:hover { color: red; }')).toEqual([]);
  });

  it('no feature stylesheet starts a selector with a kit class', () => {
    const files = featureStylesheets();
    // fails closed: a wrong folder would otherwise check nothing
    expect(files.length).toBeGreaterThan(0);
    const offenders = files.flatMap((file) =>
      kitRulesIn(readFileSync(file, 'utf8')).map((marker) => `${relative(featuresDir, file)}: ${marker}`),
    );
    expect(offenders).toEqual([]);
  });
});
