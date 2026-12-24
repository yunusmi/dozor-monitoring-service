// What a statement inside a scope may be. Four lines: the server accepts one statement per message (extended protocol, see lease.ts), this
// filter refuses statements that could change the transaction, the settings or the session, the context is checked again before COMMIT, and
// the session is emptied before the connection goes back to the pool (database.ts).
//
// FUNCTIONS are an allow list: a name before "(" is a keyword or one of the functions below. Everything else (advisory locks, pg_sleep,
// set_config, setseed, nextval, query_to_xml, lo_*, dblink, the administration functions of Timescale and whatever a later version of Postgres or of
// an extension adds) is refused because it is not here. NAMES of system objects (pg_*, information_schema, _timescaledb*) are refused
// everywhere: pg_stat_activity shows the statements of other companies, and no product query needs a catalog.
// The plainest generators of rows and text (generate_series, generate_subscripts, repeat, lpad, rpad, format, time_bucket_gapfill) are
// not listed. That does NOT bound the size of a result: nested replace or regexp_replace, regexp_matches with 'g', unnest of string_to_array,
// jsonb_array_elements, a recursive WITH or a join of tables can still make many rows or long text, and rows in FROM and sorts spill to
// temporary files. The only bound is the statement_timeout of the scope; a limit of temporary files belongs to the server (temp_file_limit
// of the role, T-021, it needs the superuser).
// Literals and comments are skipped by a small lexer, so a value such as 'set_config' in a search is not an obstacle.

