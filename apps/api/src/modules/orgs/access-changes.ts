// Live connections must learn at once that a person lost or changed their access to a company: removal, leaving, a new role or a new
// environment scope, a new member. The ws module (T-056) provides `realtime.accessChanged(hook, orgId, userId)`, which sends only after
// the COMMIT reported by `hook` (a rolled back change closes nothing); the request context is that hook (`ctx.afterCommit`).
// ACCESS_CHANGES is REALTIME when the ws module is part of the application (it is global), else NoAccessChanges: a test API of some
// modules has no live connections, and the periodic recheck of the ws module (~2.5 min) would correct a socket anyway.
import { Injectable, type Provider } from '@nestjs/common';
import type { RequestContext } from '../../app/index.ts';
import { REALTIME, type Realtime } from '../ws/module.ts';

export const ACCESS_CHANGES = Symbol('dozor.orgs.access-changes');

/** Runs callbacks after its transaction committed, drops them on rollback (CommitHook of the ws module, `ctx` of a request). */
export interface CommitHook {
  afterCommit(callback: () => void): void;
}

/** The part of the ws module's Realtime that this module uses. `userId` null: everybody of the company. */
export interface AccessChanges {
  accessChanged(hook: CommitHook, orgId: string, userId: string | null): void;
}

@Injectable()
export class NoAccessChanges implements AccessChanges {
  accessChanged(): void {
    // No live connections without the ws module.
  }
}

/** REALTIME of the ws module when the application has it, else nothing to tell. */
export const accessChangesProvider: Provider = {
  provide: ACCESS_CHANGES,
  useFactory: (realtime: Realtime | undefined): AccessChanges => realtime ?? new NoAccessChanges(),
  inject: [{ token: REALTIME, optional: true }],
};

/** Tells the live connections of `userId` in `orgId` after the COMMIT of the request. */
export function announceAccessChange(changes: AccessChanges, ctx: Pick<RequestContext, 'afterCommit'>, orgId: string, userId: string): void {
  changes.accessChanged(ctx, orgId, userId);
}
