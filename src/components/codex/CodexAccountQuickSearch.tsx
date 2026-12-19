import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { ArrowDown, ArrowUp, CornerDownLeft, UserRoundSearch, X } from 'lucide-react';
import { create } from 'zustand';
import { canQuickSwitch } from '../../desk/quickAccount';
import { topModal } from '../../hooks/modalStack';
import { useEscCloseTopmost } from '../../hooks/useEscClose';
import { useModalFocusTrap } from '../../hooks/useModalFocusTrap';
import { useModalScrollLock } from '../../hooks/useModalScrollLock';
import { useCodexAccountStore } from '../../stores/useCodexAccountStore';
import { getCodexPlanBadgePresentation, isCodexChatgptPlanAccount, type CodexAccount } from '../../types/codex';
import { resolveCodexAccountDisplayName } from '../../utils/codexAccountDisplayName';
import { isPrivacyModeEnabledByDefault, maskSensitiveValue } from '../../utils/privacy';
import './CodexSessionQuickSearch.css';

// The account page can still be loading when the user chooses a search result.
export const useAccountJump = create<string | null>(() => null);
export const canPreviewAccount = (account: CodexAccount) => !isCodexChatgptPlanAccount(account) && canQuickSwitch(account);

export function CodexAccountQuickSearch({ onNavigate }: { onNavigate: () => void }) {
  const [open, setOpen] = useState(false);
  useEffect(() => {
    function shortcut(event: KeyboardEvent) {
      if (!(event.metaKey || event.ctrlKey) || !event.shiftKey || event.altKey || event.key.toLowerCase() !== 'k' ||
          event.isComposing || event.defaultPrevented || event.repeat) return;
      if (event.target instanceof HTMLElement && (event.target.isContentEditable || event.target.matches('input, textarea, select'))) return;
      if (topModal(window) || Array.from(document.querySelectorAll('.modal-overlay, [aria-modal="true"]'))
        .some(element => element.getClientRects().length > 0)) return;
      event.preventDefault();
      setOpen(true);
    }
    window.addEventListener('keydown', shortcut);
    return () => window.removeEventListener('keydown', shortcut);
  }, []);

  return <>
    <button type="button" aria-label="搜索账号" aria-keyshortcuts="Meta+Shift+K Control+Shift+K"
      title="搜索账号（⌘ / Ctrl + Shift + K）" aria-haspopup="dialog" onClick={() => setOpen(true)}>
      <UserRoundSearch />
    </button>
    {open && createPortal(<AccountSearchDialog onClose={() => setOpen(false)} onSelect={id => {
      setOpen(false);
      onNavigate();
      useAccountJump.setState(id, true);
    }} />, document.body)}
  </>;
}

const pageSize = 30;

function AccountSearchDialog({ onClose, onSelect }: { onClose: () => void; onSelect: (id: string) => void }) {
  const dialog = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const listId = useId();
  const [query, setQuery] = useState('');
  const [choice, setChoice] = useState(0);
  const [limit, setLimit] = useState(pageSize);
  const [privacy] = useState(isPrivacyModeEnabledByDefault);
  const accounts = useCodexAccountStore(state => state.accounts);
  const current = useCodexAccountStore(state => state.currentAccount?.id);
  const loaded = useCodexAccountStore(state => state.accountsLoaded);
  const error = useCodexAccountStore(state => state.error);
  useModalFocusTrap(dialog, true);
  useEscCloseTopmost(true, onClose, dialog);
  useModalScrollLock(true);
  useEffect(() => {
    input.current?.focus();
    const store = useCodexAccountStore.getState();
    if (!store.loading && !store.accountsLoaded) void store.fetchAccounts();
  }, []);
  const index = useMemo(() => accounts.filter(canPreviewAccount).map(account => {
    const name = resolveCodexAccountDisplayName(account);
    const tags = account.tags?.join(' · ');
    return {
      id: account.id,
      text: [name, account.email, account.account_name, tags].join(' ').toLowerCase(),
      name: maskSensitiveValue(name, privacy),
      tags: privacy ? undefined : tags,
      plan: getCodexPlanBadgePresentation(account).label,
    };
  }), [accounts, privacy]);
  const results = useMemo(() => {
    const search = query.trim().toLowerCase();
    return search ? index.filter(row => row.text.includes(search)) : index;
  }, [index, query]);
  const active = Math.min(choice, results.length - 1);
  useEffect(() => {
    list.current?.children[active]?.scrollIntoView({ block: 'nearest' });
  }, [active, results]);

  return <div className="modal-overlay dock-session-overlay" onMouseDown={event => {
    if (event.target === event.currentTarget) onClose();
  }}>
    <div ref={dialog} role="dialog" aria-modal="true" aria-label="搜索账号" tabIndex={-1} className="dock-session-search">
      <div className="dock-session-search__field">
        <UserRoundSearch size={19} />
        <input ref={input} role="combobox" aria-label="搜索可切换账号" aria-autocomplete="list" aria-controls={listId}
          aria-expanded={results.length > 0} aria-activedescendant={active >= 0 ? listId + '-' + active : undefined}
          placeholder="搜索账号名称、邮箱或标签" value={query} onChange={event => {
            setQuery(event.target.value);
            setChoice(0);
            setLimit(pageSize);
            if (list.current) list.current.scrollTop = 0;
          }} onKeyDown={event => {
            if (event.nativeEvent.isComposing || event.keyCode === 229 || active < 0) return;
            if (event.key === 'Enter' && !event.repeat) {
              event.preventDefault();
              onSelect(results[active].id);
            } else if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
              event.preventDefault();
              const next = Math.min(results.length - 1, Math.max(0, active + (event.key === 'ArrowUp' ? -1 : 1)));
              setChoice(next);
              if (next >= limit) setLimit(limit + pageSize);
            }
          }} />
        <button type="button" aria-label="关闭搜索" onClick={onClose}><X size={17} /></button>
      </div>
      {!loaded && (error ? <p role="alert">读取账号失败。 <button type="button" className="btn btn-secondary"
        onClick={() => void useCodexAccountStore.getState().fetchAccounts()}>重试</button></p> : <p role="status">正在读取账号…</p>)}
      {loaded && (results.length ? <div className="dock-session-search__summary" role="status">
        <span>可切换账号 · {results.length}</span><span>确认后才会切换</span>
      </div> : <p role="status">{index.length ? '没有匹配的账号。' : '暂无可切换的账号。'}</p>)}
      <div id={listId} ref={list} role="listbox" aria-label="可切换账号" className="dock-session-search__items">
        {results.slice(0, limit).map((item, i) => <div key={item.id} role="option" id={listId + '-' + i}
          className="dock-session-search__item" aria-selected={i === active} onMouseDown={event => event.preventDefault()}
          onClick={() => onSelect(item.id)}>
          <div><strong>{item.name}</strong><span className="dock-session-search__instance">
            {item.id === current && '当前 · '}{item.plan}
          </span></div>
          {item.tags && <div><span>{item.tags}</span></div>}
        </div>)}
      </div>
      {results.length > limit && <button type="button" className="dock-session-search__more"
        onClick={() => { setChoice(limit); setLimit(limit + pageSize); input.current?.focus(); }}>显示更多</button>}
      <div className="dock-session-search__footer">
        <span><ArrowUp /><ArrowDown /> 选择</span><span><CornerDownLeft /> 查看切换确认</span><span>Esc 关闭</span>
      </div>
    </div>
  </div>;
}
