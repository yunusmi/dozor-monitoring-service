import { useEffect, useMemo, useRef } from 'react';
import { useApi, type PaletteSearchItem, type PaletteSearchProps } from '../../app/public';
import { messages } from './messages';
import { ICONS } from './icons';
import { createHttpSearchSource } from './source';
import { GROUP_TITLE, useSearchRows } from './useSearchRows';

/**
 * X6 inside the palette: a headless component the palette mounts while it is open and the field is not empty. It reports the rows
 * (entities and actions, grouped as on the /search page) and whether they answer exactly what is typed; the palette shows them under
 * its commands and refuses to open a row of an older query.
 */
export default function PaletteSearch({ query, onReport }: PaletteSearchProps) {
  const t = messages.useT();
  const api = useApi();
  const source = useMemo(() => createHttpSearchSource(api), [api]);
  const { text, rows, settled, failed } = useSearchRows(source, query, 200);
  // `t` and the rows change identity on every render; the palette re-renders this component whenever a report arrives, so a report may
  // only be sent when its CONTENT changed (a report per render would loop).
  const items: PaletteSearchItem[] = rows.map((r) => ({ id: r.id, group: t(GROUP_TITLE[r.group]), label: r.label, hint: r.hint, icon: ICONS[r.group], run: r.go }));
  const latest = useRef(items);
  latest.current = items;
  const content = JSON.stringify(items.map((i) => [i.id, i.group, i.label, i.hint]));
  useEffect(() => {
    onReport({ items: latest.current, settled, answers: text, failed });
  }, [content, settled, text, failed, onReport]);
  return null;
}