const FUNCTIONS: ReadonlySet<string> = new Set(
  [
    // aggregates and windows
    'count sum avg min max array_agg string_agg bool_and bool_or every json_agg jsonb_agg json_object_agg jsonb_object_agg',
    'percentile_cont percentile_disc mode stddev stddev_pop stddev_samp variance corr regr_slope regr_intercept',
    'row_number rank dense_rank percent_rank cume_dist ntile lag lead first_value last_value nth_value',
    // values and conditions
    'coalesce nullif greatest least num_nonnulls num_nulls cast',
    // text
    'lower upper length char_length octet_length substr substring left right position strpos split_part btrim ltrim rtrim trim replace',
    'translate concat concat_ws initcap reverse starts_with ascii chr md5 normalize overlay regexp_replace regexp_match',
    'regexp_matches regexp_like regexp_count regexp_split_to_array string_to_array array_to_string to_char to_number encode decode sha256 quote_literal',
    // numbers
    'abs ceil ceiling floor round trunc mod power sqrt exp ln log sign width_bucket',
    // time (no pg_sleep)
    'now statement_timestamp transaction_timestamp clock_timestamp date_trunc date_part date_bin extract age to_timestamp make_interval make_date',
    'make_timestamptz justify_hours justify_days isfinite timezone time_bucket first last histogram',
    // arrays and sets
    'array_length array_position array_positions array_remove array_append array_prepend array_cat array_replace cardinality unnest',
    'array_lower array_upper array_ndims',
    // json
    'to_json to_jsonb row_to_json json_build_object jsonb_build_object json_build_array jsonb_build_array jsonb_set jsonb_set_lax jsonb_insert',
    'jsonb_strip_nulls jsonb_typeof json_typeof jsonb_array_length json_array_length jsonb_array_elements jsonb_array_elements_text json_array_elements',
    'json_array_elements_text jsonb_each jsonb_each_text jsonb_object_keys jsonb_extract_path jsonb_extract_path_text jsonb_to_record jsonb_to_recordset',
    'jsonb_populate_record jsonb_populate_recordset jsonb_path_query jsonb_path_query_array jsonb_path_query_first jsonb_path_exists jsonb_path_match',
    'jsonb_pretty jsonb_object',
    // ids, addresses, ranges, bytes
    'gen_random_uuid host text inet family masklen tstzrange lower_inc upper_inc isempty range_merge get_byte',
    // type names that take a length
    'numeric decimal varchar char character timestamptz timestamp time interval bit',
    // the aggregates of dozor_stats (T-197, 0004-25): STABLE, executable by dozor_operator only; any other role is refused by the database
    'stats_totals stats_companies stats_check_load stats_deliveries stats_outbox stats_health stats_signup_signals',
  ].flatMap((line) => line.split(' ')),
);
/** Words of the grammar that may stand before an opening parenthesis. The only functions of these names are the harmless like and right. */
const KEYWORDS: ReadonlySet<string> = new Set(
  (
    'all and any array as between by case conflict cube cross current distinct else end except exists fetch filter following for from full group ' +
    'grouping having ilike in inner intersect into is isnull join lateral like limit materialized matched nothing natural not notnull nulls of offset on ' +
    'only or order outer over partition preceding recursive returning right rollup row rows select set sets similar some symmetric then to unbounded ' +
    'union update using values varying when where window with within without'
  ).split(' '),
);
const FIRST_WORDS: ReadonlySet<string> = new Set(['select', 'insert', 'update', 'delete', 'with', 'values', 'merge']);
const FORBIDDEN_PREFIXES = ['pg_', 'information_schema', '_timescaledb', 'timescaledb_', 'lo_', 'dblink'];
/** Second line, also without a parenthesis: names that must not even be mentioned. */
const FORBIDDEN_NAMES: ReadonlySet<string> = new Set(['set_config', 'query_to_xml', 'ts_stat', 'ts_rewrite']);
/** Exactly what Sequelize writes for a nested transaction. The settings are made before any savepoint, so a rollback keeps them. */
const SAVEPOINT = /^(?:SAVEPOINT|ROLLBACK TO SAVEPOINT) "[0-9a-f-]{36}-sp-\d{1,9}";?$/;
/** How Sequelize writes a Buffer. Not followed by another literal, which would continue this one. */
const HEX_BYTES = /^E'\\\\x[0-9a-f]*'(?!\s*')/;

export type StatementProblem = 'empty' | 'statement' | 'name' | 'function' | 'several' | 'escape' | 'unterminated';

const isLetter = (c: string): boolean => /[A-Za-z_]/.test(c) || c.charCodeAt(0) > 127;
const isWord = (c: string): boolean => isLetter(c) || /[0-9$]/.test(c);

/** pg_catalog is allowed only as the qualifier of a name, which is checked by itself. */
function forbiddenName(name: string, qualifies: boolean): boolean {
  if (name === 'pg_catalog') return !qualifies;
  return FORBIDDEN_NAMES.has(name) || FORBIDDEN_PREFIXES.some((prefix) => name.startsWith(prefix));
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

/** The last significant token: a word, a quoted name, or another character. */
interface Token {
  readonly kind: 'word' | 'quoted' | 'other';
  readonly text: string;
}
const NONE: Token = { kind: 'other', text: '' };

/** Null: the statement may run. Everything the lexer does not understand is refused. */
export function statementProblem(sql: string): StatementProblem | null {
  if (SAVEPOINT.test(sql)) return null;
  let first: string | null = null;
  let ended = false;
  let last: Token = NONE;
  /** The path after INTO, `INSERT INTO "public"."t" (columns)`: the only name before "(" that is not called. */
  let intoPath = false;
  let i = 0;
  const step = (token: Token): void => {
    if (token.kind === 'other') intoPath = intoPath && token.text === '.';
    // Two names without a dot between them: the path is over.
    else if (last.kind !== 'other') intoPath = last.kind === 'word' && last.text === 'into';
    last = token;
  };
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
      step({ kind: 'other', text: "'" });
    } else if (c === '"') {
      const end = quotedEnd(sql, i + 1, '"');
      if (end === -1) return 'unterminated';
      const text = sql.slice(i + 1, end - 1);
      if (forbiddenName(text.toLowerCase(), /^\s*\./.test(sql.slice(end, end + 64)))) return 'name';
      step({ kind: 'quoted', text });
      i = end;
    } else if (c === '$' && /^[$](?:[A-Za-z_][A-Za-z0-9_]*)?[$]/.test(sql.slice(i, i + 128))) {
      const tag = /^\$[^$]*\$/.exec(sql.slice(i, i + 128))?.[0] ?? '$$';
      const end = sql.indexOf(tag, i + tag.length);
      if (end === -1) return 'unterminated';
      i = end + tag.length;
      step({ kind: 'other', text: '$' });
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
        step({ kind: 'other', text: "'" });
        continue;
      }
      if (forbiddenName(word, /^\s*\./.test(sql.slice(end, end + 64)))) return 'name';
      if (first === null) {
        if (!FIRST_WORDS.has(word)) return 'statement';
        first = word;
      }
      step({ kind: 'word', text: word });
      i = end;
    } else {
      // A first token that is not a word: only an opening parenthesis of `(SELECT ...)`.
      if (first === null && c !== '(') return 'statement';
      if (c === '(' && last.kind !== 'other' && !intoPath) {
        const known = last.kind === 'word' && KEYWORDS.has(last.text);
        if (!known && !FUNCTIONS.has(last.text)) return 'function';
      }
      if (/[0-9]/.test(c)) {
        while (i < sql.length && /[0-9A-Za-z_.]/.test(sql[i] ?? '')) i += 1;
      } else i += 1;
      step({ kind: 'other', text: c });
    }
  }
  return first === null ? 'empty' : null;
}
