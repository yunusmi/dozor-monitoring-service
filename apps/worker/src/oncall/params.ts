// Parameters of the swap expiry sweep (T-260, former T-262). Technical values, no product question behind them: the API refuses to
// accept a request whose shift has started whatever the sweep did (core acceptSwap 'oncall.swap.expired'), so the tick only bounds how
// late the status turns expired and the person who asked is told.

/** A pending request is expired at most about this long after its shift started (plus a pass over the companies, README). */
export const SWAP_EXPIRY_TICK_MS = 30_000;
/** Companies read by one list statement of dozor_system (a page); a tick reads further pages while its time budget lasts. */
export const SWAP_EXPIRY_ORGS = 500;
/** Requests expired per statement in one company; a full page is followed by another while the budget lasts. */
export const SWAP_EXPIRY_ROWS = 100;
/**
 * Time a tick may spend on companies (the process clock): the companies after it wait for the next tick, the cursor keeps the place.
 * A pass over N companies takes about N x (one short transaction) / budget ticks, not a fixed N / batch.
 */
export const SWAP_EXPIRY_BUDGET_MS = 10_000;
