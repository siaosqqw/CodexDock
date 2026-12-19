import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { ArrowDown, ArrowUp, CornerDownLeft, Search, X } from 'lucide-react';
import { topModal } from '../../hooks/modalStack';
import { useEscCloseTopmost } from '../../hooks/useEscClose';
import { useModalFocusTrap } from '../../hooks/useModalFocusTrap';
import type { CodexSessionRecord } from '../../types/codex';
import { readSessionIndex, useSessionJump } from './codexSessionNavigation';
import { indexSessionLocations, searchSessionLocations, sessionInstanceLabel, type SessionMatch } from './codexSessionSearch';
import './CodexSessionQuickSearch.css';

type SearchData =
  | { status: 'loading' }
  | { status: 'error'; message: string }
  | { status: 'ready'; sessions: CodexSessionRecord[] };

const resultPageSize = 30;
const timeFormat = new Intl.DateTimeFormat('zh-CN', {
  year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false,
});

export function CodexSessionQuickSearch({ onNavigate }: { onNavigate: () => void }) {
  const [open, setOpen] = useState(false);
  useEffect(() => {
    const shortcut = (event: KeyboardEvent) => {
      if (!(event.metaKey || event.ctrlKey) || event.shiftKey || event.altKey ||
          event.key.toLowerCase() !== 'k' || event.isComposing || event.defaultPrevented) return;
      if (topModal(window) || Array.from(document.querySelectorAll('.modal-overlay, [aria-modal="true"]'))
        .some(element => element.getClientRects().length > 0)) return;
      event.preventDefault();
      setOpen(true);
    };
    window.addEventListener('keydown', shortcut);
    return () => window.removeEventListener('keydown', shortcut);
  }, []);
  return <>
    <button type="button" title="搜索会话（⌘ / Ctrl + K）" aria-label="搜索会话" aria-keyshortcuts="Meta+K Control+K"
      aria-haspopup="dialog" onClick={() => setOpen(true)}><Search /></button>
    {open && createPortal(<QuickSearchDialog onClose={() => setOpen(false)} onNavigate={onNavigate} />, document.body)}
  </>;
}

function QuickSearchDialog({ onClose, onNavigate }: { onClose: () => void; onNavigate: () => void }) {
  const dialog = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const optionsId = useId();
  const [query, setQuery] = useState('');
  const [choice, setChoice] = useState(0);
  const [limit, setLimit] = useState(resultPageSize);
  const [data, setData] = useState<SearchData>({ status: 'loading' });
  useModalFocusTrap(dialog, true);
  useEscCloseTopmost(true, onClose, dialog);
  useEffect(() => { input.current?.focus(); }, []);
  useEffect(() => {
    if (data.status !== 'loading') return;
    let disposed = false;
    void readSessionIndex().then(sessions => {
      if (!disposed) setData({ status: 'ready', sessions });
    }, error => {
      if (!disposed) setData({ status: 'error', message: String(error) });
    });
    return () => { disposed = true; };
  }, [data.status]);

  const index = useMemo(() => data.status === 'ready' ? indexSessionLocations(data.sessions) : [], [data]);
  const results = useMemo(() => searchSessionLocations(index, query), [index, query]);
  useEffect(() => {
    list.current?.children[choice]?.scrollIntoView({ block: 'nearest' });
  }, [choice, results]);
  const locate = ({ sessionId, location }: SessionMatch) => {
    if (data.status !== 'ready') return;
    onClose();
    onNavigate();
    useSessionJump.setState({ sessions: data.sessions, target: { sessionId, instanceId: location.instanceId, cwd: location.cwd } }, true);
  };
  return <div className="modal-overlay dock-session-overlay" onMouseDown={event => {
    if (event.target === event.currentTarget) onClose();
  }}>
    <div ref={dialog} role="dialog" aria-modal="true" aria-label="搜索会话" tabIndex={-1} className="dock-session-search">
      <div className="dock-session-search__field">
        <Search size={19} />
        <input ref={input} role="combobox" aria-label="搜索全部会话" aria-autocomplete="list" aria-expanded={results.length > 0}
          aria-controls={optionsId} aria-activedescendant={results.length ? optionsId + '-' + choice : undefined}
          placeholder="搜索标题、项目、目录、实例或 ID" value={query}
          onChange={event => {
            setQuery(event.target.value);
            setChoice(0);
            setLimit(resultPageSize);
            if (list.current) list.current.scrollTop = 0;
          }}
          onKeyDown={event => {
            if (event.nativeEvent.isComposing || event.keyCode === 229 || !results.length) return;
            if (event.key === 'Enter') {
              event.preventDefault();
              locate(results[choice]);
            } else if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
              event.preventDefault();
              const next = Math.min(results.length - 1, Math.max(0, choice + (event.key === 'ArrowUp' ? -1 : 1)));
              setChoice(next);
              if (next >= limit) setLimit(limit + resultPageSize);
            }
          }} />
        <button type="button" aria-label="关闭搜索" onClick={onClose}><X size={17} /></button>
      </div>
      {data.status === 'loading' && <p role="status">正在读取各实例的会话索引…</p>}
      {data.status === 'error' && <p role="alert">{data.message} <button type="button" className="btn btn-secondary"
        onClick={() => { input.current?.focus(); setData({ status: 'loading' }); }}>重新读取</button></p>}
      {data.status === 'ready' && !results.length && <p role="status">{index.length
        ? '没有匹配的会话，试试更短的关键词。' : '各实例中还没有会话记录。'}</p>}
      {results.length > 0 && <div className="dock-session-search__summary" role="status">
        <span>{query.trim() ? '搜索结果' : '最近会话'}</span><span>共 {results.length} 条，按实例分别显示</span>
      </div>}
      <div ref={list} id={optionsId} role="listbox" aria-label="会话位置" className="dock-session-search__items">
        {results.slice(0, limit).map((hit, i) => {
          const { location, sessionId } = hit;
          return <div key={i} id={optionsId + '-' + i} role="option" aria-selected={i === choice}
            className="dock-session-search__item" onClick={() => locate(hit)}
            onMouseDown={event => event.preventDefault()}>
            <div>
              <strong title={location.title}>{location.title || '未命名会话'}</strong>
              <span className="dock-session-search__instance" title={location.instanceId}>{sessionInstanceLabel(location)}</span>
            </div>
            <div>
              <span title={location.cwd}>{location.projectName && location.projectName + ' · '}{location.cwd}</span>
              {location.updatedAt !== null && <time>{timeFormat.format(location.updatedAt * 1000)}</time>}
            </div>
            <code>{sessionId}</code>
          </div>;
        })}
      </div>
      {results.length > limit && <button className="dock-session-search__more" type="button"
        onClick={() => { setChoice(limit); setLimit(limit + resultPageSize); input.current?.focus(); }}>显示更多</button>}
      <div className="dock-session-search__footer">
        <span><ArrowUp /><ArrowDown /> 选择</span>
        <span><CornerDownLeft /> 在会话管理中定位</span>
        <span>Esc 关闭</span>
      </div>
    </div>
  </div>;
}
