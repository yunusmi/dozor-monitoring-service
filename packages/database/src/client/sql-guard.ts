// What a statement inside a scope may be. Three lines: the server accepts one statement per message (extended protocol, see lease.ts),
// this filter refuses statements that could change the transaction or the settings, and the context is checked again before COMMIT.
// Literals and comments are skipped by a small lexer, so a value such as 'set_config' in a search is not an obstacle.

/** Refused wherever they appear as a name: they change settings, run SQL given as text, or reach data outside the tables. */
const FORBIDDEN_NAMES: ReadonlySet<string> = new Set([
  'set_config',
  'query_to_xml',
  'query_to_xmlschema',
  'query_to_xml_and_xmlschema',
  'cursor_to_xml',
  'cursor_to_xmlschema',
  'ts_stat',
  'ts_rewrite',
  'pg_notify',
  'pg_stat_activity',
  'pg_stat_get_activity',
  'pg_cancel_backend',
  'pg_terminate_backend',
  'pg_settings',
  'pg_replication_slots',
]);
const FORBIDDEN_PREFIXES = ['lo_', 'dblink', 'table_to_xml', 'schema_to_xml', 'database_to_xml', '_timescaledb', 'timescaledb_', 'pg_read_', 'pg_ls_', 'pg_logical_'];
const FORBIDDEN_JOB_NAMES: ReadonlySet<string> = new Set(['add_job', 'alter_job', 'run_job', 'delete_job', 'largeobject', 'loread', 'lowrite']);
const FIRST_WORDS: ReadonlySet<string> = new Set(['select', 'insert', 'update', 'delete', 'with', 'values', 'merge']);
/** Exactly what Sequelize writes for a nested transaction. The settings are made before any savepoint, so a rollback keeps them. */
const SAVEPOINT = /^(?:SAVEPOINT|ROLLBACK TO SAVEPOINT) "[0-9a-f-]{36}-sp-\d{1,9}";?$/;

/** How Sequelize writes a Buffer. Not followed by another literal, which would continue this one. */
const HEX_BYTES = /^E'\\\\x[0-9a-f]*'(?!\s*')/;

export type StatementProblem = 'empty' | 'statement' | 'name' | 'several' | 'escape' | 'unterminated';

const isLetter = (c: string): boolean => /[A-Za-z_]/.test(c) || c.charCodeAt(0) > 127;
const isWord = (c: string): boolean => isLetter(c) || /[0-9$]/.test(c);

function forbiddenName(name: string): boolean {
  return FORBIDDEN_NAMES.has(name) || FORBIDDEN_JOB_NAMES.has(name) || FORBIDDEN_PREFIXES.some((prefix) => name.startsWith(prefix));
}

/** The end of a '...' or "..." token (the index after the closing quote), or -1. A doubled quote stays inside. */
function quotedEnd(sql: string, start: number, quote: string): number {
  for (let i = start; i < sql.length; i += 1) {
    if (sql[i] === quote) {
      if (sql[i + 1] === quote) i += 1;
      else return i + 1;
    }
  }
  return -1;
}

function commentEnd(sql: string, start: number): number {
  let depth = 1;
  for (let i = start; i < sql.length; i += 1) {
    if (sql.startsWith('/*', i)) {
      depth += 1;
      i += 1;
    } else if (sql.startsWith('*/', i)) {
      depth -= 1;
      i += 1;
      if (depth === 0) return i + 1;
    }
  }
  return -1;
}

/** Null: the statement may run. Everything the lexer does not understand is refused. */
export function statementProblem(sql: string): StatementProblem | null {
  if (SAVEPOINT.test(sql)) return null;
  let first: string | null = null;
  let ended = false;
  let i = 0;
  while (i < sql.length) {
    const c = sql[i] ?? '';
    if (/\s/.test(c)) {
      i += 1;
    } else if (sql.startsWith('--', i)) {
      const end = sql.slice(i).search(/[\r\n]/);
      i = end === -1 ? sql.length : i + end + 1;
    } else if (sql.startsWith('/*', i)) {
      i = commentEnd(sql, i + 2);
      if (i === -1) return 'unterminated';
    } else if (ended) {
      return 'several';
    } else if (c === ';') {
      ended = true;
      i += 1;
    } else if (first === null && `'"$`.includes(c)) {
      return 'statement';
    } else if (c === "'") {
      i = quotedEnd(sql, i + 1, "'");
      if (i === -1) return 'unterminated';
    } else if (c === '"') {
      const end = quotedEnd(sql, i + 1, '"');
      if (end === -1) return 'unterminated';
      if (forbiddenName(sql.slice(i + 1, end - 1).toLowerCase())) return 'name';
      i = end;
    } else if (c === '$' && /^[$](?:[A-Za-z_][A-Za-z0-9_]*)?[$]/.test(sql.slice(i))) {
      const tag = /^\$[^$]*\$/.exec(sql.slice(i))?.[0] ?? '$$';
      const end = sql.indexOf(tag, i + tag.length);
      if (end === -1) return 'unterminated';
      i = end + tag.length;
    } else if (c === '$' && !/[0-9]/.test(sql[i + 1] ?? '')) {
      return 'escape';
    } else if (isLetter(c)) {
      let end = i + 1;
      while (end < sql.length && isWord(sql[end] ?? '')) end += 1;
      const word = sql.slice(i, end).toLowerCase();
      const next = sql[end];
      // U&"..." and U&'...' spell names with escapes and would hide one. E'...' goes on in the next literal after a line break, which
      // this lexer would read differently from the server. The only one needed is the bytea of Sequelize, hex digits and no continuation.
      if (word === 'u' && next === '&' && (sql[end + 1] === '"' || sql[end + 1] === "'")) return 'escape';
      if (word === 'e' && next === "'") {
        const bytes = HEX_BYTES.exec(sql.slice(i))?.[0];
        if (first === null || bytes === undefined) return 'escape';
        i += bytes.length;
        continue;
      }
      if (forbiddenName(word)) return 'name';
      if (first === null) {
        if (!FIRST_WORDS.has(word)) return 'statement';
        first = word;
      }
      i = end;
    } else {
      // A first token that is not a word: only an opening parenthesis of `(SELECT ...)`.
      if (first === null && c !== '(') return 'statement';
      if (/[0-9]/.test(c)) {
        while (i < sql.length && /[0-9A-Za-z_.]/.test(sql[i] ?? '')) i += 1;
      } else i += 1;
    }
  }
  return first === null ? 'empty' : null;
}
