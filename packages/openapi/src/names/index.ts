// Names of the shared schemas of the document, taken from the contracts: a shared subtree that IS the JSON Schema of an exported
// zod schema is called `<module>.<Export>` (`common.CheckConfig`). The name depends on the export alone, not on where the subtree
// occurs first or on the order of the operations, so an unrelated contract change does not rename it. A subtree that is no export
// keeps the content-hash name of ../share.
//
// An export is indexed in the two forms the document uses: the OUTPUT side with open objects (responses) under `<module>.<Export>`,
// and the INPUT side (requests) under the same name when it is equal, else under `<module>.<Export>.input`.
// Not indexed: what is no zod schema, a recursive export (`$defs` or `#`: such types are hoisted per operation, ../schema), and
// an export zod cannot write without the input-type fallback.
import { z } from 'zod';
import type { ContractModule } from '../endpoints/index.ts';
import { canonicalKey } from '../json/index.ts';
import { toSchema } from '../schema/index.ts';

const NAME = /^[A-Za-z0-9_-]+$/;

/**
 * When two exports have the same schema (a re-export, an alias), `common` wins, then the module name, then the export name, in
 * code-point order: the choice does not depend on the order of the list.
 */
function before(a: { readonly module: string; readonly name: string }, b: { readonly module: string; readonly name: string }): boolean {
  const rank = (m: string): number => (m === 'common' ? 0 : 1);
  if (rank(a.module) !== rank(b.module)) return rank(a.module) < rank(b.module);
  if (a.module !== b.module) return a.module < b.module;
  return a.name < b.name;
}

/** canonicalKey of a schema -> component name. */
export function contractNames(modules: readonly ContractModule[]): ReadonlyMap<string, string> {
  const best = new Map<string, { readonly module: string; readonly name: string; readonly component: string }>();
  const offer = (key: string, module: string, name: string, component: string): void => {
    const known = best.get(key);
    if (known === undefined || before({ module, name }, known)) best.set(key, { module, name, component });
  };
  for (const m of modules) {
    if (!NAME.test(m.name)) throw new Error(`contract module name ${m.name} is not a component name`);
    for (const [name, value] of Object.entries(m.exports)) {
      if (!(value instanceof z.ZodType) || !NAME.test(name)) continue;
      const output = toSchema(value, 'output', { open: true });
      const input = toSchema(value, 'input');
      if (output.inputTypeFallback || input.inputTypeFallback) continue;
      const out = canonicalKey(output.schema);
      const inp = canonicalKey(input.schema);
      // A recursive export (`$defs`, or `#` for itself) never occurs in the document as written: its references are hoisted.
      if (out.includes('"$defs"') || inp.includes('"$defs"') || out.includes('"$ref":"#"') || inp.includes('"$ref":"#"')) continue;
      offer(out, m.name, name, `${m.name}.${name}`);
      if (inp !== out) offer(inp, m.name, name, `${m.name}.${name}.input`);
    }
  }
  return new Map([...best].map(([key, v]) => [key, v.component]));
}
