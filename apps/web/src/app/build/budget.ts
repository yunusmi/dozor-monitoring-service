// Bundle budget: the build fails when what a first visit downloads grows past the limit. Sizes are gzip bytes.
import { gzipSync } from 'node:zlib';
import type { Plugin } from 'vite';

export interface Budget {
  /** The entry chunk with everything it imports statically (what the first paint needs), JS only. */
  readonly initialJs: number;
  /** CSS of those chunks. */
  readonly initialCss: number;
  /** Any single JS chunk (a lazy feature screen included). */
  readonly anyChunk: number;
}

export interface OutputItem {
  readonly fileName: string;
  readonly kind: 'js' | 'css';
  readonly gzipBytes: number;
  readonly isEntry: boolean;
  /** Statically imported chunk file names (not dynamic imports). */
  readonly imports: readonly string[];
  /** CSS files that this chunk pulls in. */
  readonly css: readonly string[];
}

export function gzipSize(content: string | Uint8Array): number {
  return gzipSync(content).length;
}

export function measure(items: readonly OutputItem[]): { initialJs: number; initialCss: number; largestChunk: { name: string; bytes: number } } {
  const byName = new Map(items.map((i) => [i.fileName, i]));
  const seen = new Set<string>();
  const css = new Set<string>();
  const visit = (name: string): void => {
    if (seen.has(name)) return;
    seen.add(name);
    const item = byName.get(name);
    if (item === undefined) return;
    for (const c of item.css) css.add(c);
    for (const dep of item.imports) visit(dep);
  };
  for (const item of items) if (item.isEntry) visit(item.fileName);
  const initialJs = [...seen].reduce((sum, n) => sum + (byName.get(n)?.gzipBytes ?? 0), 0);
  const initialCss = [...css].reduce((sum, n) => sum + (byName.get(n)?.gzipBytes ?? 0), 0);
  const js = items.filter((i) => i.kind === 'js');
  const largest = js.reduce<{ name: string; bytes: number }>((best, i) => (i.gzipBytes > best.bytes ? { name: i.fileName, bytes: i.gzipBytes } : best), { name: '', bytes: 0 });
  return { initialJs, initialCss, largestChunk: largest };
}

/** Violations as readable lines; empty when the build is within budget. */
export function checkBudget(items: readonly OutputItem[], budget: Budget): string[] {
  const m = measure(items);
  const kb = (n: number): string => `${(n / 1024).toFixed(1)} KB`;
  const out: string[] = [];
  if (m.initialJs > budget.initialJs) out.push(`initial JS ${kb(m.initialJs)} gzip exceeds the budget ${kb(budget.initialJs)}`);
  if (m.initialCss > budget.initialCss) out.push(`initial CSS ${kb(m.initialCss)} gzip exceeds the budget ${kb(budget.initialCss)}`);
  if (m.largestChunk.bytes > budget.anyChunk) out.push(`chunk ${m.largestChunk.name} ${kb(m.largestChunk.bytes)} gzip exceeds the budget ${kb(budget.anyChunk)}`);
  return out;
}

export function budgetPlugin(budget: Budget): Plugin {
  return {
    name: 'dozor-budget',
    apply: 'build',
    generateBundle(_options, bundle) {
      const items: OutputItem[] = [];
      for (const file of Object.values(bundle)) {
        if (file.type === 'chunk') {
          items.push({
            fileName: file.fileName,
            kind: 'js',
            gzipBytes: gzipSize(file.code),
            isEntry: file.isEntry,
            imports: file.imports,
            css: [...(file.viteMetadata?.importedCss ?? [])],
          });
        } else if (file.fileName.endsWith('.css')) {
          items.push({ fileName: file.fileName, kind: 'css', gzipBytes: gzipSize(file.source), isEntry: false, imports: [], css: [] });
        }
      }
      const problems = checkBudget(items, budget);
      if (problems.length > 0) this.error(`bundle budget exceeded:\n- ${problems.join('\n- ')}`);
    },
  };
}
