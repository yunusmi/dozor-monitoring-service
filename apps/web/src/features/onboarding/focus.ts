import { useEffect, useRef } from 'react';

/** The heading of a step takes the focus when the step appears: a keyboard or screen-reader user lands on the new screen, not on a removed button. */
export function useFocusOnMount<T extends HTMLElement>() {
  const ref = useRef<T>(null);
  useEffect(() => { ref.current?.focus(); }, []);
  return ref;
}
