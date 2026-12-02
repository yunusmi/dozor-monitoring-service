import type { ModuleLoaders } from './features/registry';

/**
 * Feature discovery: every `src/features/<id>/feature.ts` is found by this glob. Nothing else lists features, so a new feature
 * is one new directory. The loaders are lazy: the registry imports them all at start, one failing module does not stop the rest.
 */
export const featureLoaders: ModuleLoaders = import.meta.glob('../features/*/feature.ts');
