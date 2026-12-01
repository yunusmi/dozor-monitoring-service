// One counter for every open modal: the body scroll is locked by the first and restored by the last, in any order of closing.
let count = 0;
let saved = '';

/** Locks the body scroll; returns an idempotent release function. */
export function lockScroll(): () => void {
  if (count === 0) {
    saved = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
  }
  count += 1;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    count -= 1;
    if (count === 0) document.body.style.overflow = saved;
  };
}
