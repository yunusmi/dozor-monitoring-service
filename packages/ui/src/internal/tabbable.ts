// Which elements the Tab key reaches inside a container. jsdom has no layout, so visibility uses checkVisibility() where it exists.
const CANDIDATES =
  'a[href],area[href],button,input,select,textarea,summary,iframe,[contenteditable]:not([contenteditable="false"]),[tabindex]';

function isTabbable(el: HTMLElement): boolean {
  if (el.tabIndex < 0) return false; // tabindex="-1" and elements that are not focusable at all
  if (el.matches(':disabled')) return false; // disabled controls, also inside <fieldset disabled> (the first legend is exempt, as in browsers)
  if (el.closest('[inert],[hidden]') !== null) return false;
  if (el instanceof HTMLInputElement && el.type === 'hidden') return false;
  if (typeof el.checkVisibility === 'function' && !el.checkVisibility({ visibilityProperty: true })) return false;
  return true;
}

/** Tabbable elements in DOM order. A radio group counts once: its checked radio, or (none checked) its first and last. */
export function tabbables(root: HTMLElement): HTMLElement[] {
  const found = Array.from(root.querySelectorAll<HTMLElement>(CANDIDATES)).filter(isTabbable);
  const groups = new Map<string, HTMLInputElement[]>();
  for (const el of found) {
    if (el instanceof HTMLInputElement && el.type === 'radio' && el.name !== '') {
      const key = `${el.form === null ? '' : 'f'}:${el.name}`;
      groups.set(key, [...(groups.get(key) ?? []), el]);
    }
  }
  const drop = new Set<HTMLElement>();
  for (const radios of groups.values()) {
    const checked = radios.find((r) => r.checked);
    for (const [i, r] of radios.entries()) {
      const keep = checked ? r === checked : i === 0 || i === radios.length - 1;
      if (!keep) drop.add(r);
    }
  }
  return found.filter((el) => !drop.has(el));
}
