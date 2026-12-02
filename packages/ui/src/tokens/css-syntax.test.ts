// No browser needed: the text of every stylesheet is checked the way the CSS tokenizer reads comments.
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const files = readdirSync(join(process.cwd(), 'src'), { recursive: true, encoding: 'utf8' }).filter((f) => f.endsWith('.css'));

describe('stylesheet text', () => {
  it('finds the stylesheets', () => {
    expect(files.length).toBeGreaterThan(25);
  });

  it.each(files)('%s: CSS comment syntax is /* ... */ and nothing of a comment is left over', (f) => {
    const text = readFileSync(join(process.cwd(), 'src', f), 'utf8');
    // a comment runs from "/*" to the FIRST "*/". Whatever is left after removing them is what the browser parses.
    const rest = text.replace(/\/\*[\s\S]*?\*\//g, '');
    expect(rest, 'text after a comment ended early').not.toContain('*/');
    expect(rest, 'unterminated comment').not.toContain('/*');
    expect((rest.match(/\{/g) ?? []).length).toBe((rest.match(/\}/g) ?? []).length);
  });

  it('Inter comes from @fontsource: no Google Fonts request in any stylesheet or entry', () => {
    expect(readFileSync(join(process.cwd(), 'src/tokens/index.ts'), 'utf8')).toContain('@fontsource/inter/400.css');
    const all = readdirSync(join(process.cwd(), 'src'), { recursive: true, encoding: 'utf8' }).filter((f) => f.endsWith('.css') || f.endsWith('index.ts'));
    for (const f of all) expect(readFileSync(join(process.cwd(), 'src', f), 'utf8'), f).not.toMatch(/fonts\.googleapis|fonts\.gstatic/);
  });
});
