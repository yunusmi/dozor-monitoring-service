import type { ModuleLoaders } from '../features/registry';
import { MARKER } from './marker';

const pages: ModuleLoaders = import.meta.glob('./features/*/feature.ts');

/**
 * Demo mode: fake pages and fake data so that the shell can be looked at in a browser before the real features exist.
 * Started with `pnpm --filter @dozor/web exec vite --mode demo` (development only: main.tsx imports this module behind
 * `import.meta.env.DEV`, so a production build contains neither these pages nor the fake session).
 *
 * The loaders carry the build check's marker (build/demo-guard.ts) as a non-enumerable property: it is read by nobody at run time,
 * but defining it is a side effect the bundler keeps, so a bundle with the demo pages always contains the marker.
 */
export const demoLoaders: ModuleLoaders = Object.defineProperty({ ...pages }, 'marker', { value: MARKER, enumerable: false });
