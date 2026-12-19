import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { History } from 'lucide-react';
import { CodexPoolAccountConcurrency } from '../components/codex/CodexPoolAccountConcurrency';
import { CodexPoolMemberSpeed } from '../components/codex/CodexPoolMemberSpeed';
import { CodexPoolQuotaFloor } from '../components/codex/CodexPoolQuotaFloor';
import { PoolMemberHealth, PoolMemberPerformance } from '../components/codex/CodexOverloadPool';
import { formatLatencyMs, type AccountRecoveryResult } from '../components/codex/codexLocalAccessModalModel';
import { poolAuthorizationHint, type OverloadMember } from '../components/codex/codexOverloadPoolModel';
import { endpointRecoveryAction } from '../components/codex/codexRecoveryEligibility';
import { openServiceLogs } from '../desk/accountNavigation';
import { useCodexStatsRangeSelection } from '../hooks/useCodexStatsRangeSelection';
import { useDurableUiSetting } from '../hooks/useDurableUiSetting';
import {
  recoverCodexLocalAccessAccounts, updateCodexLocalAccessAccountConcurrencyLimit,
  updateCodexLocalAccessAccountQuotaFloor, updateCodexLocalAccessAccountSpeed,
} from '../services/codexLocalAccessService';
import { isCodexAgentIdentityAccount, isCodexApiKeyAccount, isCodexChatgptPlanAccount, isCodexWebSessionAccount } from '../types/codex';
import type { CodexLocalAccessState } from '../types/codexLocalAccess';
import { getCodexServiceAccountDisplay } from '../utils/chatgptPlanOverview';
import { resolveCodexAccountDisplayName } from '../utils/codexAccountDisplayName';
import { requestCodexOpenAddAccount } from '../utils/codexAddAccountRequest';
import { CODEX_API_STATS_RANGE_STORAGE_KEY } from '../utils/codexStatsRangePreference';
import { listenSafely } from '../utils/tauriEventListener';
import { useCodexOverloadCounts } from './CodexOverloadHistory';
import './CodexAccountRouting.css';

interface Props {
  members: OverloadMember[];
  state: CodexLocalAccessState | null;
  applyState: (state: CodexLocalAccessState) => void;
  mask: (value: string) => string;
  onClose: () => void;
}

const rangeLabels = { daily: '今日', rolling7d: '近 7 天', weekly: '本周', monthly: '本月' };
const imageStatus = { available: '可用', unavailable: '不可用', disabled: '已停用', unknown: '未检测' };
const formatTime = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'short', timeStyle: 'medium', hourCycle: 'h23' }).format;

type Recovery = { id: string; status: 'pending' | 'complete' } | { id: string; status: 'error'; message: string };

