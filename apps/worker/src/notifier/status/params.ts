// Numbers and open choices of the status page mail (T-271) in one place. The 24 h lead is the spec (BUSINESS_LOGIC 7, "плановые работы
// рассылаются за 24 ч"); everything else is either a bound of this process or an INTERIM reading named here, see README.md.

const HOUR_MS = 3_600_000;

export interface StatusMailParams {
  /** BUSINESS_LOGIC 7: a maintenance window is mailed this long before it starts (or at once when it is planned later than that). */
  readonly maintenanceLeadMs: number;
  /**
   * INTERIM (open, not in the spec): who hears of an update whose incident touches no component of the page (no incident, no root
   * service, or a service the page does not show). `whole_page`: every subscriber of the page; `nobody`: only subscribers of the whole
   * page (an empty choice of components).
   */
  readonly untouchedUpdate: 'whole_page' | 'nobody';
}

export const STATUS_MAIL_PARAMS: StatusMailParams = Object.freeze({
  maintenanceLeadMs: 24 * HOUR_MS,
  untouchedUpdate: 'whole_page',
});

/** Maintenance sweep: one pass every tick over at most SWEEP_ORGS companies (the next pass goes on after the last one). */
export const SWEEP_TICK_MS = 10_000;
export const SWEEP_ORGS = 100;
/** Windows of one company announced in one pass (the rest in the next pass of that company). */
export const SWEEP_WINDOWS = 50;
