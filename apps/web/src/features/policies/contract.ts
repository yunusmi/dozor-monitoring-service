// The only file of this feature that imports @dozor/contracts (docs/handoff/web-ui-first.md). Everything else imports from here.
import { toClient } from '@dozor/contracts/common';
import { CHECK_KINDS, SEVERITIES, type Role } from '@dozor/contracts/common';
import { CreatePolicyRequest, DEFAULT_REPEAT_PAUSE_MIN, Policy as PolicyContract, SimulateResponse, type UpdatePolicyRequest } from '@dozor/contracts/policies';
import { Schedule as ScheduleContract } from '@dozor/contracts/oncall';
import { Member } from '@dozor/contracts/orgs';
import { Channel } from '@dozor/contracts/channels';

export { DEFAULT_REPEAT_PAUSE_MIN };

/** The two fields added by T-124 are read tolerantly: a policy from a server without them stays readable. */
export const CLIENT_POLICY = toClient(PolicyContract.partial({ version: true, repeat_pause_min: true }));
export const CLIENT_SCHEDULE = toClient(ScheduleContract);
export const CLIENT_MEMBER = toClient(Member);
export const CLIENT_CHANNEL = toClient(Channel);
export const CLIENT_SIMULATION = toClient(SimulateResponse);

export type CreateWire = typeof CreatePolicyRequest._zod.input;
export type UpdateWire = typeof UpdatePolicyRequest._zod.input;

/** A binding names a kind of check and a severity of the contract, or null ("any"). */
export type CheckKind = (typeof CHECK_KINDS)[number];
export type BindingSeverity = (typeof SEVERITIES)[number];
export { CHECK_KINDS, SEVERITIES };
export const isCheckKind = (x: string): x is CheckKind => (CHECK_KINDS as readonly string[]).includes(x);
export const isBindingSeverity = (x: string): x is BindingSeverity => (SEVERITIES as readonly string[]).includes(x);
/** The contract's limit of bindings per policy (`bindings: z.array(BindingInput).max(100)` of create and update). */
export const MAX_BINDINGS = 100;
/** The contract's own check of the bindings of a create (the tests hold MAX_BINDINGS against it). */
export const CREATE_BINDINGS = CreatePolicyRequest.shape.bindings;

/** Q-40: the roles that are paged when nobody is on call ("the company admins": the owner is one of them). */
export const ADMIN_ROLES: readonly Role[] = ['owner', 'admin'];

export const isAdminRole = (role: string): boolean => (ADMIN_ROLES as readonly string[]).includes(role);
