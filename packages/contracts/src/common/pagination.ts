import { z } from 'zod';
import { list, qInt, text } from './primitives.ts';

export const MAX_CURSOR_LENGTH = 512;
export const DEFAULT_PAGE_LIMIT = 50;
export const MAX_PAGE_LIMIT = 200;

/** Keyset pagination. The cursor is opaque to clients. */
export const pageQueryShape = {
  cursor: text(MAX_CURSOR_LENGTH, 1).optional(),
  limit: qInt(1, MAX_PAGE_LIMIT).default(DEFAULT_PAGE_LIMIT),
} as const;
export const PageQuery = z.strictObject(pageQueryShape);

export function Page<T extends z.ZodType>(item: T): z.ZodObject<{ items: z.ZodArray<T>; next_cursor: z.ZodNullable<z.ZodString> }> {
  return z.object({ items: list(item, MAX_PAGE_LIMIT), next_cursor: text(MAX_CURSOR_LENGTH, 1).nullable() });
}
