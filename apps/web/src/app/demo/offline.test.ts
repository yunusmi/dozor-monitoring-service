import { describe, expect, it } from 'vitest';
import { offlineFetch } from './offline';

describe('public demo isolation', () => {
  it.each(['/api/v1/me', '/ws', 'https://app.dozor.run/api/v1/me'])('refuses %s', async (url) => {
    await expect(offlineFetch(url)).rejects.toThrow('offline');
  });
});
