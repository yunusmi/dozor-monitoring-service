// INTERIM (see the T-091 report): the public API publishes no page name (status_pages.name is read by the API for the mail and the
// badge, but no public JSON answer carries it), so the page shows its slug where C1 shows "Acme Status". Replace with the name once
// the public status answer includes it.
export function pageName(slug: string): string {
  return slug;
}
