// The server command of the operators registry (T-198; main.ts runs it, scripts/operator/README.md shows how):
//   issue --name <name>   a new operator; prints its id and its credential ONCE (only the SHA-256 is stored)
//   rotate --id <uuid>    a new credential for an enabled operator; prints it once, the old one stops working
//   disable --id <uuid>   disables an operator for good (never the last enabled one)
//   list                  the operators: id, created, enabled or disabled, name
// Environment:
//   DATABASE_OPERATOR_URL       role dozor_operator, as the API reads it (DATABASE_CA_FILE for a remote database with a private CA)
//   DOZOR_OPERATOR_CREDENTIAL   the credential of the acting operator, enabled; needed by everything but the first `issue` of an empty
//                               registry. Read from the environment, never from the arguments (a shell history and `ps` keep those).
// Every action writes operator_audit_log in the name of the acting operator. Nothing of the environment is ever printed; the only
// secret printed is the new credential of `issue` and `rotate`. Exit: 0 done, 1 refused or failed, 2 wrong use.
import type { DatabaseOptions } from '@dozor/database/client';
import { isUuid } from '@dozor/database/client';
import { type OperatorApiDatabase, operatorDatabaseOptions } from '../../../app/index.ts';
import { disableOperator, issueOperator, listOperators, RegistryError, rotateOperator } from './registry.ts';

export const USAGE = 'usage: operator issue --name <name> | rotate --id <uuid> | disable --id <uuid> | list';
export const EXIT_OK = 0;
export const EXIT_FAILED = 1;
export const EXIT_USAGE = 2;
export const ACTOR_ENV = 'DOZOR_OPERATOR_CREDENTIAL';

export class UsageError extends Error {
  override readonly name = 'UsageError';
}

export type Command =
  | { readonly kind: 'issue'; readonly name: string }
  | { readonly kind: 'rotate'; readonly id: string }
  | { readonly kind: 'disable'; readonly id: string }
  | { readonly kind: 'list' };

/** The arguments; a wrong one is named by its position, never echoed (a credential pasted at the wrong place must not be printed). */
export function parseArgs(argv: readonly string[]): Command {
  const [verb, ...rest] = argv;
  const option = (flag: string): string => {
    if (rest.length !== 2 || rest[0] !== flag || rest[1] === undefined) throw new UsageError(`${String(verb)} takes exactly ${flag} <value>`);
    return rest[1];
  };
  switch (verb) {
    case 'issue':
      return { kind: 'issue', name: option('--name') };
    case 'rotate':
    case 'disable': {
      const id = option('--id');
      if (!isUuid(id)) throw new UsageError('--id takes the id (UUID) of an operator');
      return { kind: verb, id: id.toLowerCase() };
    }
    case 'list':
      if (rest.length > 0) throw new UsageError('list takes no arguments');
      return { kind: 'list' };
    default:
      throw new UsageError('unknown command at position 1');
  }
}

export interface CliDeps {
  /** One line of the result (stdout). */
  readonly out: (line: string) => void;
  /** One line of a refusal or a usage message (stderr). */
  readonly err: (line: string) => void;
  /** Opens the operator database (nothing connects before the first scope). */
  readonly open: (options: DatabaseOptions) => OperatorApiDatabase;
}

function environment(env: Readonly<Record<string, string | undefined>>): { readonly options: DatabaseOptions; readonly actor: string | null } {
  let options: DatabaseOptions | null;
  try {
    options = operatorDatabaseOptions(env['DATABASE_OPERATOR_URL'], env['DATABASE_CA_FILE']);
  } catch (error) {
    // ConfigError names the variable and the problem, never the value.
    throw new UsageError(error instanceof Error ? error.message : 'DATABASE_OPERATOR_URL: invalid');
  }
  if (options === null) throw new UsageError('DATABASE_OPERATOR_URL: not set');
  const actor = env[ACTOR_ENV];
  return { options, actor: actor === undefined || actor === '' ? null : actor };
}

function needActor(actor: string | null): string {
  if (actor === null) throw new UsageError(`${ACTOR_ENV}: not set (the credential of an enabled operator)`);
  return actor;
}

/** Parses, runs and prints; the exit code. A refusal of the registry is a message and 1; an unexpected error is thrown to main.ts. */
export async function runCli(argv: readonly string[], env: Readonly<Record<string, string | undefined>>, deps: CliDeps): Promise<number> {
  let command: Command;
  let options: DatabaseOptions;
  let actor: string | null;
  try {
    command = parseArgs(argv);
    ({ options, actor } = environment(env));
    if (command.kind !== 'issue') needActor(actor);
  } catch (error) {
    if (!(error instanceof UsageError)) throw error;
    deps.err(error.message);
    deps.err(USAGE);
    return EXIT_USAGE;
  }
  const database = deps.open(options);
  try {
    switch (command.kind) {
      case 'issue': {
        const issued = await issueOperator(database, command.name, actor);
        deps.out(`operator ${issued.operatorId}`);
        deps.out(`credential (shown once, store it now): ${issued.credential}`);
        break;
      }
      case 'rotate': {
        const issued = await rotateOperator(database, command.id, needActor(actor));
        deps.out(`operator ${issued.operatorId}`);
        deps.out(`new credential (shown once, the old one no longer works): ${issued.credential}`);
        break;
      }
      case 'disable':
        await disableOperator(database, command.id, needActor(actor));
        deps.out(`operator ${command.id} disabled`);
        break;
      case 'list':
        for (const row of await listOperators(database, needActor(actor))) {
          // The name is the operator's own text, checked printable when it was issued.
          deps.out([row.id, row.createdAt.toISOString(), row.disabledAt === null ? 'enabled' : `disabled ${row.disabledAt.toISOString()}`, row.name].join('\t'));
        }
        break;
    }
    return EXIT_OK;
  } catch (error) {
    if (!(error instanceof RegistryError)) throw error;
    deps.err(`refused (${error.code}): ${error.message}`);
    return EXIT_FAILED;
  } finally {
    await database.close();
  }
}
