// The options of a status page the server reads (T-268: the automatic update of a Critical incident): typed when present, every other
// key kept as it is.
import { MAX_CRITICAL_MESSAGE } from '@dozor/contracts/status-pages';
import { describe, expect, it } from 'vitest';
import { ApiError } from '../../app/index.ts';
import { readOptions } from './status.controller.ts';

const fieldOf = (options: unknown): string | null => {
  try {
    readOptions(options);
    return null;
  } catch (error) {
    if (error instanceof ApiError && error.code === 'validation_failed') return error.field ?? 'none';
    throw error;
  }
};

describe('readOptions', () => {
  it('keeps unknown keys and accepts the automatic update keys with their types', () => {
    const options = { show_response_time: true, theme: { accent: 'red' }, critical_template: true, critical_message: 'Мы расследуем сбой.' };
    expect(readOptions(options)).toEqual(options);
    expect(readOptions({})).toEqual({});
    expect(readOptions({ critical_template: false, critical_message: '' })).toEqual({ critical_template: false, critical_message: '' });
  });

  it('refuses a key of the wrong type or length on its field, and anything that is not an object', () => {
    expect(fieldOf({ critical_template: 'yes' })).toBe('body.options.critical_template');
    expect(fieldOf({ critical_template: null })).toBe('body.options.critical_template');
    expect(fieldOf({ critical_message: 5 })).toBe('body.options.critical_message');
    expect(fieldOf({ critical_message: 'x'.repeat(MAX_CRITICAL_MESSAGE + 1) })).toBe('body.options.critical_message');
    expect(fieldOf({ critical_message: 'x'.repeat(MAX_CRITICAL_MESSAGE) })).toBeNull();
    expect(fieldOf({ critical_message: 'bad\u0000text' })).toBe('body.options.critical_message');
    expect(fieldOf([])).toBe('body.options');
    expect(fieldOf(null)).toBe('body.options');
  });
});
