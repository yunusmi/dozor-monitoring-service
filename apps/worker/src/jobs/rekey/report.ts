// The text report of a rekey run (printed by main.ts) and its verdict. Ids and counts only: never a value.
import type { ColumnReport, RekeyReport } from './rekey.ts';

/** Rows of a column that still hold a key other than the active one and block its removal. */
export function leftOf(column: ColumnReport): number {
  switch (column.kind) {
    case 'envelope':
      return column.stale - column.rewritten;
    case 'drains':
      return column.stale;
    case 'kept':
    case 'mac':
      return 0;
  }
}

export type Verdict = 'done' | 'left' | 'failed';

/**
 * done    every company and account was walked and nothing that needs an old key is left (exit 0);
 * left    walked, but rows still need an old key: run again (pending invite letters: wait), or see the unreadable rows (exit 3);
 * failed  stopped, a company or an account failed (logged), or a company of --org does not exist: run again or fix the ids (exit 1).
 */
export function verdictOf(report: RekeyReport): Verdict {
  if (report.stopped || report.failedCompanies > 0 || report.failedAccounts > 0 || report.missingCompanies.length > 0) return 'failed';
  return report.columns.some((column) => leftOf(column) > 0) ? 'left' : 'done';
}

export const EXIT_CODES: Readonly<Record<Verdict, number>> = { done: 0, left: 3, failed: 1 };

const NOTES: Readonly<Record<ColumnReport['kind'], string>> = {
  envelope: '',
  drains: '  (not rewritten: a pending letter needs its key until it is sent or expires; wait and run again)',
  kept: '  (sent or ended letters: never read again, do not block)',
  mac: '  (MAC, cannot be re-keyed: invalid once its key is removed)',
};

function keys(column: ColumnReport): string {
  const entries = Object.entries(column.keys);
  return entries.length === 0 ? '-' : entries.map(([id, n]) => `${id}=${String(n)}`).join(' ');
}

export function formatReport(report: RekeyReport): string[] {
  const width = Math.max(...report.columns.map((column) => column.column.length));
  const lines = [
    `rekey ${report.dryRun ? 'DRY RUN: nothing was written' : 'run: stale values rewritten'}`,
    `active key ${report.activeKeyId}; keys in ENCRYPTION_KEY: ${report.keyIds.join(', ')}`,
    `companies ${String(report.companies)} (failed ${String(report.failedCompanies)}), accounts ${String(report.accounts)} (failed ${String(report.failedAccounts)})${report.stopped ? ', STOPPED before the end' : ''}`,
    '',
    'rows per key id, as read (before this run wrote anything):',
  ];
  for (const column of report.columns) lines.push(`  ${column.column.padEnd(width)}  ${keys(column)}`);
  lines.push('', 'under another key than the active one:');
  for (const column of report.columns) {
    const parts = [`stale ${String(column.stale)}`];
    if (column.kind === 'envelope') {
      if (report.dryRun) parts.push(`would rewrite ${String(column.stale - column.unreadable)}`);
      else parts.push(`rewritten ${String(column.rewritten)}`, `conflicts ${String(column.conflicts)}`);
      parts.push(`unreadable ${String(column.unreadable)}`);
    }
    parts.push(`left ${String(leftOf(column))}`);
    lines.push(`  ${column.column.padEnd(width)}  ${parts.join(', ')}${NOTES[column.kind]}`);
  }
  if (report.missingCompanies.length > 0) {
    lines.push('', 'companies of --org that do not exist (nothing of them was walked):');
    for (const orgId of report.missingCompanies) lines.push(`  ${orgId}`);
  }
  if (report.unreadableRows.length > 0) {
    lines.push('', 'unreadable (their key is not in ENCRYPTION_KEY, or the value is damaged; the first ones):');
    for (const ref of report.unreadableRows) {
      lines.push(`  ${ref.column} ${ref.orgId === null ? `account ${ref.id}` : `company ${ref.orgId} row ${ref.id}`}`);
    }
  }
  const verdict = verdictOf(report);
  const left = report.columns.reduce((sum, column) => sum + leftOf(column), 0);
  lines.push('');
  if (verdict === 'done') lines.push(`result: DONE, nothing that needs a key other than ${report.activeKeyId} is left`);
  else if (verdict === 'left') lines.push(`result: LEFT, ${String(left)} rows still need another key than ${report.activeKeyId}: run again`);
  else if (report.missingCompanies.length > 0 && !report.stopped && report.failedCompanies + report.failedAccounts === 0) {
    lines.push('result: FAILED, a company of --org does not exist: check the ids');
  } else lines.push('result: FAILED, the run did not reach every company and account (see the log): run again');
  lines.push(
    'note: accounts that are members of no company are not reached; `./dozor.sh rotate-key count` counts every row before a key is removed',
  );
  return lines;
}
