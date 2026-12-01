import type { TableHTMLAttributes, TdHTMLAttributes, ThHTMLAttributes } from 'react';
import { cx } from '../internal/cx';
import './table.css';

export interface TableProps extends TableHTMLAttributes<HTMLTableElement> {
  /** Accessible name of the table (rendered as a visually hidden <caption>). */
  caption?: string;
}

/** Row rules fade to transparent over 48px at both ends; rows are plain <thead>/<tbody>/<tr> children. */
export function Table({ caption, className, children, ...rest }: TableProps) {
  return (
    <table {...rest} className={cx('dz-table', className)}>
      {caption !== undefined && <caption className="dz-sr-only">{caption}</caption>}
      {children}
    </table>
  );
}

export interface CellProps {
  /** Right aligned, tabular figures (numbers in tables use font-variant-numeric: tabular-nums). */
  numeric?: boolean;
}

export function Th({ numeric = false, className, scope = 'col', ...rest }: CellProps & ThHTMLAttributes<HTMLTableCellElement>) {
  return <th {...rest} scope={scope} className={cx(numeric && 'dz-num', className)} />;
}

export function Td({ numeric = false, className, ...rest }: CellProps & TdHTMLAttributes<HTMLTableCellElement>) {
  return <td {...rest} className={cx(numeric && 'dz-num', className)} />;
}
