// The surface of the foundation for modules: `import { Route, Ctx, ... } from '../../app/index.ts'`. See README.md here.
export { checkAuthRoles, checkMember, enforceFieldRoles, isObjectScoped, roleOfAction, tokenViewScope, viewScope, type MemberRights } from './access.ts';
export { auditSnapshot, buildDiff, type AuditEntry, type AuditRecorder } from './audit.ts';
export { readCookie, type AuthRequest, type Authenticator, type Principal, type RequestLimiters } from './auth.ts';
export { Ctx, OperatorCtx, Reply, type Member, type OperatorContext, type RequestContext } from './context.ts';
// The operator (T-198): handlers of the operator API, and the server command of modules/admin/cli (the registry; it opens the operator
// database itself, no route can).
export { assertOperatorActive, credentialDigest, findOperatorByDigest, type OperatorApiDatabase, type OperatorApiScope, type OperatorPrincipal } from './operator.ts';
export { type OperatorAuditEntry, OperatorAuditRecorder } from './operator-audit.ts';
export { operatorDatabaseOptions } from './config.ts';
export { ApiError, FoundationError, mapError, type MappedError } from './errors.ts';
export { sendError } from './error-filter.ts';
export { type Logger } from './logger.ts';
export { findMemberByEmail } from './members.ts';
export { type ApiModuleDefinition } from './modules.ts';
export { decodeCursor, encodeCursor, keysetQuery, toPage, type Cursor, type KeysetQuery, type Page, type WherePart } from './pagination.ts';
export { ORG_HEADER } from './pipeline.ts';
export { type PublicScopes } from './public-scopes.ts';
export { addressKey, anonymousInFlightKey, type InFlightLimiter, type InFlightLimits, type RateLimiter } from './rate-limit.ts';
export { Route, type RouteOptions } from './route.ts';
export { callerOf } from './pipeline.ts';
export { detached, type Detached, type DetachedSpec, type ProbeCaps, type ProbeEnd, type ProbeSlots, type SettleStep } from './probe-steps.ts';
export { AMQP_URL, type ApiDatabase, type ApiModels, AUTHENTICATORS, CLOCK, type Clock, DATABASE, IN_FLIGHT, KEYRING, LIMITERS, LOGGER, PROBE_SLOTS } from './tokens.ts';
