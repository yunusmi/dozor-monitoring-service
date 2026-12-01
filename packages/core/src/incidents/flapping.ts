export type RunOutcome = "ok" | "fail" | "no_data";

// Q-04 is open: "N of the last M" (lastM) or "N failures in a row" (consecutive). The caller must choose.
export type FlapWindow = "lastM" | "consecutive";

export interface FlapParams {
  readonly n: number;
  readonly m: number;
  readonly window: FlapWindow;
}

export type FlapResult =
  | { readonly status: "tripped"; readonly failures: number; readonly considered: number }
  | { readonly status: "not_tripped"; readonly failures: number; readonly considered: number }
  | { readonly status: "invalid_params" };

// `outcomes` is one outcome per check round (see quorum.ts evaluateRound), ordered oldest -> newest.
// no_data is dropped first: it is neither a failure nor a success, and it does not occupy a place in the window.
export function evaluateFlapping(outcomes: readonly RunOutcome[], params: FlapParams): FlapResult {
  const { n, m, window } = params;
  if (!Number.isInteger(n) || !Number.isInteger(m) || n < 1 || m < n || (window !== "lastM" && window !== "consecutive")) {
    return { status: "invalid_params" };
  }
  const real = outcomes.filter((o) => o !== "no_data");
  const recent = window === "lastM" ? real.slice(-m) : real.slice(-n);
  const failures = recent.filter((o) => o === "fail").length;
  const tripped = window === "lastM" ? failures >= n : recent.length === n && failures === n;
  return { status: tripped ? "tripped" : "not_tripped", failures, considered: recent.length };
}
