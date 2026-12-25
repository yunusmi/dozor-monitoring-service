import type { Region } from '@dozor/contracts/common';
import { ApiError } from '../../app/index.ts';

export const COMPANY_REGIONS = Symbol('company regions');

/** Single-region deployments assign the region even when an older client still sends its former picker value. */
export function newCompanyRegion(regions: readonly [Region, ...Region[]], requested?: Region): Region {
  if (regions.length === 1) return regions[0];
  if (requested === undefined || !regions.includes(requested)) {
    throw new ApiError('validation_failed', 'select an available company region', { field: 'body.region' });
  }
  return requested;
}
