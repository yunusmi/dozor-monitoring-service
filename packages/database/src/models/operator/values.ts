// Closed lists of the operator area (T-197). An integration test compares them with the catalog, a unit test with the API.

/** The flags of a suspicious sign-up (BUSINESS_LOGIC 12): SIGNUP_FLAGS of apps/api/src/modules/admin/abuse.ts. */
export const SIGNUP_FLAGS = ['many_companies_same_address', 'check_burst', 'port_scan', 'signals_invalid'] as const;
export type SignupFlag = (typeof SIGNUP_FLAGS)[number];

/** Which column takes its values from which list: `table.column`. */
export const COLUMN_VALUES: Readonly<Record<string, readonly string[]>> = {
  'abuse_flags.flag': SIGNUP_FLAGS,
};

/** NOT NULL columns the database fills (`now()`): no default in the model. */
export const FILLED_BY_DATABASE: readonly string[] = ['created_at', 'at'];
