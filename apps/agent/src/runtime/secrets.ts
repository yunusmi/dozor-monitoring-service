// Values of secrets, in memory only: never written to a file, never logged (the logger scrubs every value it holds), and
// dropped as soon as no check of the current config refers to them.
import { Secret } from '../log/redaction.ts';

const ORG_WIDE = '*';
const keyOf = (name: string, envId: string | null): string => `${envId ?? ORG_WIDE}\u0000${name}`;

export interface SecretKey {
  readonly name: string;
  /** null: a secret of the whole company. */
  readonly envId: string | null;
}

/** The names a check config refers to (`{secret: name}` at any depth). */
export function secretRefs(config: unknown): readonly string[] {
  const names = new Set<string>();
  const stack: unknown[] = [config];
  let steps = 0;
  while (stack.length > 0 && steps < 10_000) {
    steps += 1;
    const value = stack.pop();
    if (typeof value !== 'object' || value === null) continue;
    if (Array.isArray(value)) {
      stack.push(...(value as unknown[]));
      continue;
    }
    const record = value as Record<string, unknown>;
    if (typeof record.secret === 'string') names.add(record.secret);
    for (const key of Object.keys(record)) if (key !== 'secret') stack.push(record[key]);
  }
  return [...names];
}

export class SecretStore {
  private readonly values = new Map<string, Secret<string>>();

  set(key: SecretKey, value: string): void {
    this.values.set(keyOf(key.name, key.envId), new Secret(value));
  }

  /** The value for a run in `envId`: the secret of the environment, otherwise the one of the company. */
  get(name: string, envId: string): string | undefined {
    return (this.values.get(keyOf(name, envId)) ?? this.values.get(keyOf(name, null)))?.expose();
  }

  /** Keeps only these; everything else is forgotten. */
  retain(needed: Iterable<SecretKey>): number {
    const keep = new Set<string>();
    for (const key of needed) keep.add(keyOf(key.name, key.envId));
    let dropped = 0;
    for (const key of [...this.values.keys()]) {
      if (!keep.has(key)) {
        this.values.delete(key);
        dropped += 1;
      }
    }
    return dropped;
  }

  clear(): void {
    this.values.clear();
  }

  get size(): number {
    return this.values.size;
  }

  /** For the logger: texts that must never appear in a line. */
  *texts(): Iterable<string> {
    for (const secret of this.values.values()) yield secret.expose();
  }
}
