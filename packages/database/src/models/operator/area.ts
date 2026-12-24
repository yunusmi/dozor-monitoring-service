import type { Sequelize } from 'sequelize';
import type { Area, CompanyIds, Query } from '../../client/area.ts';
import { access } from './access.ts';
import { defineOperatorModels } from './index.ts';
import { migrations, recorded } from './recorded.ts';
import { COLUMN_VALUES, FILLED_BY_DATABASE } from './values.ts';

/**
 * The address a company was created from (written by the app, the only table of the area a company writes). The operator tables have no
 * row of a company: their tests make their own (operator.integration.ts).
 */
async function companyRows(query: Query, ids: CompanyIds): Promise<void> {
  await query('INSERT INTO org_signups (org_id, ip) VALUES ($1, $2::inet)', [ids.orgId, '192.0.2.10']);
}

export const area: Area = {
  access,
  recorded,
  migrations,
  columnValues: COLUMN_VALUES,
  filledByDatabase: FILLED_BY_DATABASE,
  defineModels: (sequelize: Sequelize) => {
    const own = Object.keys(defineOperatorModels(sequelize));
    return Object.fromEntries(Object.entries(sequelize.models).filter(([name]) => own.includes(name)));
  },
  fixture: { company: companyRows, account: () => Promise.resolve() },
};
