// Test code only, runs inside a child process: counts outcomes and watches memory, the event loop and leftovers. Only the
// time inside `run` counts, not the preparation of a case; a fake server of the same process does count.
import type net from 'node:net';
import type { CheckRun } from '../result.ts';
import type { ChildReport } from './child.ts';
import { timers, watchConnects } from './server.ts';

export class Monitor {
  private readonly sockets = new Set<net.Socket>();
  private readonly outcomes: Record<string, number> = {};
  private readonly notes: string[] = [];
  private readonly startTimers = timers();
  private readonly ticker: NodeJS.Timeout;
  private cases = 0;
  private name: string | null = null;
  private last = 0;
  private startRss = 0;
  private blocked = { ms: 0, by: '' };
  private grown = { bytes: 0, by: '' };
  private slowest = { ms: 0, by: '' };

  constructor() {
    watchConnects((socket) => this.sockets.add(socket));
    this.ticker = setInterval(() => this.look(), 5);
  }

  private look(): void {
    if (this.name === null) return;
    const now = performance.now();
    if (now - this.last > this.blocked.ms) this.blocked = { ms: now - this.last, by: this.name };
    this.last = now;
    const grown = process.memoryUsage.rss() - this.startRss;
    if (grown > this.grown.bytes) this.grown = { bytes: grown, by: this.name };
  }

  /** Runs one case; what it leaves behind the moment it returns becomes a note. */
  async run<S>(name: string, work: () => Promise<CheckRun<S>>): Promise<CheckRun<S>> {
    const before = timers();
    this.startRss = process.memoryUsage.rss();
    this.last = performance.now();
    this.name = name;
    const startedAt = performance.now();
    const result = await work();
    this.look();
    const ms = performance.now() - startedAt;
    if (ms > this.slowest.ms) this.slowest = { ms, by: name };
    this.name = null;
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
      blockedMs: Math.round(this.blocked.ms),
      blockedBy: this.blocked.by,
      grownMiB: Math.round(this.grown.bytes / 1_048_576),
      grownBy: this.grown.by,
      slowestMs: Math.round(this.slowest.ms),
      slowestBy: this.slowest.by,
      totalMs: Math.round(performance.now()),
      openSockets: [...this.sockets].filter((s) => !s.destroyed).length,
      timers: timers() - this.startTimers,
      notes: this.notes.slice(0, 20),
    };
    process.stdout.write(`${JSON.stringify(report)}\n`);
  }
}
