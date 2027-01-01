/**
 * The moment the sample data describes: the fakes of the features are written around it (the mockups of the handoff, 3 December 2026,
 * 12:00 UTC): incidents an hour old, a certificate that expires in 9 days, a maintenance window tonight, an invite that is still valid.
 */
export const DEMO_ANCHOR_MS = Date.parse('2026-12-03T12:00:00.000Z');

/**
 * The demo clock (demo only: the public demo and `vite --mode demo`). Every visit starts at DEMO_ANCHOR_MS and time then runs normally,
 * so all screens agree with each other and the demo never ages: without it a fixed certificate date would expire and the open
 * incident would grow weeks old. Only the current time moves (`Date.now()`, `new Date()`); a date built from a value is untouched.
 * Returns the function that puts the real clock back (tests).
 */
export function installDemoClock(anchorMs: number = DEMO_ANCHOR_MS, target: { Date: DateConstructor } = globalThis): () => void {
  const RealDate = target.Date;
  const offset = RealDate.now() - anchorMs;
  const now = (): number => RealDate.now() - offset;
  class DemoDate extends RealDate {
    constructor(...args: ConstructorParameters<DateConstructor> | []) {
      if (args.length === 0) super(now());
      else super(...args);
    }

    static override now(): number {
      return now();
    }
  }
  target.Date = DemoDate as DateConstructor;
  return () => { target.Date = RealDate; };
}
