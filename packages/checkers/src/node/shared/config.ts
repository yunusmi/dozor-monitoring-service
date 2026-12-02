import { CheckFailure, toFailure } from './failure.ts';

interface Issue {
  readonly path: readonly PropertyKey[];
}

/** The part of a schema of @dozor/contracts the checkers use (zod itself is not a dependency of this package). */
export interface Schema<T> {
  safeParse(value: unknown): { readonly success: true; readonly data: T } | { readonly success: false; readonly error: { readonly issues: readonly Issue[] } };
}

/** The failure `parse` ends with, null when it accepts the value. */
export function problemOf(parse: () => unknown): CheckFailure | null {
  try {
    parse();
    return null;
  } catch (error) {
    return toFailure(error);
  }
}

/**
 * The value of a secret that the config names (`{secret: name}`), as the caller resolved it: there exactly when the config
 * names one. A value without a reference is refused too: the config is what decides, never an option on its own.
 */
export function secretValue(field: string, referenced: boolean, value: unknown): string | null {
  if (!referenced) {
    if (value !== null) throw new CheckFailure('options_invalid', { field });
    return null;
  }
  if (typeof value !== 'string' || value === '') throw new CheckFailure('secret_missing', { field });
  return value;
}

/**
 * A config exactly as the contract describes the stored one (`res`): nothing is filled in, a missing key is an error.
 * The answer names the field only, never the value.
 */
export function parseConfig<T>(schema: Schema<T>, value: unknown): T {
  const parsed = schema.safeParse(value);
  if (parsed.success) return parsed.data;
  const path = parsed.error.issues[0]?.path ?? [];
  throw new CheckFailure('config_invalid', { field: path.map(String).join('.').slice(0, 100) });
}
