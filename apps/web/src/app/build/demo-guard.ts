// A production build must never contain the demo mode, the fake session or the fake sources of the screens (a fake owner session in a shipped
// bundle is a sign-in bypass in the UI and a lie about the data). Independent guards: the config REFUSES to build with the switches on,
// whatever NODE_ENV says (a demo mode, a fake-session variable, the define of the fake sources), the bundle is searched for the marker
// that the demo loaders and the fake session carry, and the bundled modules are checked for any demo module (a fake source included).
import type { Plugin } from 'vite';

/** Carried by the two entry points of the demo code, `demo/index.ts` (the demo loaders) and `session/fake.ts` (the fake session), through `demo/marker.ts`; absent from a bundle that tree-shook them away. */
export const DEMO_MARKER = '__dozor_demo_marker_v1__';

/**
 * The define that switches the screens to their fake sources (app/demo/env.d.ts): set to true by the public demo build
 * (build/public-demo.ts) and, through demoMarkerPlugin, by the dev server in demo mode. A production build that has it is refused, and
 * the key has no VITE_ prefix, so no env file or variable can set it.
 */
export const DEMO_DATA_DEFINE = 'import.meta.env.DOZOR_DEMO_DATA';

/** Fake data and demo pages: the fakes of the features (`fake.ts`, `fakeList.ts`, `fakeNotices.ts`), the fake session and the demo directory. */
const DEMO_MODULE = /(?:[\\/]fake[A-Za-z]*\.tsx?|[\\/]app[\\/]demo[\\/].*)$/;

/** Ids of the bundled modules that are demo code (fake sources, the fake session, demo pages); a query suffix (`?raw`) is ignored. */
export function demoModules(moduleIds: readonly string[]): string[] {
  return moduleIds.filter((id) => DEMO_MODULE.test(id.replace(/\?.*$/, '')));
}

/** Why a build with this define must be refused, or null: the switch of the fake sources is on. */
export function demoDefineProblem(define: Readonly<Record<string, unknown>> | undefined): string | null {
  const value = define?.[DEMO_DATA_DEFINE];
  return value === undefined || value === 'false' || value === false ? null : `define ${DEMO_DATA_DEFINE}`;
}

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

/**
 * The guard of a production build: refuses the define of the fake sources (config) and fails a bundle that carries the demo marker or any
 * demo module, a fake source of a feature included (a fake reaches a bundle only when its switch was not folded to false).
 * On the dev server it is what turns the fake sources on in demo mode (`vite --mode demo`), the same switch as the public demo build.
 */
export function demoMarkerPlugin(): Plugin {
  return {
    name: 'dozor-demo-marker',
    config(_config, { command, mode }) {
      return command === 'serve' && mode === 'demo' ? { define: { [DEMO_DATA_DEFINE]: 'true' } } : undefined;
    },
    configResolved(config) {
      if (config.command !== 'build') return;
      const problem = demoDefineProblem(config.define);
      if (problem !== null) throw new Error(`refusing to build: ${problem} would ship the fake sources. It belongs to the public demo build (build/public-demo.ts) only.`);
    },
    generateBundle(_options, bundle) {
      const chunks = Object.values(bundle).flatMap((f) => (f.type === 'chunk' ? [f] : []));
      const leaks = filesWithDemoMarker(chunks.map((c) => ({ fileName: c.fileName, code: c.code })));
      const fakes = chunks.flatMap((c) => demoModules(c.moduleIds).map((id) => `${c.fileName}: ${id}`));
      const problems = [
        ...(leaks.length > 0 ? [`the demo mode or the fake session is in the bundle (${leaks.join(', ')})`] : []),
        ...(fakes.length > 0 ? [`demo modules (fake sources) are in the bundle (${fakes.join(', ')})`] : []),
      ];
      if (problems.length > 0) this.error(problems.join('; '));
    },
  };
}
