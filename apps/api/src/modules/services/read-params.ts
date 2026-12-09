// INTERIM parameters of the read models of the service screens (T-342: S3/K6 history, A1 overview), one place to change. Each one
// answers a product question that is still open; the value is what the screens show until the owner decides.

export interface DayParams {
  /**
   * Q-33 open ("from which share of failures is a day down, not degraded"): a day whose share of good results is below this (units
   * of 0.001 %, core `classify`) is `down`, a day with any failure above it `degraded`. Interim 95 %, the major-outage line of the
   * public status page (Q-108 interim).
   */
  readonly downBelowMilli: number;
}

/** Days are UTC days, as `uptime_daily` buckets them; the time zone of the company or the person is not applied yet. */
export const DAY_PARAMS: DayParams = Object.freeze({ downBelowMilli: 95_000 });
