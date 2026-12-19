import { useEffect, useRef, useState, type ReactNode } from 'react';

const pageSize = 24;

// Grow in place so an open menu, unsaved edit or focused control survives scrolling.
// The caller still owns the entire selection and drag order.
export function CodexAccountBatches<T>({ items, render }: {
  items: T[];
  render: (items: T[]) => ReactNode;
}) {
  const [limit, setLimit] = useState(pageSize);
  const more = useRef<HTMLButtonElement>(null);
  const remaining = items.length - limit;
  useEffect(() => {
    const target = more.current;
    if (!target) return;
    const observer = new IntersectionObserver(entries => {
      if (entries.some(entry => entry.isIntersecting)) {
        observer.disconnect();
        setLimit(current => current + pageSize);
      }
    }, { root: target.closest('.main-wrapper'), rootMargin: '480px 0px' });
    observer.observe(target);
    return () => observer.disconnect();
  }, [remaining]);
  return <>{render(remaining > 0 ? items.slice(0, limit) : items)}
    {remaining > 0 && <button type="button" ref={more} className="btn btn-secondary btn-sm"
      style={{ gridColumn: '1 / -1', justifySelf: 'center' }} onClick={() => setLimit(limit + pageSize)}>
      显示接下来的 {Math.min(remaining, pageSize)} 个账号
    </button>}
  </>;
}
