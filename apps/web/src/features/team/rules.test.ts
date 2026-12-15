import { API_TOKEN_SCOPES, ROLES } from '@dozor/contracts/common';
import { describe, expect, it } from 'vitest';
import { validateBundle } from '../../app/i18n/messages';
import { SAMPLE_MEMBERS, sampleInvites, sampleTokens, ME } from './fake';
import { messages } from './messages';
import { MAX_TEAMS, ROLE_ORDER, TEAM_MAX, canManageTeam, emailProblem, hasMenu, inviteState, memberVerdicts, parseTeams, recordOf, sameScope, teamsProblem, tokensAffected, type Actor } from './rules';
import { API_TOKEN_SCOPES as UI_SCOPES } from './source';

const NOW = Date.parse('2026-12-03T10:00:00Z');
const actor = (role: string, over: Partial<Actor> = {}): Actor => ({ userId: ME, role, unrestrictedScope: true, ...over });
const byId = (id: string) => {
  const m = SAMPLE_MEMBERS.find((x) => x.user_id === id);
  if (m === undefined) throw new Error(id);
  return m;
};

describe('the lists follow the contract', () => {
  it('has the roles and the token scopes of packages/contracts', () => {
    expect([...ROLE_ORDER].sort()).toEqual([...ROLES].sort());
    expect([...UI_SCOPES]).toEqual([...API_TOKEN_SCOPES]);
  });
  it('has valid messages in both languages', () => {
    expect(validateBundle(messages)).toEqual([]);
  });
});

describe('who may manage the team (BUSINESS_LOGIC 1, deny by default)', () => {
  it.each([['owner', true], ['admin', true], ['engineer', false], ['viewer', false], ['superuser', false], ['', false]])('%s -> %s', (role, ok) => {
    expect(canManageTeam(actor(role))).toBe(ok);
  });

  it('gives a limited admin nothing: members, roles and tokens are company-level (Q-39 item 11)', () => {
    const limited = actor('admin', { userId: 'u-anya', unrestrictedScope: false });
    expect(canManageTeam(limited)).toBe(false);
    expect(canManageTeam(actor('owner', { unrestrictedScope: false }))).toBe(false);
    const v = memberVerdicts(limited, byId('u-igor'), SAMPLE_MEMBERS);
    expect(v.changeRole.allowed || v.changeScope.allowed || v.remove.allowed).toBe(false);
    expect(hasMenu(v)).toBe(false);
  });

  it('offers a viewer, an engineer and an unknown role nothing', () => {
    for (const role of ['viewer', 'engineer', 'martian']) {
      const v = memberVerdicts(actor(role), byId('u-igor'), SAMPLE_MEMBERS);
      expect(v.changeRole).toEqual({ allowed: false, reason: 'role' });
      expect(v.remove.allowed).toBe(false);
      expect(hasMenu(v)).toBe(false);
    }
  });

  it('lets an admin manage engineers but not the owner', () => {
    const admin = actor('admin', { userId: 'u-anya' });
    expect(memberVerdicts(admin, byId('u-igor'), SAMPLE_MEMBERS).remove.allowed).toBe(true);
    const onOwner = memberVerdicts(admin, byId(ME), SAMPLE_MEMBERS);
    expect(onOwner.changeRole).toEqual({ allowed: false, reason: 'ownerOnly' });
    expect(onOwner.remove).toEqual({ allowed: false, reason: 'ownerOnly' });
    expect(hasMenu(onOwner)).toBe(true);
  });

  it('never offers a member their own row', () => {
    const v = memberVerdicts(actor('owner'), byId(ME), SAMPLE_MEMBERS);
    expect(v.changeRole).toEqual({ allowed: false, reason: 'self' });
    expect(hasMenu(v)).toBe(false);
  });

  it('never offers a role change or a limited scope on an owner (ownership is a transfer)', () => {
    const second = { ...byId('u-anya'), role: 'owner' };
    const two = SAMPLE_MEMBERS.map((m) => (m.user_id === 'u-anya' ? second : m));
    const v = memberVerdicts(actor('owner'), second, two);
    expect(v.changeRole).toEqual({ allowed: false, reason: 'ownerRole' });
    expect(v.changeScope).toEqual({ allowed: false, reason: 'ownerScope' });
    // with two owners the other may still be removed
    expect(v.remove.allowed).toBe(true);
    expect(hasMenu(v)).toBe(true);
  });

  it('keeps the last owner from removal', () => {
    const v = memberVerdicts(actor('owner', { userId: 'someone' }), byId(ME), SAMPLE_MEMBERS);
    expect(v.remove).toEqual({ allowed: false, reason: 'lastOwner' });
  });

  it('denies a member whose role this client does not know', () => {
    const odd = { ...byId('u-igor'), role: 'auditor' };
    expect(memberVerdicts(actor('owner', { userId: 'x' }), odd, SAMPLE_MEMBERS).remove).toEqual({ allowed: false, reason: 'unknownRole' });
  });

});

describe('invites', () => {
  const invites = sampleInvites(NOW);
  it('tells pending, expired and accepted apart', () => {
    expect(inviteState(invites[0]!, NOW)).toBe('pending');
    expect(inviteState(invites[1]!, NOW)).toBe('expired');
    expect(inviteState({ ...invites[0]!, accepted_at: '2026-12-01T00:00:00Z' }, NOW)).toBe('accepted');
  });
  it('validates the address', () => {
    const p = (s: string) => emailProblem(s, SAMPLE_MEMBERS, invites, NOW);
    expect(p('')).toBe('empty');
    expect(p('   ')).toBe('empty');
    expect(p('nobody')).toBe('invalid');
    expect(p('a@b')).toBe('invalid');
    expect(p('a..b@c.de')).toBe('invalid');
    expect(p('a b@c.de')).toBe('invalid');
    expect(p(`${'x'.repeat(250)}@a.bc`)).toBe('invalid');
    expect(p('IGOR@padelapp.club')).toBe('duplicateMember');
    expect(p('dima@padelapp.club')).toBe('duplicateInvite');
    // an expired invite may be replaced by a new one
    expect(p('stas@padelapp.club')).toBeNull();
    expect(p(' new.person@example.com ')).toBeNull();
  });
});

