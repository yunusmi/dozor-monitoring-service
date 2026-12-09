// INTERIM parameters of GET /overview (A1, T-342), one place to change. Each one answers something the handoff leaves open; the day
// classification is shared with the history of a service (services/read-params.ts).

export interface OverviewParams {
  /** A1 "MTTA 1 мин 40 с" names no period: the mean over the incidents that started in this many last days. */
  readonly mttaDays: number;
  /** Q-37 open: whether incidents raised during planned works count in MTTA. Interim: no, as they page nobody. */
  readonly mttaCountsMaintenance: boolean;
  /** A1 "SSL истекает … в ближайшие 14 дней": a certificate whose days left (as of now) are at most this many, or that has expired. */
  readonly sslExpiringDays: number;
  /** How old the last certificate result may be to count; raw results are kept 30 days. */
  readonly sslResultMaxAgeDays: number;
  /**
   * A1 "SLO 99,9%" under the uptime names one target while a company may have many SLOs. Interim: the strictest target of the SLOs
   * that name a service shown.
   */
  readonly sloTarget: 'strictest';
  /** Q-57 open (who may see agents): a member limited to some environments gets the ids of the agents, not their names. */
  readonly agentNamesForLimited: boolean;
}

export const OVERVIEW_PARAMS: OverviewParams = Object.freeze({
  mttaDays: 30,
  mttaCountsMaintenance: false,
  sslExpiringDays: 14,
  sslResultMaxAgeDays: 30,
  sloTarget: 'strictest',
  agentNamesForLimited: false,
});
