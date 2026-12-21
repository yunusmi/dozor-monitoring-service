/**
 * The round initials of a person (decoration: the name stands next to it). The letters are drawn by CSS from `data-initials`, not as
 * text of the page: a shift of the grid is a button named "Назначить подмену: <name>, <from> — <to>", and axe (WCAG 2.5.3, Label in
 * Name; T-377 D14) counts every text node of a button as its visible label, aria-hidden or not. With the initials as text the label
 * read "АКАня Ковалёва", which no accessible name contains.
 */
export function Avatar({ initials }: { readonly initials: string }) {
  return <span className="oncall-avatar" aria-hidden="true" data-initials={initials} />;
}
