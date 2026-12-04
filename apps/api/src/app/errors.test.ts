import { NotFoundException } from '@nestjs/common';
import { ERROR_CODES, ErrorResponse } from '@dozor/contracts/common';
import { DbError } from '@dozor/database/client';
import { describe, expect, it } from 'vitest';
import { ApiError, ERROR_STATUS, FoundationError, mapError } from './errors.ts';

describe('error format {error:{code,message,field?}}', () => {
  it('every code of the contract has a status', () => {
    for (const code of ERROR_CODES) expect(ERROR_STATUS[code]).toBeGreaterThanOrEqual(400);
  });

  it('an ApiError keeps code, message, field, status and headers, and matches the contract', () => {
    const mapped = mapError(new ApiError('validation_failed', 'too long', { field: 'body.name' }));
    expect(mapped).toMatchObject({ status: 400, logged: false, body: { error: { code: 'validation_failed', message: 'too long', field: 'body.name' } } });
    expect(ErrorResponse.safeParse(mapped.body).success).toBe(true);
    expect(mapError(new ApiError('rate_limited', 'slow down', { headers: { 'retry-after': '3' } })).headers).toEqual({ 'retry-after': '3' });
    const long = mapError(new ApiError('conflict', 'x'.repeat(5000), { field: 'f'.repeat(500) }));
    expect(ErrorResponse.safeParse(long.body).success).toBe(true);
  });

  it('database errors by code; misuse of the client is internal', () => {
    expect(mapError(new DbError('unique_violation', { constraint: 'services_name_key' })).body.error.code).toBe('conflict');
    expect(mapError(new DbError('timeout')).status).toBe(503);
    expect(mapError(new DbError('check_violation')).body.error.code).toBe('validation_failed');
    expect(mapError(new DbError('outside_scope'))).toMatchObject({ status: 500, logged: true });
  });

  it('nothing of an unknown error reaches the client', () => {
    const mapped = mapError(new Error('password=hunter2 at db'));
    expect(mapped).toEqual({ status: 500, body: { error: { code: 'internal', message: 'internal error' } }, headers: {}, logged: true });
    expect(mapError(new FoundationError('handler forgot audit')).body.error.message).toBe('internal error');
    expect(mapError('a string').status).toBe(500);
  });

  it('Nest exceptions (unknown route) are mapped too', () => {
    expect(mapError(new NotFoundException()).body.error.code).toBe('not_found');
  });
});
