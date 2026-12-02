// A production build must never contain the demo mode or the fake session (a fake owner session in a shipped bundle is a sign-in bypass in
// the UI and a lie about the data). Two independent guards: the config REFUSES to build with the switches on, whatever NODE_ENV says,
// and the bundle is searched for the marker that the demo loaders and the fake session carry (a demo page reaches a bundle only through them, so a leak through any other route is caught too).
import type { Plugin } from 'vite';

/** Carried by the two entry points of the demo code, `demo/index.ts` (the demo loaders) and `session/fake.ts` (the fake session), through `demo/marker.ts`; absent from a bundle that tree-shook them away. */
export const DEMO_MARKER = '__dozor_demo_marker_v1__';

export interface BuildSwitches {
  readonly command: string;
  readonly mode: string;
  readonly env: Readonly<Record<string, string | undefined>>;
}

/** Why this build must be refused, or null. `vite build --mode demo`, VITE_DOZOR_FAKE_SESSION=true and VITE_DOZOR_DEMO=true all count. */
export function demoSwitchProblem({ command, mode, env }: BuildSwitches): string | null {
  if (command !== 'build') return null;
  if (mode === 'demo') return 'mode "demo"';
  if (env['VITE_DOZOR_FAKE_SESSION'] === 'true') return 'VITE_DOZOR_FAKE_SESSION=true';
  if (env['VITE_DOZOR_DEMO'] === 'true') return 'VITE_DOZOR_DEMO=true';
  return null;
}

export function assertNoDemoSwitches(switches: BuildSwitches): void {
  const problem = demoSwitchProblem(switches);
  if (problem !== null) throw new Error(`refusing to build: ${problem} would ship the demo pages and the fake session. Demo mode is for the dev server only.`);
}

/** Names of the output files whose code contains the demo marker. */
export function filesWithDemoMarker(files: ReadonlyArray<{ readonly fileName: string; readonly code: string }>): string[] {
  return files.filter((f) => f.code.includes(DEMO_MARKER)).map((f) => f.fileName);
}

export function demoMarkerPlugin(): Plugin {
  return {
    name: 'dozor-demo-marker',
    apply: 'build',
    generateBundle(_options, bundle) {
      const files = Object.values(bundle).flatMap((f) => (f.type === 'chunk' ? [{ fileName: f.fileName, code: f.code }] : []));
      const leaks = filesWithDemoMarker(files);
      if (leaks.length > 0) this.error(`the demo mode or the fake session is in the bundle (${leaks.join(', ')})`);
    },
  };
}