export function CodexAccountRouting({ members, state, applyState, onClose, mask }: Props) {
  const { t } = useTranslation();
  const [saving, setSaving] = useState(false);
  const [recovery, setRecovery] = useState<Recovery>();
  const stopRecovery = useRef<(() => void) | undefined>(undefined);
  useEffect(() => () => stopRecovery.current?.(), []);
  const collection = state?.collection;
  const visible = !!collection && members.length > 0;
  const { range, key } = useCodexStatsRangeSelection(useDurableUiSetting(CODEX_API_STATS_RANGE_STORAGE_KEY), visible);
  const overload = useCodexOverloadCounts(range.startAt, range.endAt, visible);
  if (!state || !collection || !members.length) return null;
  const busy = saving || recovery?.status === 'pending' || state.refreshingAccounts || state.preparing;

  async function save(update: Promise<CodexLocalAccessState>) {
    setSaving(true);
    try {
      applyState(await update);
    } finally {
      setSaving(false);
    }
  }

  async function recover(id: string) {
    setRecovery({ id, status: 'pending' });
    // The command only acknowledges scheduling. Register before invoking so a fast
    // native completion cannot be lost or reported as a successful reset on error.
    let disposed = false;
    stopRecovery.current = () => { disposed = true; };
    try {
      const stop = await listenSafely<AccountRecoveryResult>('codex-local-access-recovery-result', ({ payload }) => {
        if (!payload.accountIds.includes(id)) return;
        stop();
        const error = payload.errors[id];
        setRecovery(error ? { id, status: 'error', message: error === 'CODEX_ACCOUNT_NOT_FOUND'
          ? t('codex.modelConfig.errors.accountMissing') : error } : { id, status: 'complete' });
      });
      if (disposed) return stop();
      stopRecovery.current = stop;
      applyState(await recoverCodexLocalAccessAccounts([id]));
    } catch (error) {
      stopRecovery.current();
      setRecovery({ id, status: 'error', message: String(error).replace(/^Error:\s*/, '') });
    }
  }

  function reauthorize(targetAccountId: string) {
    onClose();
    requestCodexOpenAddAccount({ targetAccountId, tab: 'oauth' });
  }

  return <section className="dock-account-routing">
    <h3>调度详情</h3>
    {members.map(row => {
      const { account } = row;
      const { id } = account;
      const { health, bound, auth, duplicate } = row.channels[0];
      const label = mask(resolveCodexAccountDisplayName(getCodexServiceAccountDisplay(account)));
      const member = collection.accountIds.includes(id);
      const supportsSpeed = member && !isCodexApiKeyAccount(account) && !isCodexAgentIdentityAccount(account)
        && !isCodexWebSessionAccount(account) && !isCodexChatgptPlanAccount(account);
      const excluded = collection.accountModelRules.find(rule => rule.accountId === id)?.excludedModels;
      const action = endpointRecoveryAction(row, state.recoverySuppressedAccountIds, state.accountPoolHealth);
      const hint = action === 'reauthorize' && !auth && poolAuthorizationHint(account, bound);
      return <div key={id} className="dock-routing-channel">
        {members.length > 1 && <strong>{bound ? '官方授权' : 'Codex'} · {label}</strong>}
        {row.origin && members.length > 1 && <small>{[...row.origin].join('、')}</small>}
        <PoolMemberHealth row={row} busy={busy} formatTime={formatTime} onReauthorize={reauthorize} />
        {action === 'reauthorize' && !auth && (hint ? <small>{hint}</small> :
          <button type="button" className="btn btn-secondary btn-sm" disabled={busy}
            onClick={() => reauthorize(id)}>重新授权</button>)}
        {action === 'reset' && <div className="dock-overload-row">
          <button type="button" className="btn btn-secondary btn-sm" disabled={busy}
            onClick={() => void recover(id)}>重置失败冷却</button>
          <small>仅重置调度失败状态，满载池规则不变。</small>
        </div>}
        {recovery?.id === id && (recovery.status === 'error'
          ? <span role="alert">重置失败 · {mask(recovery.message)}</span>
          : <span role="status">{recovery.status === 'pending' ? '正在重置并核验账号…' : '已重置失败冷却'}</span>)}
        <PoolMemberPerformance row={row} formatLatencyMs={formatLatencyMs} />
        <div className="dock-routing-meta">
          {health && <span>连续失败 {health.consecutiveFailures} 次</span>}
          <span>{bound ? t('chatgptPlan.imagePolicyLocked') : '图片' + imageStatus[health?.imageGenerationStatus ?? 'unknown']}</span>
          {!!account.api_model_mappings?.length && <span>映射 {account.api_model_mappings.length} 个模型</span>}
          {!!excluded?.length && <span title={excluded.join('、')}>禁用 {excluded.length} 个模型</span>}
        </div>
        <div className="dock-overload-row">
          <small title={t('codex.overload.countHint')}>
            {overload.error ? '满载次数读取失败' : overload.counts ? '满载 ' + (overload.counts[id] ?? 0) + ' 次' : '正在读取满载次数…'}
            {' · '}{key === 'custom' ? range.startInput + ' 至 ' + range.endInput : rangeLabels[key]}
          </small>
          <button type="button" className="btn btn-secondary btn-sm"
            onClick={() => { onClose(); openServiceLogs(id, label); }}><History size={13} />查看记录</button>
        </div>
        {supportsSpeed && !bound && <CodexPoolQuotaFloor disabled={busy} value={collection.accountQuotaFloors?.[id]}
          shared={duplicate} onSave={value => save(updateCodexLocalAccessAccountQuotaFloor(id, value))} />}
        {supportsSpeed && <CodexPoolMemberSpeed disabled={busy} value={collection.accountSpeeds?.[id]}
          onSave={value => save(updateCodexLocalAccessAccountSpeed(id, value))} />}
        {member && <CodexPoolAccountConcurrency disabled={busy} value={collection.accountConcurrencyLimits?.[id] ?? null}
          shared={duplicate} onSave={value => save(updateCodexLocalAccessAccountConcurrencyLimit(id, value))} />}
      </div>;
    })}
  </section>;
}
