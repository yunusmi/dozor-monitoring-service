// main.tsx picks the FAKE operator API when import.meta.env.DEV is true, and vite derives DEV from NODE_ENV / mode. A build made in a
// development mode would therefore ship a fake panel with invented data; it is refused whatever else is set.
export interface BuildContext {
  readonly command: string;
  readonly mode: string;
  readonly nodeEnv: string | undefined;
}

/** Why this build must be refused, or null. */
export function devBuildProblem({ command, mode, nodeEnv }: BuildContext): string | null {
  if (command !== 'build') return null;
  if (nodeEnv === 'development') return 'NODE_ENV=development';
  if (mode === 'development') return 'mode "development"';
  return null;
}

export function assertProductionBuild(context: BuildContext): void {
  const problem = devBuildProblem(context);
  if (problem !== null) throw new Error(`refusing to build: ${problem} would ship the fake operator API. Use a production build.`);
}
