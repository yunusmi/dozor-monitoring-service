// Live connections must learn at once that a person lost or changed their access to a company: removal, leaving, a new role or a new
// environment scope. The ws module (T-056) provides `realtime.accessChanged(hook, orgId, userId)`, which sends only after the COMMIT
// reported by `hook` (a rolled back change closes nothing). This file is the small optional seam for it:
//   - ACCESS_CHANGES is NoAccessChanges by default (nothing to tell: the ws module is not there);
//   - with the ws module, module.ts provides `{ provide: ACCESS_CHANGES, useExisting: REALTIME }` (Realtime has this method);
//   - the hook is the request context once the foundation gives it `afterCommit` (T-056 README, "Foundation" 2). Until then there is
//     no hook to wait for, so nothing is announced and an open socket is corrected by the periodic recheck of the ws module (~2.5 min).
import { Injectable } from '@nestjs/common';
import type { RequestContext } from '../../app/index.ts';

export const ACCESS_CHANGES = Symbol('dozor.orgs.access-changes');

/** Runs callbacks after its transaction committed, drops them on rollback (CommitHook of the ws module). */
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

/** The commit hook of the request, or null while the foundation has none. */
export function commitHookOf(ctx: RequestContext): CommitHook | null {
  const afterCommit: unknown = Reflect.get(ctx, 'afterCommit');
  if (typeof afterCommit !== 'function') return null;
  return { afterCommit: (callback) => void Reflect.apply(afterCommit, ctx, [callback]) };
}

/** Tells the live connections of `userId` in `orgId` after the COMMIT of the request; nothing without a commit hook. */
export function announceAccessChange(changes: AccessChanges, ctx: RequestContext, orgId: string, userId: string): void {
  const hook = commitHookOf(ctx);
  if (hook !== null) changes.accessChanged(hook, orgId, userId);
}
