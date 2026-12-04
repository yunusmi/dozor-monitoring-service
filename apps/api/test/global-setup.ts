import { MAIN, migrateFresh } from './slots.ts';

/** The first slot is emptied and migrated; a failure (no stand, broken slot) ends the run red. */
export function setup(): void {
  migrateFresh(MAIN);
}
