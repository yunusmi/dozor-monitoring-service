import { DataTypes } from 'sequelize';
import { uuidv7 } from '../../client/uuid.ts';

// Small column definitions. Plain functions: models are written as direct `class X extends Model`, without a shared base class.
export const uuid = (field: string) => ({ type: DataTypes.UUID, field, allowNull: false });
export const uuidOrNull = (field: string) => ({ type: DataTypes.UUID, field, allowNull: true });
export const uuidPk = (field: string) => ({ ...uuid(field), primaryKey: true });
/** The id is made by the application (UUID v7), the database has no default. */
export const id = () => ({ ...uuidPk('id'), defaultValue: () => uuidv7() });
export const text = (field: string) => ({ type: DataTypes.TEXT, field, allowNull: false });
export const textOrNull = (field: string) => ({ type: DataTypes.TEXT, field, allowNull: true });
export const citext = (field: string) => ({ type: DataTypes.CITEXT, field, allowNull: false });
export const bytes = (field: string) => ({ type: DataTypes.BLOB, field, allowNull: false });
export const bytesOrNull = (field: string) => ({ type: DataTypes.BLOB, field, allowNull: true });
export const time = (field: string) => ({ type: DataTypes.DATE, field, allowNull: false });
export const timeOrNull = (field: string) => ({ type: DataTypes.DATE, field, allowNull: true });
/** NOT NULL DEFAULT now() in the database. Sequelize would demand a value for `allowNull: false`. */
export const filled = (field: string) => ({ type: DataTypes.DATE, field });
export const uuidsOrNull = (field: string) => ({ type: DataTypes.ARRAY(DataTypes.UUID), field, allowNull: true });
export const uuids = (field: string) => ({ type: DataTypes.ARRAY(DataTypes.UUID), field, allowNull: false });
export const texts = (field: string) => ({ type: DataTypes.ARRAY(DataTypes.TEXT), field, allowNull: false });
export const jsonOrNull = (field: string) => ({ type: DataTypes.JSONB, field, allowNull: true });
export const json = (field: string) => ({ type: DataTypes.JSONB, field, allowNull: false });
export const inetOrNull = (field: string) => ({ type: DataTypes.INET, field, allowNull: true });
export const integer = (field: string, defaultValue: number) => ({ type: DataTypes.INTEGER, field, allowNull: false, defaultValue });
export const flag = (field: string, defaultValue: boolean) => ({ type: DataTypes.BOOLEAN, field, allowNull: false, defaultValue });

export type Json = null | boolean | number | string | readonly Json[] | { readonly [key: string]: Json };
export type JsonObject = { readonly [key: string]: Json };
