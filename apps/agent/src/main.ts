// Entry of the agent binary: settings from the environment, the agent, and a clean stop on SIGTERM and SIGINT.
import { Agent } from './agent.ts';
import { createLogger } from './log/log.ts';
import { loadSettings, SETTINGS_HELP, SettingsError, type Settings } from './settings.ts';
import { AGENT_VERSION } from './version.ts';

/** A stop that takes longer than this ends the process anyway. */
export const HARD_EXIT_MS = 15_000;

export interface MainIo {
  readonly argv: readonly string[];
  readonly env: Record<string, string | undefined>;
  readonly out: (line: string) => void;
  readonly err: (line: string) => void;
  readonly onSignal: (signal: 'SIGTERM' | 'SIGINT', handler: () => void) => void;
  readonly exit: (code: number) => void;
}

/** Returns the exit code for --help, --version and bad settings; null while the agent runs (it exits on a signal). */
export function main(io: MainIo): number | null {
  if (io.argv.includes('--help') || io.argv.includes('-h')) {
    io.out(SETTINGS_HELP);
    return 0;
  }
  if (io.argv.includes('--version')) {
    io.out(AGENT_VERSION);
    return 0;
  }
  let settings: Settings;
  try {
    settings = loadSettings(io.env);
  } catch (error) {
    // the name of the variable and what is wrong with it; never a value
    io.err(error instanceof SettingsError ? `dozor-agent: ${error.message}` : 'dozor-agent: the settings cannot be read');
    return 2;
  }
  const holder: { agent: Agent | null } = { agent: null };
  const log = createLogger({
    sink: io.out,
    level: settings.logLevel,
    secrets: function* () {
      yield settings.token.expose();
      if (holder.agent !== null) yield* holder.agent.secrets.texts();
    },
  });
  const agent = new Agent(settings, { log });
  holder.agent = agent;
  let stopping = false;
  const stop = (): void => {
    if (stopping) {
      // a second signal: no more waiting
      io.exit(1);
      return;
    }
    stopping = true;
    const hard = setTimeout(() => io.exit(1), HARD_EXIT_MS);
    void agent.stop().then(
      () => {
        clearTimeout(hard);
        io.exit(0);
      },
      () => io.exit(1),
    );
  };
  io.onSignal('SIGTERM', stop);
  io.onSignal('SIGINT', stop);
  agent.start();
  return null;
}

const isEntry = typeof require !== 'undefined' && typeof module !== 'undefined' && require.main === module;
if (isEntry || process.argv[1]?.endsWith('main.ts') === true) {
  const code = main({
    argv: process.argv.slice(2),
    env: process.env,
    out: (line) => process.stdout.write(`${line}\n`),
    err: (line) => process.stderr.write(`${line}\n`),
    onSignal: (signal, handler) => process.on(signal, handler),
    exit: (exitCode) => process.exit(exitCode),
  });
  if (code !== null) process.exitCode = code;
}
