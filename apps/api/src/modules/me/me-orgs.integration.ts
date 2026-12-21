// GET /me/orgs (T-374, Q-46) on the real database of a slot (test/vitest.integration.config.ts of the API): the policies of the account
// scope show only my companies, a removed membership disappears, a limited member gets only the environments of the scope, archived
// environments are left out, and the X-Dozor-Org header changes nothing.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MeOrgsResponse } from '@dozor/contracts/me';
import { uuidv7 } from '@dozor/database/client';
import { addMember, appDatabase, type Company, createCompany, type Person } from '../../../test/support.ts';
import type { ApiDatabase } from '../../app/index.ts';
import { call, signedUp, startAuthApi, type TestAuthApi } from '../auth/integration-support.ts';

let database: ApiDatabase;
let api: TestAuthApi;

beforeAll(async () => {
  database = appDatabase();
  api = await startAuthApi(database);
});

afterAll(async () => {
  await api.close();
  await database.close();
});

const orgsOf = async (cookie: string, headers: Record<string, string> = {}) => {
  const answer = await call(api, '/api/v1/me/orgs', { cookie, headers });
  expect(answer.status).toBe(200);
  const body = MeOrgsResponse.parse(answer.body);
  // a few companies each here: never truncated (firstCompanies of orgs.test.ts covers the cut at MAX_ME_ORGS)
  expect(body.truncated).toBe(false);
  return body.items;
};

const person = async (): Promise<Person & { cookie: string }> => {
  const { email, cookie, userId } = await signedUp(api);
  return { email, cookie, userId };
};

const addEnvironment = async (company: Company, key: string, name: string): Promise<string> => {
  const id = uuidv7();
  await database.tenant(company.orgId, ({ models, transaction }) =>
    models.Environment.create({ orgId: company.orgId, id, name, key, oncallEnabled: false }, { transaction }),
  );
  return id;
};

describe('GET /me/orgs', () => {
  it('an account without a company gets an empty list (no X-Dozor-Org needed)', async () => {
    const lonely = await person();
    expect(await orgsOf(lonely.cookie)).toEqual([]);
  });

  it('lists only my companies with role, env_scope and the environments I reach; a removed membership disappears', async () => {
    const me = await person();
    const other = await person();
    const mine = await createCompany(database, me);
    const shared = await createCompany(database, other);
    const foreign = await createCompany(database, other);
    const staging = await addEnvironment(shared, 'staging', 'Staging');
    await addMember(database, shared, me, 'viewer', [staging]);

    const items = await orgsOf(me.cookie);
    expect(items.map((c) => c.id).sort()).toEqual([mine.orgId, shared.orgId].sort());
    expect(items.map((c) => c.id)).not.toContain(foreign.orgId);
    const own = items.find((c) => c.id === mine.orgId);
    expect(own).toMatchObject({ slug: mine.slug, role: 'owner', env_scope: null, timezone: 'Europe/Berlin' });
    expect(own?.environments).toEqual([{ id: mine.envId, key: 'production', name: 'Production' }]);
    const limited = items.find((c) => c.id === shared.orgId);
    expect(limited).toMatchObject({ role: 'viewer', env_scope: [staging] });
    // production of the shared company is outside my scope
    expect(limited?.environments).toEqual([{ id: staging, key: 'staging', name: 'Staging' }]);

    // the other person sees their two companies and never mine
    const theirs = await orgsOf(other.cookie);
    expect(theirs.map((c) => c.id).sort()).toEqual([shared.orgId, foreign.orgId].sort());
    expect(theirs.find((c) => c.id === shared.orgId)?.environments.map((e) => e.id)).toEqual([shared.envId, staging]);

    // a header naming a company I am not in changes nothing: the route names no company
    const withHeader = await orgsOf(me.cookie, { 'x-dozor-org': foreign.orgId });
    expect(withHeader.map((c) => c.id).sort()).toEqual([mine.orgId, shared.orgId].sort());

    await database.tenant(shared.orgId, ({ models, transaction }) => models.Membership.destroy({ where: { userId: me.userId }, transaction }));
    const after = await orgsOf(me.cookie);
    expect(after.map((c) => c.id)).toEqual([mine.orgId]);
  });

  it('leaves archived environments out of the list and out of env_scope', async () => {
    const me = await person();
    const other = await person();
    const company = await createCompany(database, other);
    const staging = await addEnvironment(company, 'staging', 'Staging');
    const qa = await addEnvironment(company, 'qa', 'QA');
    await addMember(database, company, me, 'engineer', [staging, qa]);
    await database.tenant(company.orgId, ({ models, transaction }) =>
      models.Environment.update({ archivedAt: new Date() }, { where: { id: qa }, transaction }),
    );
    const [entry] = await orgsOf(me.cookie);
    expect(entry?.env_scope).toEqual([staging]);
    expect(entry?.environments.map((e) => e.id)).toEqual([staging]);
    const [owner] = await orgsOf(other.cookie);
    expect(owner?.environments.map((e) => e.id)).toEqual([company.envId, staging]);
  });

  it('refuses a request without a session', async () => {
    const answer = await call(api, '/api/v1/me/orgs');
    expect(answer.status).toBe(401);
  });
});
