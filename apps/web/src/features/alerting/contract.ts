// The only file of this feature that imports @dozor/contracts. Everything else imports from here.
import { CHECK_KINDS, ClockTime, IanaTimeZone, toClient } from '@dozor/contracts/common';
import { AlertRulesRequest, AlertRulesResponse, MAX_METRICS_PER_KIND } from '@dozor/contracts/alerting';
import { Channel } from '@dozor/contracts/channels';
import { Digest } from '@dozor/contracts/digest';
import { RoutesResponse } from '@dozor/contracts/routes';
import { MAX_TEMPLATE_LENGTH, Template } from '@dozor/contracts/templates';

export { MAX_TEMPLATE_LENGTH, MAX_METRICS_PER_KIND };

const CLIENT_RULES = toClient(AlertRulesResponse);
const CLIENT_CHANNEL = toClient(Channel);
const CLIENT_ROUTES = toClient(RoutesResponse);
const CLIENT_DIGEST = toClient(Digest('res'));
const CLIENT_TEMPLATE = toClient(Template);

export type RulesRecord = NonNullable<ReturnType<typeof parseRules>>;
export type ChannelRecord = NonNullable<ReturnType<typeof parseChannel>>;
export type RoutesRecord = NonNullable<ReturnType<typeof parseRoutes>>;
export type DigestRecord = NonNullable<ReturnType<typeof parseDigest>>;
export type TemplateRecord = NonNullable<ReturnType<typeof parseTemplate>>;
export type RuleSet = RulesRecord['defaults'];

export function parseRules(raw: unknown) {
  const p = CLIENT_RULES.safeParse(raw);
  return p.success ? p.data : null;
}
export function parseChannel(raw: unknown) {
  const p = CLIENT_CHANNEL.safeParse(raw);
  return p.success ? p.data : null;
}
export function parseRoutes(raw: unknown) {
  const p = CLIENT_ROUTES.safeParse(raw);
  return p.success ? p.data : null;
}
export function parseDigest(raw: unknown) {
  const p = CLIENT_DIGEST.safeParse(raw);
  return p.success ? p.data : null;
}
export function parseTemplate(raw: unknown) {
  const p = CLIENT_TEMPLATE.safeParse(raw);
  return p.success ? p.data : null;
}

/** Would the contract refuse this body? The last gate before a PUT (the screen shows its own field errors first). */
export const rulesBodyIsValid = (body: unknown): boolean => AlertRulesRequest.safeParse(body).success;

export const clockTimeIsValid = (v: string): boolean => ClockTime.safeParse(v).success;
export const timeZoneIsValid = (v: string): boolean => IanaTimeZone.safeParse(v).success;

/** Check kinds this client knows (the contract's list). A kind of a newer server is not one of them. */
export const isKnownKind = (kind: string): boolean => (CHECK_KINDS as readonly string[]).includes(kind);
