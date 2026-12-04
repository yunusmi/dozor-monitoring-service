import { Op as SequelizeOp } from 'sequelize';
import { describe, expect, it } from 'vitest';
import { Op } from './index.ts';

describe('Op export', () => {
  it('is the real Sequelize Op', () => {
    expect(Op).toBe(SequelizeOp);
    expect(Op.or).toBe(Symbol.for('or'));
  });
});
