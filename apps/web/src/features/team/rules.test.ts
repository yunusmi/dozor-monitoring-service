import { API_TOKEN_SCOPES, ROLES } from '@dozor/contracts/common';
import { describe, expect, it } from 'vitest';
import { validateBundle } from '../../app/i18n/messages';
import { SAMPLE_MEMBERS, sampleInvites, sampleTokens, ME } from './fake';
import { messages } from './messages';
import { ROLE_ORDER, canManageTeam, demotionNeedsTokenCheck, emailProblem, hasMenu, inviteState, mayGrantAllEnvironments, memberVerdicts, tokensOf, type Actor } from './rules';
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

  it('gives a limited admin no right to grant every environment', () => {
    expect(mayGrantAllEnvironments(actor('admin', { unrestrictedScope: false }))).toBe(false);
    expect(mayGrantAllEnvironments(actor('admin'))).toBe(true);
    expect(mayGrantAllEnvironments(actor('viewer'))).toBe(false);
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

  it('keeps the last owner: no demotion, no removal; with two owners the other may go', () => {
    const second = { ...byId('u-anya'), role: 'owner' };
    const two = SAMPLE_MEMBERS.map((m) => (m.user_id === 'u-anya' ? second : m));
    const asSecond = actor('owner', { userId: 'u-anya' });
    expect(memberVerdicts(asSecond, byId(ME), two).remove.allowed).toBe(true);
    const lastOwnerList = SAMPLE_MEMBERS;
    // an owner looking at the only owner is themselves; a second actor of the owner role cannot exist, so test the rule by role
    const v = memberVerdicts(actor('owner', { userId: 'someone' }), byId(ME), lastOwnerList);
    expect(v.changeRole).toEqual({ allowed: false, reason: 'lastOwner' });
    expect(v.remove).toEqual({ allowed: false, reason: 'lastOwner' });
  });

  it('denies a member whose role this client does not know', () => {
    const odd = { ...byId('u-igor'), role: 'auditor' };
    expect(memberVerdicts(actor('owner', { userId: 'x' }), odd, SAMPLE_MEMBERS).remove).toEqual({ allowed: false, reason: 'unknownRole' });
  });

  it('keeps a limited admin from changing environment scope', () => {
    const v = memberVerdicts(actor('admin', { userId: 'u-anya', unrestrictedScope: false }), byId('u-igor'), SAMPLE_MEMBERS);
    expect(v.changeScope).toEqual({ allowed: false, reason: 'scope' });
    expect(v.changeRole.allowed).toBe(true);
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
    expect(p('a b@c.de')).toBe('invalid');
    expect(p(`${'x'.repeat(250)}@a.bc`)).toBe('invalid');
    expect(p('IGOR@padelapp.club')).toBe('duplicateMember');
    expect(p('dima@padelapp.club')).toBe('duplicateInvite');
    // an expired invite may be replaced by a new one
    expect(p('stas@padelapp.club')).toBeNull();
    expect(p(' new.person@example.com ')).toBeNull();
  });
});

describe('tokens of a member', () => {
  const tokens = sampleTokens(NOW);
  it('lists the active tokens the member created', () => {
    expect(tokensOf('u-anya', tokens, NOW).map((t) => t.id)).toEqual(['tok-ci', 'tok-tf']);
    expect(tokensOf('nobody', tokens, NOW)).toEqual([]);
    const expired = tokens.map((t) => ({ ...t, expires_at: '2026-01-01T00:00:00Z' }));
    expect(tokensOf('u-anya', expired, NOW)).toEqual([]);
  });
  it('asks for the check when a member leaves the administrators', () => {
    expect(demotionNeedsTokenCheck('admin', 'engineer')).toBe(true);
    expect(demotionNeedsTokenCheck('owner', 'viewer')).toBe(true);
    expect(demotionNeedsTokenCheck('admin', 'admin')).toBe(false);
    expect(demotionNeedsTokenCheck('engineer', 'viewer')).toBe(false);
  });
});
