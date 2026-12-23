import type { Sequelize } from 'sequelize';
import type { Area, CompanyIds, Query } from '../../client/area.ts';
import { access } from './access.ts';
import { defineCoreModels } from './index.ts';
import { migrations, recorded } from './recorded.ts';
import { COLUMN_VALUES, FILLED_BY_DATABASE } from './values.ts';

/**
 * `core` makes the rows of its first tables itself (client/integration/support.ts createCompany); the tables added later make theirs
 * here, after that: the personal switches of the owner (T-416, user_notification_settings). Accounts get nothing more.
 */
async function companyRows(query: Query, ids: CompanyIds): Promise<void> {
  await query('INSERT INTO user_notification_settings (org_id, user_id, notify_recovery) VALUES ($1, $2, false)', [ids.orgId, ids.userId]);
}

export const area: Area = {
  access,
  recorded,
  migrations,
  columnValues: COLUMN_VALUES,
  filledByDatabase: FILLED_BY_DATABASE,
  // The models of the instance, by name: their classes differ, what the tests need is common.
  defineModels: (sequelize: Sequelize) => {
    const own = Object.keys(defineCoreModels(sequelize));
    return Object.fromEntries(Object.entries(sequelize.models).filter(([name]) => own.includes(name)));
  },
  fixture: { company: companyRows, account: () => Promise.resolve() },
};
