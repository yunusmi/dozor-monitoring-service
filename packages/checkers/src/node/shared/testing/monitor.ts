// Test code only, runs inside a child process: counts outcomes and watches memory, the event loop and leftovers.
import type net from 'node:net';
import type { CheckRun } from '../result.ts';
import type { ChildReport } from './child.ts';
import { timers, watchConnects } from './server.ts';

export class Monitor {
  private readonly sockets = new Set<net.Socket>();
  private readonly outcomes: Record<string, number> = {};
  private readonly notes: string[] = [];
  private readonly startRss = process.memoryUsage.rss();
  private readonly startTimers = timers();
  private readonly ticker: NodeJS.Timeout;
  private cases = 0;
  private blocked = 0;
  private peak = this.startRss;
  private last = performance.now();

  constructor() {
    watchConnects((socket) => this.sockets.add(socket));
    this.ticker = setInterval(() => {
      const now = performance.now();
      this.blocked = Math.max(this.blocked, now - this.last);
      this.last = now;
      this.peak = Math.max(this.peak, process.memoryUsage.rss());
    }, 10);
  }

  /** Runs one case; what it leaves behind the moment it returns becomes a note. */
  async run<S>(name: string, work: () => Promise<CheckRun<S>>): Promise<CheckRun<S>> {
    const before = timers();
    const result = await work();
    this.cases += 1;
    const key = result.error === null ? result.outcome : `${result.outcome}:${result.error.code}`;
    this.outcomes[key] = (this.outcomes[key] ?? 0) + 1;
    for (const socket of this.sockets) if (!socket.destroyed) this.notes.push(`${name}: open socket`);
    this.sockets.clear();
    if (timers() > before) this.notes.push(`${name}: timer left`);
    if (result.error?.code === 'internal_error') this.notes.push(`${name}: internal error`);
    return result;
  }

  note(text: string): void {
    this.notes.push(text);
  }

  report(): void {
    clearInterval(this.ticker);
    const report: ChildReport = {
      cases: this.cases,
      outcomes: this.outcomes,
      blockedMs: Math.round(this.blocked),
      grownMiB: Math.round((this.peak - this.startRss) / 1_048_576),
      openSockets: [...this.sockets].filter((s) => !s.destroyed).length,
      timers: timers() - this.startTimers,
      notes: this.notes.slice(0, 20),
    };
    process.stdout.write(`${JSON.stringify(report)}\n`);
  }
}
