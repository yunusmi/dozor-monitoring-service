import { DEMO_MARKER } from '../build/demo-guard';

/**
 * Every demo and fake module imports and uses this, so that the build check (build/demo-guard.ts) can tell whether any of them
 * reached a bundle. It lives in the demo directory: the app itself never imports it.
 */
export const MARKER: string = DEMO_MARKER;
