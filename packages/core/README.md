# @dozor/core

Pure domain logic of Dozor: no I/O, no dependencies, no system clock. Time, randomness and data come in as arguments.

- One directory per domain (`src/<domain>/index.ts`), imported as `@dozor/core/<domain>`. Domains do not import each other.
- No `node:` built-ins in product code (the code also runs in the browser); `node:test` and `node:assert` only in tests.
- Tests live next to the code and are named `*.test.ts`; only `.ts` files in `src`. The runner (`scripts/run-tests.mjs`) is red when
  there are no tests, when a domain has none, when a test file has no passed test, or when any test is skipped or todo;
  ending the process in a test is an error. Run: `pnpm --filter @dozor/core test`.
- Only erasable TypeScript (no enum, namespace, parameter properties): tests run with `node --experimental-strip-types`.
  Relative imports carry the `.ts` extension, type-only imports use `import type`.
- Functions return decisions (what to write, what to send); the database and the queues are changed by the callers.
- An open product question is an explicit parameter without a default, never a silent choice.
