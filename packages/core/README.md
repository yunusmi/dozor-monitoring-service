# @dozor/core

Pure domain logic of Dozor: no I/O, no dependencies, no system clock. Time, randomness and data come in as arguments.

- One directory per domain (`src/<domain>/index.ts`), imported as `@dozor/core/<domain>`. Domains do not import each other.
- Only erasable TypeScript (no enum, namespace, parameter properties): tests run with `node --experimental-strip-types`.
  Relative imports carry the `.ts` extension, type-only imports use `import type`.
- Functions return decisions (what to write, what to send); the database and the queues are changed by the callers.
