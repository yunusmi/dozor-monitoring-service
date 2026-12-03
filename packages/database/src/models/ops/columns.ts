import { DataTypes } from 'sequelize';

export * from '../core/columns.ts';

// Column definitions the core area does not need.
export const integerOrNull = (field: string) => ({ type: DataTypes.INTEGER, field, allowNull: true });
export const requiredInteger = (field: string) => ({ type: DataTypes.INTEGER, field, allowNull: false });
export const bigintOrNull = (field: string) => ({ type: DataTypes.BIGINT, field, allowNull: true });
/** bigserial: the database makes the id. */
export const serialPk = (field: string) => ({ type: DataTypes.BIGINT, field, allowNull: false, primaryKey: true, autoIncrement: true });
export const date = (field: string) => ({ type: DataTypes.DATEONLY, field, allowNull: false });
export const clock = (field: string) => ({ type: DataTypes.TIME, field, allowNull: false });
export const decimal = (field: string) => ({ type: DataTypes.DECIMAL(6, 3), field, allowNull: false });
export const textsOrNull = (field: string) => ({ type: DataTypes.ARRAY(DataTypes.TEXT), field, allowNull: true });
/** NOT NULL boolean without a default: the caller decides. */
export const requiredFlag = (field: string) => ({ type: DataTypes.BOOLEAN, field, allowNull: false });
