import type { ModuleLoaders } from '../features/registry';

/**
 * Demo mode: fake pages and fake data so that the shell can be looked at in a browser before the real features exist.
 * Started with `pnpm --filter @dozor/web exec vite --mode demo` (development only: main.tsx imports this module behind
 * `import.meta.env.DEV`, so a production build contains neither these pages nor the fake session).
 */
export const demoLoaders: ModuleLoaders = import.meta.glob('./features/*/feature.ts');
