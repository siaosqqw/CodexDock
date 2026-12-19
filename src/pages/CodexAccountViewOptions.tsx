import { useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { ArrowDown, ArrowUp, Bookmark, Trash2, X } from 'lucide-react';
import { useEscCloseTopmost } from '../hooks/useEscClose';
import { useModalFocusTrap } from '../hooks/useModalFocusTrap';
import { useModalScrollLock } from '../hooks/useModalScrollLock';
import {
  accountColumns, canApplyAccountFilter, decodeAccountView, defaultAccountView,
  moveAccountColumn, viewSettingsKey, type AccountColumn, type AccountFilters, type AccountViewSettings,
} from './codexAccountViewSettings';
import './CodexAccountViewOptions.css';

function load() {
  try {
    return { view: decodeAccountView(localStorage.getItem(viewSettingsKey)), error: null };
  } catch {
    return { view: defaultAccountView, error: '无法读取本机视图设置，当前使用默认列。保存新设置会覆盖原记录。' };
  }
}

export function useAccountViewSettings() {
  const [state, setState] = useState(load);
  function save(view: AccountViewSettings) {
    try {
      localStorage.setItem(viewSettingsKey, JSON.stringify(view));
      setState({ view, error: null });
      return true;
    } catch {
      setState({ ...state, error: '本机视图设置未能保存，请检查存储空间或权限。' });
      return false;
    }
  }
  return { ...state, save };
}

type Props = {
  settings: ReturnType<typeof useAccountViewSettings>;
  labels: Record<AccountColumn, string>;
  current: AccountFilters;
  groups: { id: string }[];
  serviceReady: boolean;
  onApply: (filter: AccountFilters) => void;
  mask: (text: string) => string;
};

export function CodexAccountViewOptions({ settings, labels, current, groups, serviceReady, onApply, mask }: Props) {
  const [open, setOpen] = useState(false);
  const [name, setName] = useState('');
  const [notice, setNotice] = useState<string>();
  const dialog = useRef<HTMLDivElement>(null);
  const { view, error, save } = settings;
  const { columns, saved } = view;
  function close() {
    setOpen(false);
    setName('');
    setNotice(undefined);
  }
  useModalScrollLock(open);
  useModalFocusTrap(dialog, open);
  useEscCloseTopmost(open, close, dialog);

  function saveFilters() {
    const title = name.trim();
    if (saved.some(item => item.name === title)) {
      setNotice('已有同名筛选，请更换名称。');
      return;
    }
    if (save({ ...view, saved: [...saved, { ...current, name: title }] })) {
      setName('');
      setNotice('筛选已保存。');
    }
  }

  function apply(filter: AccountFilters) {
    const reason = canApplyAccountFilter(filter, new Set(groups.map(group => group.id)), serviceReady);
    if (reason) {
      setNotice(reason);
      return;
    }
    onApply(filter);
    close();
  }

  const setColumns = (next: AccountColumn[]) => save({ ...view, columns: next });
  return <>
    <button type="button" className="btn btn-secondary icon-only" title="常用筛选与列表列设置"
      aria-label="常用筛选与列表列设置" aria-haspopup="dialog" onClick={() => setOpen(true)}>
      <Bookmark size={16} />
    </button>
    {open && createPortal(<div className="modal-overlay dock-view-overlay">
      <div ref={dialog} className="modal dock-view-options" role="dialog" aria-modal="true"
        aria-labelledby="dock-view-title" tabIndex={-1}>
        <header><h2 id="dock-view-title">常用筛选与列表列设置</h2>
          <button type="button" className="btn btn-icon" aria-label="关闭" onClick={close}><X size={17} /></button>
        </header>
        <div className="modal-body">
          {error && <p role="alert">{error}</p>}
          <h3>常用筛选</h3>
          <p>在本机保存当前套餐、标签、分组和 API 状态。应用时会清空临时搜索和选中项。</p>
          <form onSubmit={event => { event.preventDefault(); saveFilters(); }}>
            <input type="text" placeholder="为当前筛选命名" aria-label="筛选名称" maxLength={40}
              value={name} onChange={event => { setName(event.target.value); setNotice(undefined); }} />
            <button type="submit" disabled={!name.trim()} className="btn btn-primary btn-sm">保存筛选</button>
          </form>
          {notice && !error && <p role="status">{notice}</p>}
          {saved.map(item => <div key={item.name} className="dock-view-line">
            <span>{mask(item.name)}</span>
            <button type="button" className="btn btn-secondary btn-sm" onClick={() => apply(item)}>应用</button>
            <button type="button" className="btn btn-icon" aria-label={'删除筛选 ' + mask(item.name)}
              onClick={() => {
                if (save({ ...view, saved: saved.filter(other => other.name !== item.name) })) setNotice('已删除筛选。');
              }}><Trash2 size={14} /></button>
          </div>)}
          <div className="dock-view-section">
            <h3>列表显示列</h3>
            <button type="button" className="btn btn-secondary btn-sm" onClick={() => setColumns([...accountColumns])}>恢复默认列</button>
          </div>
          <p>勾选显示，按箭头调整顺序。选择、账号和操作列固定。</p>
          {[...columns, ...accountColumns.filter(column => !columns.includes(column))].map((column, index) =>
            <div key={column} className="dock-view-line">
              <label><input type="checkbox" checked={columns.includes(column)}
                onChange={event => setColumns(event.target.checked
                  ? [...columns, column] : columns.filter(key => key !== column))} />{labels[column]}</label>
              <button type="button" className="btn btn-icon" aria-label={'上移' + labels[column]}
                disabled={index === 0 || index >= columns.length} onClick={() => setColumns(moveAccountColumn(columns, index, -1))}>
                <ArrowUp size={15} /></button>
              <button type="button" className="btn btn-icon" aria-label={'下移' + labels[column]}
                disabled={index >= columns.length - 1} onClick={() => setColumns(moveAccountColumn(columns, index, 1))}>
                <ArrowDown size={15} /></button>
            </div>)}
        </div>
        <footer><button type="button" className="btn btn-primary btn-sm" onClick={close}>完成</button></footer>
      </div>
    </div>, document.body)}
  </>;
}
