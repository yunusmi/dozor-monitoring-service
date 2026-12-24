// A production bundle must be built as production. Vite derives `import.meta.env.DEV` and the React build it bundles from its own final
// decision (`isProduction`), which NODE_ENV from the shell (test, staging, development) or from a dotenv file (applied after the config
// function has run) can turn off. So the guard checks that final decision in configResolved, not NODE_ENV or the mode.
// (Until T-207 a non-production build also carried the fake operator API; main.tsx now uses the real one in every build.)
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
  if (problem !== null) {
    throw new Error(`refusing to build: ${problem}; it would ship development code (the development build of React). Build with NODE_ENV=production or unset.`);
  }
}
