import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { CheckCircle2, CopyCheck, RefreshCw, RotateCcw, X } from 'lucide-react';
import { useEscCloseTopmost } from '../../hooks/useEscClose';
import { useModalFocusTrap } from '../../hooks/useModalFocusTrap';
import { useModalScrollLock } from '../../hooks/useModalScrollLock';
import {
  mergeCodexAccountDuplicates, previewCodexAccountMerge, restoreCodexAccountMerge, scanCodexAccountDuplicates,
  type CodexDuplicateGroup, type CodexDuplicateReport, type CodexMergePreview,
} from '../../services/codexService';
import type { CodexAccount } from '../../types/codex';
import { resolveCodexAccountDisplayName } from '../../utils/codexAccountDisplayName';
import { ModalErrorMessage, useModalErrorState } from '../ModalErrorMessage';
import './CodexAccountDuplicates.css';

type Props = {
  accounts: CodexAccount[];
  currentId?: string;
  maskAccountText: (value: string) => string;
  onChanged: () => Promise<void>;
  onClose: () => void;
};

type MergeChoice = { kind: 'merge'; keepId: string; accountIds: string[] };
type Confirmation =
  | (MergeChoice & { preview: CodexMergePreview })
  | { kind: 'restore'; backup: NonNullable<CodexDuplicateReport['backup']> };

const categories = [
  { kind: 'confirmed', title: '确认重复', hint: '选择每组中要保留的卡片。只有确认合并后，才会更改本机记录。' },
  { kind: 'suspected', title: '疑似重复', hint: '身份信息不足，暂时无法确认。请核对账号或重新授权后再检测。' },
  { kind: 'differentWorkspace', title: '不同工作区', hint: '同一邮箱下的不同工作区各自保留，无法合并。' },
] as const;

function localTime(seconds: number): string {
  return new Date(seconds * 1000).toLocaleString('zh-CN', { dateStyle: 'short', timeStyle: 'short', hour12: false });
}

function DuplicateGroup({
  group, byId, currentId, maskAccountText, keepId, onSelect, onConfirm,
}: Pick<Props, 'currentId' | 'maskAccountText'> & {
  group: CodexDuplicateGroup;
  byId: ReadonlyMap<string, CodexAccount>;
  keepId: string | null;
  onSelect: (id: string) => void;
  onConfirm: (action: MergeChoice) => void;
}) {
  const radioGroup = useId();
  const canMerge = group.kind === 'confirmed';
  const missingAccount = group.accountIds.some(id => !byId.has(id));
  const name = (account: CodexAccount) => maskAccountText(resolveCodexAccountDisplayName(account));
  const kept = keepId && byId.get(keepId);
  const recordLabel = (index: number, label: string) => `记录 ${index + 1} · ${label}`;
  return <section className="dock-duplicate-group">
    {group.accountIds.map((id, index) => {
      const account = byId.get(id);
      if (!account) return <p key={id} role="alert">记录 {index + 1} 已变化，请刷新账号列表后重新检测。</p>;
      const label = name(account);
      return <label key={id} className="dock-duplicate-row">
        {canMerge && <input type="radio" name={radioGroup} checked={keepId === id}
          aria-label={'保留' + recordLabel(index, label)} onChange={() => onSelect(id)} />}
        <span className="dock-duplicate-identity">
          <span>
            <strong>{recordLabel(index, label)}</strong>
            {id === currentId && <em>当前账号</em>}
            {canMerge && id === group.recommendedId && <em>推荐保留</em>}
            {account.requires_reauth && <em>需重新授权</em>}
          </span>
          <small>
            {account.email.includes('@') && maskAccountText(account.email) !== label &&
              <span>{maskAccountText(account.email)}</span>}
            {account.plan_type && <span>{account.plan_type}</span>}
            {account.token_updated_at && <span>登录更新于 {localTime(account.token_updated_at)}</span>}
            <span>添加于 {localTime(account.created_at)}</span>
            {!!account.tags?.length && <span>{account.tags.length} 个标签</span>}
          </small>
        </span>
      </label>;
    })}
    {canMerge && <div className="dock-duplicate-action">
      <span>{group.accountIds.length} 条记录将合并为 1 条</span>
      <button type="button" className="btn btn-secondary" disabled={!kept || missingAccount}
        onClick={() => kept && onConfirm({ kind: 'merge', accountIds: group.accountIds, keepId: kept.id })}>
        预览合并
      </button>
    </div>}
  </section>;
}

