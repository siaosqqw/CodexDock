import { useEffect, useRef, useState } from 'react';
import type { CodexAccountsViewProps } from './CodexAccountsView';

type Props = {
  rows: CodexAccountsViewProps['paginatedAccounts'];
  columns: Parameters<CodexAccountsViewProps['renderTableRows']>[1];
  groupKey?: string;
  render: CodexAccountsViewProps['renderTableRows'];
};

const batchSize = 12;

// Selection and paging still use the full dataset. Once mounted, a batch stays
// mounted so scrolling away cannot discard in-progress edits or keyboard focus.
export function CodexAccountTableRows({ rows, ...rest }: Props) {
  if (rows.length <= 20) return rest.render(rows, rest.columns, rest.groupKey);
  const chunks = [];
  for (let start = batchSize; start < rows.length; start += batchSize) {
    chunks.push(<DeferredRows key={rows[start].id} rows={rows.slice(start, start + batchSize)} {...rest} />);
  }
  return <>{rest.render(rows.slice(0, batchSize), rest.columns, rest.groupKey)}{chunks}</>;
}

function DeferredRows({ rows, columns, groupKey, render }: Props) {
  const placeholder = useRef<HTMLTableRowElement>(null);
  const [ready, setReady] = useState(false);
  useEffect(() => {
    const element = placeholder.current;
    if (!element) return;
    const observer = new IntersectionObserver(entries => {
      if (entries.some(entry => entry.isIntersecting)) setReady(true);
    }, { root: element.closest('.main-wrapper'), rootMargin: '480px 0px' });
    observer.observe(element);
    return () => observer.disconnect();
  }, [ready]);
  if (ready) return render(rows, columns, groupKey);
  return <tr ref={placeholder} className="dock-account-placeholder">
    <td colSpan={3 + columns.length} style={{ height: rows.length * 76 }}>
      <button type="button" className="btn btn-secondary btn-sm" onClick={() => setReady(true)}>
        显示接下来的 {rows.length} 个账号
      </button>
    </td>
  </tr>;
}
