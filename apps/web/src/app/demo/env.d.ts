// The one switch between the API and the fake sources of the features (T-501). A screen reads `import.meta.env.DOZOR_DEMO_DATA` where it
// chooses its source, and nothing else decides it, so the dev demo and the public demo cannot drift apart.
//
// Why a define and not an exported constant: a production build must drop every `import('./fake')`, and the bundler does not inline a
// constant of a shared module into the lazy chunks of the screens (measured on T-501: all 27 fake modules stayed in the bundle). A define
// is replaced in the source of each module, so the condition folds to false and the import is removed.

interface ImportMetaEnv {
  /**
   * true when the screens run on their fake sources: set by the public demo build (build/public-demo.ts) and by the build guard plugin
   * for the dev server in demo mode (`vite --mode demo`, build/demo-guard.ts DEMO_DATA_DEFINE). Undefined in a production build and in
   * tests; a production build that defines it is refused. No VITE_ prefix: no env file or variable can set it.
   */
  readonly DOZOR_DEMO_DATA?: boolean;
}