export function CodexAccountDuplicates({ accounts, currentId, maskAccountText, onChanged, onClose }: Props) {
  const dialog = useRef<HTMLDivElement>(null);
  const [report, setReport] = useState<CodexDuplicateReport>();
  const [active, setActive] = useState<(typeof categories)[number]>(categories[0]);
  const [choices, setChoices] = useState<Record<string, string>>({});
  const [confirmation, setConfirmation] = useState<Confirmation>();
  const [pending, setPending] = useState<'scan' | 'preview' | 'merge' | 'restore'>();
  const [notice, setNotice] = useState<string>();
  const error = useModalErrorState();
  const saving = pending === 'merge' || pending === 'restore';
  const byId = useMemo(() => new Map(accounts.map(account => [account.id, account])), [accounts]);

  useModalScrollLock(true);
  useModalFocusTrap(dialog, true);
  useEscCloseTopmost(true, () => {
    if (saving) return;
    if (confirmation) setConfirmation(undefined);
    else onClose();
  }, dialog);

  const scan = useCallback(async (mergeError?: string) => {
    setPending('scan');
    setChoices({});
    setNotice(undefined);
    error.clear();
    try {
      const next = await scanCodexAccountDuplicates();
      setReport(next);
      setActive(categories.find(entry => next.groups.some(group => entry.kind === group.kind)) ?? categories[0]);
      if (mergeError) error.report(mergeError);
    } catch (cause) {
      setReport(undefined);
      error.report(mergeError ? mergeError + '。重新检测失败，' + String(cause) : String(cause));
    } finally {
      setPending(undefined);
    }
  }, [error.clear, error.report]);
  useEffect(() => { void scan(); }, [scan]);

  const confirm = (action: Confirmation) => {
    error.clear();
    setNotice(undefined);
    setConfirmation(action);
    dialog.current?.focus();
  };
  const previewMerge = async (choice: MergeChoice) => {
    setPending('preview');
    error.clear();
    setNotice(undefined);
    try {
      const preview = await previewCodexAccountMerge(choice.keepId, choice.accountIds);
      confirm({ ...choice, preview });
    } catch (cause) {
      error.report(String(cause));
    } finally {
      setPending(undefined);
    }
  };
  const execute = async (action: Confirmation) => {
    setPending(action.kind);
    error.clear();
    try {
      const next = action.kind === 'merge'
        ? await mergeCodexAccountDuplicates(action.keepId, action.accountIds, action.preview.revision)
        : await restoreCodexAccountMerge(action.backup.id);
      setReport(next);
      setActive(categories[0]);
      setChoices({});
      setNotice(action.kind === 'merge' ? '账号合并成功，合并前的记录已备份。' : '已恢复上一次合并前的记录。');
      try {
        await onChanged();
      } catch (cause) {
        error.report('操作已完成，账号列表刷新失败。' + String(cause));
      }
    } catch (cause) {
      if (action.kind === 'merge') {
        setConfirmation(undefined);
        await scan(String(cause));
      } else error.report(String(cause));
    } finally {
      setConfirmation(undefined);
      setPending(undefined);
      dialog.current?.focus();
    }
  };

  const kept = confirmation?.kind === 'merge' && byId.get(confirmation.keepId);
  const category = active.kind;
  const groups = report?.groups.filter(group => group.kind === category);
  return createPortal(
    <div className="modal-overlay dock-duplicates-overlay">
      <div ref={dialog} className="modal dock-duplicates" role="dialog" aria-modal="true"
        aria-labelledby="dock-duplicates-title" aria-busy={!!pending} tabIndex={-1}>
        <div className="modal-header">
          <h2 id="dock-duplicates-title"><CopyCheck size={19} />重复检测</h2>
          <button type="button" className="btn btn-secondary icon-only" aria-label="关闭" disabled={saving} onClick={onClose}><X size={17} /></button>
        </div>
        <div className="modal-body">
          <ModalErrorMessage message={error.message} scrollKey={error.scrollKey} />
          {notice && <p role="status" className="dock-duplicate-notice"><CheckCircle2 size={15} />{notice}</p>}
          {confirmation ? <div className="dock-duplicate-confirm">
            {confirmation.kind === 'merge' ? <>
              <h3>确认将 {confirmation.accountIds.length} 条记录合并为 1 条？</h3>
              <p>保留「记录 {confirmation.accountIds.indexOf(confirmation.keepId) + 1}{kept && ' · ' + maskAccountText(resolveCodexAccountDisplayName(kept))}」的卡片和配置，并使用更可靠的登录信息。标签和备注会一起保留。</p>
              <dl className="dock-merge-impact">
                {(['groups', 'instances', 'tasks'] as const).map(key => <div key={key}>
                  <dt>{{ groups: '分组', instances: '实例', tasks: '唤醒任务' }[key]}</dt>
                  <dd>{confirmation.preview[key].map(name => maskAccountText(name)).join('、') || '无变更'}</dd>
                </div>)}
                <div><dt>API 服务</dt><dd>{confirmation.preview.serviceChanged
                  ? '更新账号绑定，涉及 ' + confirmation.preview.keyScopes + ' 个 Key 范围' : '无变更'}</dd></div>
                <div><dt>关联账号</dt><dd>{confirmation.preview.linkedAccounts} 个绑定需更新</dd></div>
                {confirmation.preview.currentReassigned && <div><dt>当前账号</dt><dd>改为指向保留的记录</dd></div>}
              </dl>
              <p>合并前会自动备份，可在这里逐次恢复。</p>
            </> : <>
              <h3>{report?.recoveryRequired ? '确认恢复合并前的备份？' : '确认恢复上一次合并？'}</h3>
              <p>将恢复 {localTime(confirmation.backup.createdAt)} 合并前的 {confirmation.backup.accountCount} 条记录及原有绑定。</p>
              <p>若账号、分组或绑定与后续修改冲突，恢复会停止，备份仍会保留。</p>
            </>}
          </div> : pending === 'preview' ? <p className="dock-duplicate-empty" role="status">正在核对合并影响…</p>
            : pending === 'scan' ? <p className="dock-duplicate-empty" role="status">正在检测本机账号…</p> : report && <>
            {report.recoveryRequired && <p role="alert" className="dock-duplicate-warning">
              上次合并未完成，请先恢复备份。恢复后会重新检测重复账号。
            </p>}
            {report.backup && <div className="dock-duplicate-backup">
              <span>最近备份 · {localTime(report.backup.createdAt)} · {report.backup.accountCount} 条记录</span>
              <button type="button" className={report.recoveryRequired ? 'btn btn-primary' : 'btn btn-secondary'}
                onClick={() => report.backup && confirm({ kind: 'restore', backup: report.backup })}>
                <RotateCcw size={14} />{report.recoveryRequired ? '恢复合并前备份' : '恢复上次合并'}
              </button>
            </div>}
            {!report.recoveryRequired && <div className="dock-duplicate-filters" role="group" aria-label="检测结果">
              {categories.map(entry => <button key={entry.kind} type="button" aria-pressed={category === entry.kind}
                onClick={() => setActive(entry)}>
                {entry.title} <b>{report.groups.filter(group => group.kind === entry.kind).length}</b>
              </button>)}
            </div>}
            {!report.recoveryRequired && (groups?.length ? <>
              <p>{active.hint}</p>
              {groups.map(group => {
                const key = group.accountIds.join(',');
                return <DuplicateGroup key={key} group={group} byId={byId}
                  keepId={choices[key] ?? group.recommendedId}
                  onSelect={id => setChoices(previous => ({ ...previous, [key]: id }))}
                  currentId={currentId} maskAccountText={maskAccountText} onConfirm={previewMerge} />;
              })}
            </> : <p className="dock-duplicate-empty">{category === 'confirmed' ? '没有需要合并的账号。' : category === 'suspected' ? '未发现疑似重复的账号。' : '未发现同邮箱的不同工作区。'}</p>)}
          </>}
        </div>
        <div className="modal-footer">
          {confirmation ? <>
            <button type="button" className="btn btn-secondary" disabled={saving} onClick={() => setConfirmation(undefined)}>取消</button>
            <button type="button" className="btn btn-primary" disabled={saving} onClick={() => void execute(confirmation)}>
              {saving ? '处理中…' : confirmation.kind === 'merge' ? '确认合并' : '确认恢复'}
            </button>
          </> : <>
            <button type="button" className="btn btn-secondary" disabled={!!pending} onClick={() => void scan()}>
              <RefreshCw size={14} className={pending ? 'loading-spinner' : ''} />重新检测
            </button>
            <button type="button" className="btn btn-primary" onClick={onClose}>完成</button>
          </>}
        </div>
      </div>
    </div>, document.body,
  );
}
