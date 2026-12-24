// Injection tokens of the foundation. emitDecoratorMetadata is off: every constructor parameter of a Nest class names its token with
// `@Inject(TOKEN)` (lint rule dozor/nest-inject).
import type { AppDatabase } from '@dozor/database/client';
import type { CoreModels } from '@dozor/database/models/core';
import type { OpsModels } from '@dozor/database/models/ops';

/** The models of the API: the core and the ops area (T-023), defined together by `defineApiModels` of bootstrap.ts (T-152). */
export type ApiModels = CoreModels & OpsModels;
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
/**
 * `string | null`: the broker URL, AMQP_URL as config.ts checked it (T-173); null: no broker, one API process. Modules take it from here,
 * never from the environment. It may carry a password: never logged.
 */
export const AMQP_URL = Symbol('dozor.amqp-url');
/**
 * `OperatorApiDatabase | null` (operator.ts): role dozor_operator of DATABASE_OPERATOR_URL (T-198), for the operator routes only; null when
 * the server has none (the operator routes answer `unavailable`). The foundation uses it; no module of a company may inject it.
 */
export const OPERATOR_DATABASE = Symbol('dozor.operator-database');
