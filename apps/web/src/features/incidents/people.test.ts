import { describe, expect, it } from 'vitest';
import type { MemberRecord } from './contract';
import { ACTOR, FORMER, MEMBER, sampleMembers } from './fake';
import { indexMembers, NAME_MAX, personOf } from './people';

const index = indexMembers(sampleMembers());
const member = (user_id: string, email: string, name: string | null): MemberRecord => ({ user_id, email, name, role: 'engineer', env_scope: null, teams: [] });

describe('personOf', () => {
  it('the signed-in member is "me", in any case, even while the list loads', () => {
    expect(personOf(ACTOR, ACTOR, index)).toEqual({ kind: 'me' });
    expect(personOf(ACTOR.toUpperCase(), ACTOR, index)).toEqual({ kind: 'me' });
    expect(personOf(ACTOR, ACTOR.toUpperCase(), null)).toEqual({ kind: 'me' });
  });
  it('a member of the list by name, the id in any case', () => {
    expect(personOf(MEMBER.igor, ACTOR, index)).toEqual({ kind: 'named', name: 'Игорь Савин' });
    // an id with letters (the sample uuid() has digits only, where case changes nothing): stored upper, asked lower, and back
    const hex = 'abcdef00-aaaa-4bbb-8ccc-dddddddddddd';
    expect(personOf(hex, ACTOR, indexMembers([member(hex.toUpperCase(), 'i@acme.test', 'Игорь')]))).toEqual({ kind: 'named', name: 'Игорь' });
    expect(personOf(hex.toUpperCase(), ACTOR, indexMembers([member(hex, 'i@acme.test', 'Игорь')]))).toEqual({ kind: 'named', name: 'Игорь' });
  });
  it('a member with no name (or only blanks and invisible characters) by e-mail', () => {
    expect(personOf(MEMBER.oleg, ACTOR, index)).toEqual({ kind: 'named', name: 'oleg@acme.test' });
    const blank = indexMembers([member(MEMBER.oleg, 'oleg@acme.test', ` ​ `)]);
    expect(personOf(MEMBER.oleg, ACTOR, blank)).toEqual({ kind: 'named', name: 'oleg@acme.test' });
  });
  it('an id the loaded list does not hold is a former member', () => {
    expect(personOf(FORMER, ACTOR, index)).toEqual({ kind: 'former' });
    expect(personOf(FORMER, ACTOR, indexMembers([]))).toEqual({ kind: 'former' });
  });
  it('while the list loads or after it failed nobody is called former: unknown', () => {
    expect(personOf(FORMER, ACTOR, null)).toEqual({ kind: 'unknown' });
    expect(personOf(MEMBER.igor, ACTOR, null)).toEqual({ kind: 'unknown' });
  });
  it('an empty session id never matches', () => {
    expect(personOf('', '', index)).toEqual({ kind: 'former' });
    expect(personOf(MEMBER.igor, '', index)).toEqual({ kind: 'named', name: 'Игорь Савин' });
  });
  it('a member row with neither name nor e-mail stays a member, not former, not an empty line', () => {
    expect(personOf(MEMBER.oleg, ACTOR, indexMembers([member(MEMBER.oleg, '', null)]))).toEqual({ kind: 'unknown' });
  });
  it('control characters are removed and a long name is cut', () => {
    const odd = indexMembers([member(MEMBER.igor, 'i@acme.test', `Игорь‮ Савин`), member(MEMBER.oleg, 'o@acme.test', 'я'.repeat(500))]);
    expect(personOf(MEMBER.igor, ACTOR, odd)).toEqual({ kind: 'named', name: 'Игорь Савин' });
    const long = personOf(MEMBER.oleg, ACTOR, odd);
    expect(long.kind === 'named' ? long.name.length : -1).toBe(NAME_MAX);
  });
});