describe('tokens of a member (tokenRights of @dozor/core)', () => {
  const tokens = sampleTokens(NOW);
  const ids = (list: { id: string }[]) => list.map((t) => t.id);
  const anya = byId('u-anya');

  it('warns when a removal leaves tokens with no creator and so no rights', () => {
    expect(ids(tokensAffected('u-anya', tokens, recordOf(anya), null, NOW))).toEqual(['tok-ci', 'tok-tf']);
    expect(tokensAffected('nobody', tokens, recordOf(anya), null, NOW)).toEqual([]);
    const expired = tokens.map((t) => ({ ...t, expires_at: '2026-01-01T00:00:00Z' }));
    expect(tokensAffected('u-anya', expired, recordOf(anya), null, NOW)).toEqual([]);
  });

  it('warns when a role drop loses scopes, not when it loses none', () => {
    // an admin to an engineer keeps deploys/services/checks writes: nothing lost
    expect(tokensAffected('u-anya', tokens, recordOf(anya), { role: 'engineer', envScope: null }, NOW)).toEqual([]);
    // to a viewer every write scope goes
    expect(ids(tokensAffected('u-anya', tokens, recordOf(anya), { role: 'viewer', envScope: null }, NOW))).toEqual(['tok-ci', 'tok-tf']);
  });

  it('warns when narrowing the environments cuts into a token', () => {
    const before = { role: 'admin', envScope: null };
    // tok-tf has no scope of its own: it follows the creator, so narrowing cuts it; tok-ci is limited to prod+staging
    expect(ids(tokensAffected('u-anya', tokens, before, { role: 'admin', envScope: ['00000000-0000-4000-8000-0000000000b1'] }, NOW))).toEqual(['tok-ci', 'tok-tf']);
    expect(tokensAffected('u-anya', tokens, before, { role: 'admin', envScope: ['00000000-0000-4000-8000-0000000000b1', '00000000-0000-4000-8000-0000000000b2'] }, NOW).map((t) => t.id)).toEqual(['tok-tf']);
    // widening loses nothing
    expect(tokensAffected('u-anya', tokens, { role: 'admin', envScope: ['00000000-0000-4000-8000-0000000000b1'] }, before, NOW)).toEqual([]);
  });

  it('ignores a token that already has no rights', () => {
    const dead = tokens.map((t) => ({ ...t, scopes: [] }));
    expect(tokensAffected('u-anya', dead, recordOf(anya), null, NOW)).toEqual([]);
  });
});

describe('sameScope', () => {
  it('compares environments as sets: order and duplicates are not a change', () => {
    expect(sameScope(['a', 'b'], ['b', 'a'])).toBe(true);
    expect(sameScope(['a', 'b', 'b'], ['b', 'a'])).toBe(true);
    expect(sameScope(null, null)).toBe(true);
  });
  it('a different set, or all environments versus a list, is a change', () => {
    expect(sameScope(['a'], ['a', 'b'])).toBe(false);
    expect(sameScope(['a', 'a'], ['a', 'b'])).toBe(false);
    expect(sameScope(null, ['a'])).toBe(false);
    expect(sameScope(['a'], null)).toBe(false);
    expect(sameScope([], null)).toBe(false);
  });
});

describe('teams of an invite (T-249)', () => {
  it('reads comma-separated labels: trimmed, empty ones dropped, repeats collapsed with the first kept, letters as typed', () => {
    expect(parseTeams('')).toEqual([]);
    expect(parseTeams(' , ,, ')).toEqual([]);
    expect(parseTeams(' Backend ,Platform,, Backend,backend ')).toEqual(['Backend', 'Platform', 'backend']);
    expect(parseTeams('Поддержка')).toEqual(['Поддержка']);
  });
  it('has the bounds of the contract: 20 labels of 80 characters at most', () => {
    expect(MAX_TEAMS).toBe(20);
    expect(TEAM_MAX).toBe(80);
  });
  it('exactly at the bounds is fine, one over is refused', () => {
    const twenty = Array.from({ length: MAX_TEAMS }, (_, i) => `t${i}`);
    expect(teamsProblem([])).toBeNull();
    expect(teamsProblem(twenty)).toBeNull();
    expect(teamsProblem([...twenty, 'one more'])).toBe('tooMany');
    expect(teamsProblem(['к'.repeat(TEAM_MAX)])).toBeNull();
    expect(teamsProblem(['к'.repeat(TEAM_MAX + 1)])).toBe('tooLong');
    // what the contract refuses beyond the bounds, the form refuses too
    expect(teamsProblem(['a\u0000b'])).toBe('invalid');
  });
  it('the longest list is fine, and one more label of it is refused as too many, not cut', () => {
    const labels = Array.from({ length: MAX_TEAMS + 1 }, (_, i) => `${i}`.padEnd(TEAM_MAX, 'x'));
    expect(teamsProblem(parseTeams(labels.slice(0, MAX_TEAMS).join(', ')))).toBeNull();
    const pasted = parseTeams(labels.join(', '));
    expect(pasted).toEqual(labels);
    expect(teamsProblem(pasted)).toBe('tooMany');
  });
});
