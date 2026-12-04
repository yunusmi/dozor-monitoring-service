// The only file of this feature that imports @dozor/contracts (docs/handoff/web-ui-first.md). Everything else imports from here.
import { toClient } from '@dozor/contracts/common';
import type { Role } from '@dozor/contracts/common';
import { DEFAULT_REPEAT_PAUSE_MIN, Policy as PolicyContract, SimulateResponse, type CreatePolicyRequest, type UpdatePolicyRequest } from '@dozor/contracts/policies';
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

/** Q-40: the roles that are paged when nobody is on call ("the company admins": the owner is one of them). */
export const ADMIN_ROLES: readonly Role[] = ['owner', 'admin'];

export const isAdminRole = (role: string): boolean => (ADMIN_ROLES as readonly string[]).includes(role);
