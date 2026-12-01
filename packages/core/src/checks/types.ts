export type ParamValue = string | number | boolean | null;
export type Params = Readonly<Record<string, ParamValue>>;

// A user-facing message: an i18n key with parameters.
export interface Issue {
  readonly key: string;
  readonly params: Params;
}

export type Validation = { readonly ok: true } | { readonly ok: false; readonly issues: readonly Issue[] };

export function validationOf(issues: readonly Issue[]): Validation {
  return issues.length === 0 ? { ok: true } : { ok: false, issues };
}
