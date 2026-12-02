import { describe, expect, it } from 'vitest';
import { incidentsAck, incidentsList } from '@dozor/contracts/incidents';
import { orgsMembersUpdate } from '@dozor/contracts/orgs';
import { routeCoversEndpoint } from './roles';
import { fixtureLoaders } from '../test/helpers';
import { loadFeatures } from '../features/registry';
import { appMessages } from '../i18n/app-messages';

describe('routes versus the minRole of the API they call', () => {
  it('a route must be at least as strict as its endpoint (equal roles fit, a weaker route does not)', () => {
    expect(routeCoversEndpoint({ kind: 'role', minRole: 'admin' }, 'admin')).toBe(true);
    expect(routeCoversEndpoint({ kind: 'role', minRole: 'owner' }, 'admin')).toBe(true);
    expect(routeCoversEndpoint({ kind: 'role', minRole: 'engineer' }, 'admin')).toBe(false);
    expect(routeCoversEndpoint({ kind: 'signed-in' }, 'viewer')).toBe(false);
    expect(routeCoversEndpoint({ kind: 'public' }, 'viewer')).toBe(false);
    expect(routeCoversEndpoint({ kind: 'public' }, null)).toBe(true);
    // the level "signed in, no company" (orgs.create, me.*) is separate from viewer
    expect(routeCoversEndpoint({ kind: 'signed-in' }, 'user')).toBe(true);
    expect(routeCoversEndpoint({ kind: 'role', minRole: 'viewer' }, 'user')).toBe(true);
    expect(routeCoversEndpoint({ kind: 'public' }, 'user')).toBe(false);
  });

  it('the contracts carry a minRole per endpoint', () => {
    expect(orgsMembersUpdate.minRole).toBe('admin');
    expect(incidentsAck.minRole).toBe('engineer');
    expect(incidentsList.minRole).toBe('viewer');
  });

  it('the fixture routes agree with the endpoints they stand for', async () => {
    const registry = await loadFeatures(fixtureLoaders, { strict: true, appBundle: appMessages });
    const access = (id: string) => registry.routes.find((r) => r.id === id)?.access;
    const members = access('team.members');
    const incidents = access('incidents.list');
    if (members === undefined || incidents === undefined) throw new Error('fixture routes missing');
    expect(routeCoversEndpoint(members, orgsMembersUpdate.minRole)).toBe(true);
    expect(routeCoversEndpoint(incidents, incidentsList.minRole)).toBe(true);
    // a page that offered "acknowledge" to a viewer would be wrong: the incidents page (viewer) does not cover incidents.ack
    expect(routeCoversEndpoint(incidents, incidentsAck.minRole)).toBe(false);
  });
});
