// main.tsx picks the FAKE operator API when import.meta.env.DEV is true. Vite derives DEV from its own final decision (`isProduction`),
// which NODE_ENV from the shell (test, staging, development) or from a dotenv file (applied after the config function has run) can turn
// off. So the guard checks that final decision in configResolved, not NODE_ENV or the mode.
export interface ResolvedBuild {
  readonly command: string;
  readonly isProduction: boolean;
}

/** Why this build must be refused, or null. */
export function productionBuildProblem({ command, isProduction }: ResolvedBuild): string | null {
  if (command !== 'build' || isProduction) return null;
  return 'vite resolved a non-production build (NODE_ENV is not "production")';
}

export function assertProductionBuild(resolved: ResolvedBuild): void {
  const problem = productionBuildProblem(resolved);
  if (problem !== null) throw new Error(`refusing to build: ${problem}; it would ship the fake operator API. Build with NODE_ENV=production or unset.`);
}
