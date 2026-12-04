// Checks of services (T-166): CRUD, POST /checks/test (SSRF-safe, probe.ts; bounded per process, gate.ts), SSL checks per https host,
// secret references, the checks that run nowhere (Q-62). See README.md.
import { Module, type Type } from '@nestjs/common';
import type { ApiModuleDefinition } from '../../app/index.ts';
import { ChecksController, NotRunningController } from './checks.controller.ts';
import { TEST_RUNS, TestRuns } from './gate.ts';
import { COUNT_SCAN, COUNT_SCAN_LIMIT } from './unverified.ts';
import { cloudProbeTools, PROBE_TOOLS, type ProbeTools } from './probe.ts';

/**
 * The module with the network of its test runs; tests pass fakes (a DNS that answers what they want, a dialer that records) and may
 * pass the gate of test runs to hold a slot themselves. Without one, each module gets its own gate.
 */
export function checksModule(tools: ProbeTools, runs?: TestRuns, scanLimit: number = COUNT_SCAN): Type<unknown> {
  // NotRunningController first: `/checks/not-running` must be routed before `/checks/{id}`.
  @Module({
    controllers: [NotRunningController, ChecksController],
    providers: [{ provide: PROBE_TOOLS, useValue: tools }, { provide: COUNT_SCAN_LIMIT, useValue: scanLimit }, runs === undefined ? { provide: TEST_RUNS, useFactory: () => new TestRuns() } : { provide: TEST_RUNS, useValue: runs }],
  })
  class ChecksModule {}
  return ChecksModule;
}

export const apiModule: ApiModuleDefinition = { name: 'checks', module: checksModule(cloudProbeTools()) };
