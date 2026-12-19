import { useMemo, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { CodexPoolImpact } from '../components/codex/CodexPoolImpact';
import { CodexPoolMaintenance, usePoolMaintenance } from '../components/codex/CodexPoolMaintenance';
import { poolActivity, poolPreviewKey } from '../components/codex/codexPoolInsightsModel';
import { resolveCodexAccountDisplayName } from '../utils/codexAccountDisplayName';
import type { CodexLocalAccessState } from '../types/codexLocalAccess';
import type { CodexAccount } from '../types/codex';
import type { AccountServiceView } from './useCodexAccountServiceView';
import type { useCodexAccountsLocalAccessController } from './useCodexAccountsLocalAccessController';
import { accountPoolAction } from './codexAccountServiceStatus';

type PauseAction = 'pause' | 'resume';
const labels = { pause: '暂停', resume: '恢复', move: '移入满载池', tryEarly: '提前试用' };

export type DefaultPoolActions = ReturnType<typeof useCodexAccountsLocalAccessController>['defaultPoolActions'];

interface Props {
  view: AccountServiceView;
  accounts: CodexAccount[];
  defaultPoolActions: DefaultPoolActions;
  mask: (text: string) => string;
  active: boolean;
  disabled: boolean;
  onClose?: () => void;
}

export function CodexAccountServiceActions({ view, accounts, defaultPoolActions, mask, active, disabled, onClose }: Props) {
  const single = !!onClose;
  const { state, selectedMembers, detailMembers, rows } = view;
  const members = single ? detailMembers : selectedMembers;
  const collection = state?.collection;
  const maintenance = usePoolMaintenance(view.reloadState);
  const [preview, setPreview] = useState<{ action: PauseAction; revision: string }>();
  const [saving, setSaving] = useState(false);
  const [failure, setFailure] = useState<string>();
  const targets = useMemo(() => {
    if (!members.length || !collection || !state) return;
    const reads = new Map(state.stats.accounts.map(item => [item.accountId, item.updatedAt]));
    const activity = poolActivity(collection, reads, state.stats.since, Date.now());
    const pause = new Map<string, string>();
    const resume = new Map<string, string>();
    for (const member of members) {
      const { pauseIds, resumeIds } = activity(member);
      const name = resolveCodexAccountDisplayName(member.account);
      for (const id of pauseIds) pause.set(id, name);
      for (const id of resumeIds) resume.set(id, name);
    }
    return { pause, resume };
  }, [members, collection, state]);
  if (!rows || !state) return null;
  const detailRow = single ? view.detailRow : undefined;
  const targetRows = detailRow ? new Map([[detailRow.accountId, detailRow]]) : rows;
  const canAdd = accounts.filter(account => !view.isServiceOnly(account.id) && defaultPoolActions.canAdd(account));
  const canRemove = accounts.filter(account => targetRows.get(account.id)?.defaultMember);
  const pending = saving || !!maintenance.pending || view.busy || defaultPoolActions.busy;
  const busy = disabled || pending || state.refreshingAccounts;
  const target = preview && targets?.[preview.action];
  const ids = target && [...target.keys()];
  const review = preview && collection && ids?.length && poolPreviewKey(collection, ids) === preview.revision ? preview.action : null;

  const confirm = async (action: PauseAction, accountIds: string[]) => {
    if (!collection) return;
    setSaving(true);
    setFailure(undefined);
    try {
      const next = await invoke<CodexLocalAccessState>('desk_pool_pause_members', {
        accountIds, paused: action === 'pause', expectedRevision: collection.chatgptPlanServiceRevision,
        expectedPoolRevision: collection.accountPoolRevision, expectedUpdatedAt: collection.updatedAt,
      });
      view.applyState(next);
      if (!single) view.clearSelection();
    } catch (error) {
      setFailure(mask(String(error)));
    } finally {
      setPreview(undefined);
      setSaving(false);
    }
  };

  const count = (size: number) => single && size === 1 ? '' : '（' + size + '）';
  return <div className="dock-service-batch" role="group" aria-label={single ? '账号调度操作' : '所选账号的 API 操作'}>
    {review && target && collection && ids ? <>
      <CodexPoolImpact collection={collection} ids={ids} action={review} names={[...target.values()]}
        modelIds={state.modelIds} mask={mask} />
      <button type="button" className="btn btn-secondary btn-sm" disabled={saving}
        onClick={() => setPreview(undefined)}>返回修改</button>
      <button type="button" className="btn btn-primary btn-sm" disabled={busy}
        onClick={() => void confirm(review, ids)}>确认{labels[review]}{count(ids.length)}</button>
    </> : <>
      {canAdd.length > 0 && <button type="button" className="btn btn-secondary btn-sm" disabled={busy}
        onClick={() => { onClose?.(); void defaultPoolActions.add(canAdd); }}>加入默认池{count(canAdd.length)}</button>}
      {collection && targets && (['pause', 'resume'] as const).map(action => {
        const affected = [...targets[action].keys()];
        return affected.length > 0 && <button key={action} type="button" className="btn btn-secondary btn-sm"
          disabled={busy} onClick={() => {
            setFailure(undefined);
            setPreview({ action, revision: poolPreviewKey(collection, affected) });
          }}>{labels[action]}调度{count(affected.length)}</button>;
      })}
      {(['move', 'tryEarly'] as const).map(action => {
        const eligible = single
          ? detailRow && accountPoolAction(detailRow) === action ? [detailRow] : []
          : view.actions?.[action];
        return eligible && eligible.length > 0 && <button type="button" key={action} className="btn btn-secondary btn-sm"
          disabled={busy} onClick={() => void view.update(action, eligible)}>{labels[action]}{count(eligible.length)}</button>;
      })}
      {canRemove.length > 0 && <button type="button" className="btn btn-secondary btn-sm" disabled={busy}
        onClick={() => void defaultPoolActions.remove(canRemove, targetRows, onClose)}>移出默认池{count(canRemove.length)}</button>}
      {!single && <CodexPoolMaintenance rows={members} displaying={active} maintenance={maintenance}
        maskAccountText={mask} busy={disabled || saving || view.busy || defaultPoolActions.busy || state.refreshingAccounts} />}
    </>}
    {failure && <span className="dock-service-failure" role="alert">{failure}</span>}
  </div>;
}
