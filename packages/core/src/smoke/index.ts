// Proves that the toolchain runs TypeScript: type syntax is stripped and relative imports carry the .ts extension.
export interface Named {
  readonly name: string;
}

export function greet<T extends Named>(who: T): string {
  return `dozor:${who.name}`;
}
