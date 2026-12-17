import { useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { FolderPlus, LogOut, X } from 'lucide-react';
import {
  canEditPriority, planPriorityEdit, planTagEdit, saveTagEdit, splitBatchTags, type AccountEditRow,
} from '../components/codex/codexAccountBatchEditModel';
import { useEscCloseTopmost } from '../hooks/useEscClose';
import { useModalFocusTrap } from '../hooks/useModalFocusTrap';
import { useModalScrollLock } from '../hooks/useModalScrollLock';
import { setCodexLocalAccessApiKeyAccountPriority } from '../services/codexLocalAccessService';
import { useCodexAccountStore } from '../stores/useCodexAccountStore';
import type { CodexAccount } from '../types/codex';
import type { CodexLocalAccessCollection, CodexLocalAccessState } from '../types/codexLocalAccess';
import { emitAccountsChanged } from '../utils/accountSyncEvents';
import { resolveCodexAccountDisplayName } from '../utils/codexAccountDisplayName';
import './CodexAccountViewOptions.css';
import './CodexAccountBatchEdit.css';

interface Props {
  selected: ReadonlySet<string>;
  members: ReadonlyMap<string, CodexAccount>;
  collection: CodexLocalAccessCollection | null;
  mask: (value: string) => string;
  privacy: boolean;
  onAddToGroup: () => void;
  onRemoveFromGroup?: () => void;
  onServiceChanged: (state: CodexLocalAccessState) => void;
  onClose: () => void;
}

const tabs = ['标签', '分组', 'API 优先级'] as const;

export function CodexAccountBatchEdit({
  selected, members, collection, mask, privacy, onAddToGroup, onRemoveFromGroup, onServiceChanged, onClose,
}: Props) {
  const dialog = useRef<HTMLDivElement>(null);
  const [tab, setTab] = useState<typeof tabs[number]>('标签');
  const [input, setInput] = useState('');
  const [remove, setRemove] = useState(false);
  const [keyId, setKeyId] = useState('');
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<AccountEditRow[]>();
  const [error, setError] = useState<string>();
  useModalFocusTrap(dialog, true);
  useModalScrollLock(true);
  useEscCloseTopmost(true, () => { if (!busy) onClose(); }, dialog);

  const ids = useMemo(() => Array.from(selected), [selected]);
  const tags = splitBatchTags(input);
  const existing = useMemo(() => [...new Set(ids.flatMap(id => members.get(id)?.tags ?? []))], [ids, members]);
  const keys = collection?.apiKeys.filter(key => canEditPriority(key, collection)) ?? [];
  const key = keys.find(item => item.id === keyId);
  const tagging = tab === '标签';
  const invalid = tagging && tags.some(tag => tag.length > 20);
  const plan = tagging ? planTagEdit(ids, members, tags, remove) : key ? planPriorityEdit(ids, key, remove) : [];
  const pending = plan.filter(row => row.status === '待更新');
  const failed = result?.filter(row => row.status === '写入失败').length ?? 0;
  const updated = result?.filter(row => row.status === '已更新').length ?? 0;
  const action = tagging ? (remove ? '移除标签' : '添加标签') : (remove ? '取消置顶' : '置顶账号');

  function resetResult() {
    setResult(undefined);
    setError(undefined);
  }

  async function apply() {
    setBusy(true);
    resetResult();
    try {
      if (tagging) {
        const store = useCodexAccountStore.getState();
        const previous = new Map(result?.map(row => [row.id, row]));
        const retryPlan = result ? plan.map(row => {
          const prior = previous.get(row.id);
          return prior && prior.status !== '写入失败' ? prior : row;
        }) : plan;
        const rows = await saveTagEdit(retryPlan, (id, next) => store.updateAccountTags(id, next, { deferRefresh: true }));
        setResult(rows);
        if (rows.some(row => row.status === '已更新' && previous.get(row.id)?.status !== '已更新')) {
          await emitAccountsChanged({ platformId: 'codex', reason: 'tags' });
          try {
            await store.fetchAccounts({ throwOnError: true });
          } catch {
            setError('标签已写入，但账号列表刷新失败。请刷新后再编辑。');
          }
        }
      } else if (key) {
        const state = await setCodexLocalAccessApiKeyAccountPriority(key.id, pending.map(row => row.id), !remove);
        onServiceChanged(state);
        setResult(plan.map(row => row.status === '待更新' ? { ...row, status: '已更新' } : row));
      }
    } catch (reason) {
      setError('优先级调整失败，请检查 Key 范围后重试。' + mask(String(reason)));
    } finally {
      setBusy(false);
    }
  }

  return createPortal(<div className="modal-overlay dock-view-overlay">
    <div ref={dialog} role="dialog" aria-modal="true" aria-labelledby="batch-edit-title" tabIndex={-1}
      className="modal dock-view-options dock-batch-edit">
      <header><h2 id="batch-edit-title">批量编辑 · 已选 {ids.length} 个账号</h2>
        <button type="button" className="btn btn-icon" disabled={busy} aria-label="关闭" onClick={onClose}><X size={17} /></button>
      </header>
      <div className="modal-body">
        <div className="dock-batch-tabs">
          {tabs.map(name => <button type="button" key={name} aria-pressed={name === tab} disabled={busy}
            onClick={() => { setTab(name); setRemove(false); resetResult(); }}>{name}</button>)}
        </div>
        {tab === '分组' ? <>
          <p>{onRemoveFromGroup ? '可将所选账号移到其他分组，或仅移出当前分组。' : '将所选账号添加到已有分组。'}</p>
          <button type="button" className="btn btn-secondary" onClick={() => { onClose(); onAddToGroup(); }}>
            <FolderPlus size={15} />{onRemoveFromGroup ? '移动至分组' : '添加至分组'}
          </button>
          {onRemoveFromGroup && <button type="button" className="btn btn-secondary"
            onClick={() => { onClose(); onRemoveFromGroup(); }}><LogOut size={15} />移出当前分组</button>}
        </> : <>
          <div className="dock-batch-mode">
            {[false, true].map(value => <label key={String(value)}>
              <input type="radio" name="batch-mode" checked={remove === value} disabled={busy}
                onChange={() => { setRemove(value); resetResult(); }} />
              {tagging ? (value ? '移除标签' : '添加标签') : (value ? '取消置顶' : '置顶账号')}
            </label>)}
          </div>
          {tagging ? <>
            <input type="text" aria-label="批量标签" value={input} placeholder="用逗号分隔多个标签" disabled={busy}
              onChange={event => { setInput(event.target.value); resetResult(); }} />
            <p>保留其他标签。每个标签最多 20 字，添加后超过 10 个标签的账号会跳过。</p>
            {remove && !privacy && existing.length > 0 && <div className="dock-batch-tags">
              {existing.map(tag => {
                const normalized = tag.trim().toLowerCase();
                const checked = tags.includes(normalized);
                return <button type="button" key={tag} aria-pressed={checked} disabled={busy}
                  onClick={() => {
                    setInput((checked ? tags.filter(item => item !== normalized) : [...tags, normalized]).join('，'));
                    resetResult();
                  }}>{mask(tag)}</button>;
              })}
            </div>}
          </> : <>
            <select aria-label="选择 API Key" disabled={busy || !keys.length} value={key?.id ?? ''}
              onChange={event => { setKeyId(event.target.value); resetResult(); }}>
              <option value="">请选择自定义账号池的 Key</option>
              {keys.map((item, i) => <option key={item.id} value={item.id}>{i + 1} · {mask(item.label)}</option>)}
            </select>
            <p>{keys.length ? '只调整当前 Key 已授权的账号，按选择顺序置顶。其他账号的相对顺序保持不变。'
              : '没有可编辑的 Key。继承账号池或绑定固定来源的 Key 不支持批量置顶。'}</p>
          </>}
          {invalid && <p role="alert">单个标签不能超过 20 字。</p>}
          {error && <p role="alert">{error}</p>}
          {result ? <p role="status">已更新 {updated} · 失败 {failed} · 跳过 {result.length - updated - failed}</p>
            : plan.length > 0 && !invalid && <p role="status">将更新 {pending.length} · 跳过 {plan.length - pending.length}</p>}
          <div className="dock-batch-results">
            {(result ?? plan).map(({ id, status }) => {
              const account = members.get(id);
              return <div key={id} className="dock-view-line">
                <span>{account ? mask(resolveCodexAccountDisplayName(account)) : '已移除账号'}</span>
                <strong data-failed={status === '写入失败'}>{status}</strong>
              </div>;
            })}
          </div>
        </>}
      </div>
      <footer>
        <button type="button" className="btn btn-secondary" disabled={busy} onClick={onClose}>{result ? '完成' : '取消'}</button>
        {tab !== '分组' && <button type="button" className="btn btn-primary"
          disabled={busy || invalid || !pending.length || (result !== undefined && (!failed || !!error))}
          onClick={() => void apply()}>{busy ? '正在更新…' : failed ? '重试失败项' : '确认' + action}</button>}
      </footer>
    </div>
  </div>, document.body);
}
