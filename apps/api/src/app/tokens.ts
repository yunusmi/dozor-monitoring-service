// Injection tokens of the foundation. emitDecoratorMetadata is off: every constructor parameter of a Nest class names its token with
// `@Inject(TOKEN)` (lint rule dozor/nest-inject).
import type { AppDatabase } from '@dozor/database/client';
import type { CoreModels } from '@dozor/database/models/core';

/**
 * The models of the API. The process defines the core and the ops area (`defineApiModels` of bootstrap.ts, T-152); the type widens to
 * `CoreModels & OpsModels` once every database a test builds defines both (test/support.ts and three integration files, outside T-152).
 */
export type ApiModels = CoreModels;
export type ApiDatabase = AppDatabase<ApiModels>;
export type Clock = () => Date;

/** `ApiDatabase`: role dozor_app; every query runs in a scope (tenant, user or lookup). */
export const DATABASE = Symbol('dozor.database');
/** `Keyring` of @dozor/crypto, from ENCRYPTION_KEY. */
export const KEYRING = Symbol('dozor.keyring');
/** `Logger` of ./logger.ts. */
export const LOGGER = Symbol('dozor.logger');
/** `Clock`. */
export const CLOCK = Symbol('dozor.clock');
/** `readonly Authenticator[]`, collected from the modules. */
export const AUTHENTICATORS = Symbol('dozor.authenticators');
/** `RequestLimiters` of ./auth.ts. */
export const LIMITERS = Symbol('dozor.limiters');
/** `InFlightLimits` of ./rate-limit.ts: the one pair of in-flight caps of this process, the same the foundation gate uses (T-281). */
export const IN_FLIGHT = Symbol('dozor.in-flight');
/** `ProbeSlots` of ./probe-steps.ts: the caps of the probes that run outside the transaction of their request (T-202). */
export const PROBE_SLOTS = Symbol('dozor.probe-slots');
