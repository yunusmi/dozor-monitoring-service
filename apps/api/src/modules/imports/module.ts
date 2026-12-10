// Imports from Grafana, Uptime Kuma, Prometheus and PagerDuty (T-084, API.md line 79, Q3). See README.md.
//
// The create handlers of the services, checks and on-call modules are made here once, with the same dependencies their modules give
// them, so that an import creates every object through exactly the rules of its module (engine.ts). The checks handler gets the
// probe tools of the cloud (it never probes on a create) and its own gate of test runs (never used by a create).
import { Module, type Type } from '@nestjs/common';
import { uuidv7 } from '@dozor/database/client';
import type { Keyring } from '@dozor/crypto/keyring';
import { type ApiModuleDefinition, KEYRING, LOGGER, type Logger, PROBE_SLOTS, type ProbeSlots } from '../../app/index.ts';
import { ChecksController } from '../checks/checks.controller.ts';
import { TestRuns } from '../checks/gate.ts';
import { cloudProbeTools, type ProbeTools } from '../checks/probe.ts';
import { COUNT_SCAN } from '../checks/unverified.ts';
import { PoliciesController } from '../oncall/policies.controller.ts';
import { SchedulesController } from '../oncall/schedules.controller.ts';
import { sqlOnCallStore } from '../oncall/store.ts';
import { ServicesController } from '../services/services.controller.ts';
import type { Creators } from './engine.ts';
import { FETCH_SCHEMES, type FetchSettings } from './fetch.ts';
import { ImportsController } from './imports.controller.ts';
import { FETCH_MAX_BYTES, FETCH_REQUEST_TIMEOUT_MS } from './limits.ts';
import { IMPORT_CREATORS, IMPORT_FETCH } from './tokens.ts';

export interface ImportsOptions {
  /** How URL imports fetch: production uses cloudProbeTools and https only. */
  readonly fetch: FetchSettings;
  /** COUNT_SCAN of the checks module (tests lower it). */
  readonly scanLimit?: number;
  /**
   * @internal Tests only (imports.integration.ts): wraps the create handlers to inject a fault in the middle of an import, a race at
   * the unique index, or to see the context a handler gets. Never set in production (`apiModule` below); `createApi` builds the
   * application without a testing module, so a Nest provider override is not available there.
   */
  readonly wrapCreators?: (creators: Creators) => Creators;
}

export function productionFetch(tools: ProbeTools = cloudProbeTools()): FetchSettings {
  return { tools, schemes: FETCH_SCHEMES, requestTimeoutMs: FETCH_REQUEST_TIMEOUT_MS, maxBytes: FETCH_MAX_BYTES };
}

export function importsModule(options: ImportsOptions): Type<unknown> {
  const scanLimit = options.scanLimit ?? COUNT_SCAN;
  @Module({
    controllers: [ImportsController],
    providers: [
      { provide: IMPORT_FETCH, useValue: options.fetch },
      {
        provide: IMPORT_CREATORS,
        inject: [KEYRING, LOGGER, PROBE_SLOTS],
        useFactory: (keyring: Keyring, logger: Logger, slots: ProbeSlots): Creators => {
          const store = sqlOnCallStore(() => uuidv7());
          const creators: Creators = {
            services: new ServicesController(scanLimit),
            checks: new ChecksController(keyring, logger, options.fetch.tools, new TestRuns(), scanLimit, slots),
            oncall: { schedules: new SchedulesController(store, logger), policies: new PoliciesController(store, logger), store },
          };
          return options.wrapCreators === undefined ? creators : options.wrapCreators(creators);
        },
      },
    ],
  })
  class ImportsModule {}
  return ImportsModule;
}

export const apiModule: ApiModuleDefinition = { name: 'imports', module: importsModule({ fetch: productionFetch() }) };
