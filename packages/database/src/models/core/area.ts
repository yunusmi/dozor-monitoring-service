import type { Sequelize } from 'sequelize';
import type { Area } from '../../client/area.ts';
import { access } from './access.ts';
import { defineCoreModels } from './index.ts';
import { migrations, recorded } from './recorded.ts';
import { COLUMN_VALUES, FILLED_BY_DATABASE } from './values.ts';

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
};
