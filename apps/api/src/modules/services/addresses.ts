// The address of a service in an environment. The contract allows `host[:port]` or an http(s) URL; a URL must also pass the rule of
// core for checks from the cloud (https, no IP literal, no credentials, query or fragment). The API has no field for addresses that
// only an agent may use (`address_via`, Q-39), so every address written here is a cloud one; the database repeats the rule.
import { parseBaseUrl } from '@dozor/core/config';
import { ApiError } from '../../app/index.ts';

export function checkAddress(baseUrl: string | null, field: string): void {
  if (baseUrl === null || !baseUrl.includes('://')) return;
  const parsed = parseBaseUrl(baseUrl, { via: 'cloud', onboarding: false });
  if (!parsed.ok) throw new ApiError('validation_failed', `address: ${parsed.error.code}`, { field });
}
