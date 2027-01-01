interface Snapshot {
  stale: boolean;
  partial: boolean;
  banners: readonly { kind: string }[];
  components: readonly { state: string }[] | null;
  maintenance: readonly unknown[];
}

/** Missing fetch metadata or incomplete health data must never delay an incident report. */
export function showLoader(site: string | null, page: Snapshot): boolean {
  return (site === 'none' || site === 'cross-site' || site === 'same-site')
    && !page.stale && !page.partial && page.maintenance.length === 0
    && page.banners.length === 1 && page.banners[0]?.kind === 'operational'
    && !!page.components?.length && page.components.every((item) => item.state === 'operational');
}
