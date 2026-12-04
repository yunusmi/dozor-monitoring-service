// The adapter of this feature to @dozor/contracts (the boundary: docs/handoff/web-ui-first.md). The model reads the contract's rules from here.
import { DEFAULT_REPEAT_PAUSE_MIN } from '@dozor/contracts/policies';
import type { Role } from '@dozor/contracts/common';

export { DEFAULT_REPEAT_PAUSE_MIN };

/** Q-40: the roles that are paged when nobody is on call ("the company admins": the owner is one of them). */
export const ADMIN_ROLES: readonly Role[] = ['owner', 'admin'];

export const isAdminRole = (role: string): boolean => (ADMIN_ROLES as readonly string[]).includes(role);
