// Keyset pages of lists, newest first, by (at, id) at the precision of the column. Every time column is timestamptz(3) (README of
// @dozor/database, "Times"), so the cursor keeps exactly milliseconds: a finer cursor would never match, a coarser one would skip rows
// that share the instant (one transaction gives all its rows the same now()). The cursor is opaque to clients.
import { DEFAULT_PAGE_LIMIT, MAX_CURSOR_LENGTH, MAX_PAGE_LIMIT } from '@dozor/contracts/common';
import { isUuid } from '@dozor/database/client';
import { ApiError } from './errors.ts';

// The operators of Sequelize 6 are registered symbols (`Op.or` is `Symbol.for('or')`, lib/operators.js). The API has no dependency on
// sequelize of its own (only @dozor/database has), so they are named here. An integration test runs a page through a real model.
const OR = Symbol.for('or');
const AND = Symbol.for('and');
const LT = Symbol.for('lt');

/** A `where` part with Sequelize operators. */
export type WherePart = Readonly<Record<string | symbol, unknown>>;

export interface Cursor {
  readonly at: Date;
  readonly id: string;
}

const ISO_MS = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

export function encodeCursor(cursor: Cursor): string {
  if (Number.isNaN(cursor.at.getTime()) || !isUuid(cursor.id)) throw new RangeError('cursor: invalid time or id');
  return Buffer.from(`${cursor.at.toISOString()}|${cursor.id.toLowerCase()}`, 'utf8').toString('base64url');
}

const badCursor = (): ApiError => new ApiError('validation_failed', 'the cursor is not valid', { field: 'query.cursor' });

/** The cursor of a request; undefined for the first page. Anything that is not exactly what encodeCursor makes is refused. */
export function decodeCursor(text: string | undefined): Cursor | undefined {
  if (text === undefined) return undefined;
  if (text.length > MAX_CURSOR_LENGTH || !/^[A-Za-z0-9_-]+$/.test(text)) throw badCursor();
  const [at = '', id = '', ...rest] = Buffer.from(text, 'base64url').toString('utf8').split('|');
  if (rest.length > 0 || !ISO_MS.test(at) || !isUuid(id)) throw badCursor();
  const date = new Date(at);
  if (Number.isNaN(date.getTime()) || date.toISOString() !== at) throw badCursor();
  return { at: date, id: id.toLowerCase() };
}

export interface KeysetQuery {
  /**
   * The `where` of the list: the filters AND the page condition (`{[Op.and]: [filters, page]}`). Never spread the page into the
   * filters: both may use `Op.or`, and one key would silently replace the other.
   */
  where(filters?: WherePart): WherePart;
  readonly order: [string, 'DESC'][];
  /** One more than the page, to know whether there is a next one. */
  readonly limit: number;
}

/**
 * The part of a `findAll` for one page: `(at, id) < (cursor.at, cursor.id)`, ordered by `at DESC, id DESC`. `atAttribute` and
 * `idAttribute` are model attribute names.
 */
export function keysetQuery(cursor: Cursor | undefined, limit: number, atAttribute = 'at', idAttribute = 'id'): KeysetQuery {
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_PAGE_LIMIT) throw new RangeError('page limit out of range');
  const page: WherePart =
    cursor === undefined
      ? {}
      : {
          [OR]: [
            { [atAttribute]: { [LT]: cursor.at } },
            { [atAttribute]: cursor.at, [idAttribute]: { [LT]: cursor.id } },
          ],
        };
  return {
    where: (filters = {}) => ({ [AND]: [filters, page] }),
    order: [[atAttribute, 'DESC'], [idAttribute, 'DESC']],
    limit: limit + 1,
  };
}

export interface Page<T> {
  readonly items: T[];
  readonly next_cursor: string | null;
}

/** Cuts the rows of `keysetQuery` (limit + 1) into a page; `keyOf` gives (at, id) of a row. */
export function toPage<R, T>(rows: readonly R[], limit: number, keyOf: (row: R) => Cursor, map: (row: R) => T): Page<T> {
  const items = rows.slice(0, limit);
  const last = items.at(-1);
  const next = rows.length > limit && last !== undefined ? encodeCursor(keyOf(last)) : null;
  return { items: items.map(map), next_cursor: next };
}

export { DEFAULT_PAGE_LIMIT, MAX_PAGE_LIMIT };
