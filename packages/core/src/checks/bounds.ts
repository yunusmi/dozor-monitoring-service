export const UPDATE_AGENT = 'Нет данных: обновите агента для сравнения чисел в JSON.';

function boundsOf(config: unknown): string | null {
  if (!config || typeof config !== 'object' || !('expect' in config)) return null;
  const e = config.expect;
  if (!e || typeof e !== 'object') return null;
  const parts: string[] = [];
  if ('gte' in e && typeof e.gte === 'number') parts.push('>= ' + String(e.gte));
  if ('lte' in e && typeof e.lte === 'number') parts.push('<= ' + String(e.lte));
  return parts.length === 0 ? null : parts.join(', ');
}

export const needsJsonBounds = (config: unknown): boolean => boundsOf(config) !== null;

// Even a buffered success from a previous config must carry the current comparison.
export function missingComparison(config: unknown, payload: unknown): boolean {
  const bounds = boundsOf(config);
  if (bounds === null) return false;
  if (!payload || typeof payload !== 'object' || !('assertions' in payload) || !Array.isArray(payload.assertions)) return true;
  return !payload.assertions.some((item: unknown) => typeof item === 'object' && item !== null
    && 'name' in item && item.name === 'json_path' && 'ok' in item && item.ok === true
    && 'expected' in item && item.expected === bounds);
}
