/** A stored role or access scope is missing or malformed: no access is better than too much. Carries no value. */
export class StoredAccessError extends Error {
  override readonly name = 'StoredAccessError';

  constructor() {
    super('a stored access scope is missing or malformed');
  }
}
