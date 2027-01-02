export const MIN_JSON_BOUNDS_VERSION = '0.1.1';
export const UPDATE_AGENT = 'agent_update_required';
export const UPDATE_AGENT_TEXT = {
  ru: 'Нет данных: обновите агента для сравнения чисел в JSON.',
  en: 'No data: update the agent to compare numbers in JSON.',
} as const;

export function updateAgentPayload() {
  return { v: 1, outcome: 'no_data', judges_target: false, code: UPDATE_AGENT, subject: 'agent' } as const;
}

// Compare to a stable release. Build metadata (+source) does not change precedence.
export function supportsJsonBounds(version: string): boolean {
  const match = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([\da-zA-Z-]+(?:\.[\da-zA-Z-]+)*))?(?:\+[\da-zA-Z-]+(?:\.[\da-zA-Z-]+)*)?$/.exec(version);
  if (!match || match[4]?.split('.').some((part) => /^0\d+$/.test(part))) return false;
  const minimum = MIN_JSON_BOUNDS_VERSION.split('.');
  for (const [i, part] of minimum.entries()) {
    const diff = Number(match[i + 1]) - Number(part);
    if (diff !== 0) return diff > 0;
  }
  return match[4] === undefined;
}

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
  if (!payload || typeof payload !== 'object') return true;
  // The gateway marks a compact result using the sending connection, never the agent's mutable database row.
  if (!('assertions' in payload)) {
    return !('details_dropped' in payload && payload.details_dropped === true
      && 'bounds_supported' in payload && payload.bounds_supported === true);
  }
  if (!Array.isArray(payload.assertions)) return true;
  return !payload.assertions.some((item: unknown) => typeof item === 'object' && item !== null
    && 'name' in item && item.name === 'json_path' && 'ok' in item && item.ok === true
    && 'expected' in item && item.expected === bounds);
}
