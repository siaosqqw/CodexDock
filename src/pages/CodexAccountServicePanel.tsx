import { useRef, useState, type ReactNode } from 'react';
import { CodexAccountBatches } from '../components/codex/CodexAccountBatches';
import { Countdown } from '../components/codex/CodexOverloadPool';
import { CodexSpeedControl } from '../components/codex/CodexSpeedControl';
import { CodexAccountProxyCard } from '../components/codex/CodexAccountProxyCard';
import { createPortal } from 'react-dom';
import { ArrowLeft, ChevronRight, X } from 'lucide-react';
import { useModalFocusTrap } from '../hooks/useModalFocusTrap';
import { useEscCloseTopmost } from '../hooks/useEscClose';
import { useModalScrollLock } from '../hooks/useModalScrollLock';
import type { CodexAccount } from '../types/codex';
import type { UnifiedAccountPresentation } from '../presentation/platformAccountPresentation';
import { useTranslation } from 'react-i18next';
import { quotaWindowLabel } from '../components/codex/CodexQuotaMiniRows';
import type { CodexOverloadPoolEntry } from '../types/codexLocalAccess';
import type { AccountServiceView } from './useCodexAccountServiceView';
import { defaultPoolFilters, type DefaultPoolFilter } from '../components/codex/codexOverloadPoolModel';
import { CodexAccountRouting } from './CodexAccountRouting';
import { CodexAccountServiceActions, type DefaultPoolActions } from './CodexAccountServiceActions';
import {
  serviceStatusLabels, type AccountServiceRow, type ServiceFilter,
} from './codexAccountServiceStatus';
import './CodexAccountServicePanel.css';

const filters: ServiceFilter[] = ['all', 'available', 'cooling', 'pending', 'paused', 'limited', 'joined', 'stopped', 'outside'];
const poolLabels: Record<DefaultPoolFilter, string> = {
  all: '不限状态', ready: '可用', cooling: '满载', pending: '待验证', attention: '需处理', paused: '已暂停', unavailable: '受限',
};
const reasons: Record<CodexOverloadPoolEntry['reason'], string> = {
  manual: '手动移入', overload: '上游满载', rateLimit: '429 限流', modelCapacity: '模型拥堵', trialFailed: '试用失败',
};
const pendingHint = '冷却已结束。下一条可切换的请求会试用获准的账号，成功后恢复。';
const formatTime = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'short', timeStyle: 'medium', hourCycle: 'h23' }).format;

interface Props {
  view: AccountServiceView;
  active: boolean;
  mask: (text: string) => string;
  presentation: (account: CodexAccount) => UnifiedAccountPresentation;
  renderDetails: (account: CodexAccount) => ReactNode;
  switching: boolean;
  disabled: boolean;
  selected: ReadonlySet<string>;
  defaultPoolActions: DefaultPoolActions;
  onPoolFilter: (filter: DefaultPoolFilter | null) => void;
  onFilter: (filter: ServiceFilter) => void;
}

export function CodexAccountServicePanel(props: Props) {
  const { view, active, onFilter, onPoolFilter } = props;
  const { detail, counts, total, filter, poolFilter, poolCounts } = view;
  const showPending = (poolFilter ?? filter) === 'pending' && (poolCounts?.pending ?? counts.get('pending') ?? 0) > 0;
  const selected = props.selected.size ? view.filteredAccounts.filter(account => props.selected.has(account.id)) : [];
  return <>
    <div className="dock-service-filters" role="group" aria-label="按 API 状态筛选">
      <div className="dock-service-scope" role="group" aria-label="账号范围">
        <button type="button" aria-pressed={poolFilter === null} onClick={() => onPoolFilter(null)}>全部账号</button>
        <button type="button" aria-pressed={poolFilter !== null} disabled={!view.rows}
          onClick={() => onPoolFilter('all')}>默认池</button>
      </div>
      {!view.rows ? <span>暂未获取服务状态</span> : poolFilter !== null && poolCounts
        ? defaultPoolFilters.map(value => {
          const count = poolCounts[value];
          if (value !== 'all' && !count && value !== poolFilter) return null;
          return <button type="button" key={value} data-status={value} aria-pressed={value === poolFilter}
            title={value === 'pending' ? pendingHint : value === 'attention' ? '需人工处理的授权或调度问题，可能同时属于其他状态' : undefined}
            onClick={() => onPoolFilter(value)}>{poolLabels[value]} <span>{count}</span></button>;
        })
        : filters.map(value => {
          const count = value === 'all' ? total : counts.get(value) ?? 0;
          if (value !== 'all' && !count && value !== filter) return null;
          return <button type="button" key={value} data-status={value} aria-pressed={value === filter}
            title={value === 'pending' ? pendingHint : undefined}
            onClick={() => onFilter(value)}>
            {value === 'all' ? '不限状态' : serviceStatusLabels[value]} <span>{count}</span>
          </button>;
        })}
      {showPending && view.state ? <span className="dock-smart-hint">
        {view.state.running ? '可切换的请求会自动验证账号，成功后恢复。没有可用账号时，会在重试上限内依次试用。'
          : 'API 服务已停止，启动后将用真实请求验证。'}
      </span> : view.smart && <span className="dock-smart-hint">优先可用账号，再按剩余额度排序</span>}
      {view.fromService && <button type="button" className="dock-service-return" onClick={view.backToService}>
        <ArrowLeft size={14} aria-hidden />返回 API 服务
      </button>}
      {view.error && !detail && <span className="dock-service-failure" role="alert">{view.error}</span>}
    </div>
    {selected.length > 0 && <CodexAccountServiceActions {...props} accounts={selected} />}
    {view.serviceOnlyAccounts.length > 0 && <div className="dock-service-only" aria-label="仅 API 服务">
      <CodexAccountBatches items={view.serviceOnlyAccounts} render={items => items.map(account => {
        const row = view.rows!.get(account.id)!;
        const label = row.entry?.testing && row.status === 'pending' ? '验证中' : row.reason ?? serviceStatusLabels[row.status];
        return <button key={account.id} type="button" aria-haspopup="dialog" onClick={() => view.showDetail(account.id)}>
          <small>仅 API 服务</small>
          <strong>{props.mask(props.presentation(account).displayName)}</strong>
          <span data-status={row.status}>{label}</span>
          <ChevronRight size={14} aria-hidden />
        </button>;
      })} />
    </div>}
    {active && detail && <AccountDetails {...props} key={detail.id} account={detail} row={view.detailRow} />}
  </>;
}

function AccountDetails(props: Props & { account: CodexAccount; row?: AccountServiceRow }) {
  const { account, row, view, mask, presentation, renderDetails, switching } = props;
  const dialog = useRef<HTMLDivElement>(null);
  const [speedError, setSpeedError] = useState<string | null>(null);
  const close = () => view.showDetail(null);
  useModalFocusTrap(dialog, true);
  useEscCloseTopmost(true, close, dialog);
  useModalScrollLock(true);

  const { t } = useTranslation();
  const { displayName, planLabel, quotaItems } = presentation(account);
  const windows = quotaItems.filter(item => item.key === 'primary' || item.key === 'secondary');
  const entry = row?.entry;
  const serviceOnly = view.isServiceOnly(account.id);

  return createPortal(
    <div className="dock-account-shade" onClick={event => { if (event.target === event.currentTarget) close(); }}>
      <div className="dock-account-drawer" ref={dialog} role="dialog" aria-modal="true" aria-label="账号详情" tabIndex={-1}>
        <header><h2>账号详情</h2>
          <button type="button" className="btn btn-icon" aria-label="关闭账号详情" onClick={close}><X size={18} /></button>
        </header>
        <div className="dock-drawer-identity">
          <strong>{mask(displayName)}</strong>
          {planLabel && <span>{planLabel}</span>}
        </div>
        <section>
          <h3>{serviceOnly ? '仅 API 服务' : 'API 服务'}</h3>
          {serviceOnly && <p>这条服务记录没有对应的本机账号，可在这里查看或调整调度。</p>}
          <dl>
            <dt>调度状态</dt><dd data-status={row?.status}>
              {row ? (row.status === 'pending' && entry?.testing ? '验证中' : row.reason ?? serviceStatusLabels[row.status]) : '暂未获取'}
            </dd>
            {row && row.scopes.length > 0 && <><dt>服务范围</dt><dd>{row.scopes.join('、')}</dd></>}
            {row?.lastSuccess != null && <><dt>最近成功</dt><dd>{formatTime(row.lastSuccess)}</dd></>}
            {row?.lastFailure != null && <><dt>最近失败</dt><dd>{formatTime(row.lastFailure)}
              {row.lastFailureStatus != null && ' · HTTP ' + row.lastFailureStatus}</dd></>}
          </dl>
          {row?.status === 'paused' && <p>{row.endpoints.some(id => view.state?.collection?.manualPausedAccountIds?.includes(id))
            ? '已手动暂停，原有授权和调度设置保留。' : '因授权保护暂停，请先核对授权。'}</p>}
          {row?.status === 'outside' && <p>未加入 API 服务。{props.defaultPoolActions.canAdd(account)
            ? '加入默认池后，继承默认池的 Key 可使用此账号。' : '当前账号暂不支持加入默认池。'}</p>}
          {row && !row.defaultMember && row.scopes.length > 0 && <p>未加入默认池，仍有独立授权。</p>}
          {view.error && <p className="dock-service-failure" role="alert">{view.error}</p>}
          {row && <CodexAccountServiceActions {...props} accounts={[account]} onClose={close} />}
        </section>
        {entry && <section>
          <h3>满载池</h3>
          <dl>
            <dt>移入原因</dt><dd>{entry.trialTimedOut ? '验证超时' : reasons[entry.reason]}</dd>
            {entry.model && <><dt>触发模型</dt><dd>{entry.model}</dd></>}
            <dt>移入时间</dt><dd>{formatTime(entry.enteredAt)}</dd>
            <dt>最早试用</dt><dd>{formatTime(entry.retryAt)}</dd>
            {row?.status === 'cooling' && <><dt>剩余冷却</dt><dd><Countdown until={entry.retryAt} visible={props.active} /></dd></>}
          </dl>
          {row?.forcedUntil && <p>上游要求等待至 {formatTime(row.forcedUntil)}，暂时无法提前试用。</p>}
          <p>{row?.status === 'limited' ? '满载冷却已结束。解除当前限制后，账号才能参与真实请求验证。'
            : row?.status === 'paused' ? '恢复调度后，账号仍需通过真实请求验证。'
            : entry.testing ? '正在用一条真实请求验证，成功后自动恢复。验证期间该账号不接其他请求。'
            : '冷却结束后，每个账号只接一条符合条件的真实请求验证，成功后自动恢复，不做后台探测。没有可用账号时，可切换的请求会在重试上限内依次试用待验证账号。生图和改图优先用健康账号。'}</p>
        </section>}
        {view.relatedAccounts.length > 0 && <section className="dock-account-aliases">
          <h3>同一账号的其他记录</h3>
          {view.relatedAccounts.map(item => <button key={item.id} type="button" onClick={() => view.showDetail(item.id)}>
            <span>{mask(presentation(item).displayName)}</span><ChevronRight size={14} aria-hidden />
          </button>)}
        </section>}
        <CodexAccountRouting members={view.detailMembers} state={view.state} applyState={view.applyState}
          mask={mask} onClose={close} />
        <section>
          <h3>剩余额度</h3>
          {windows.length ? windows.map(item => <div key={item.key} className="dock-drawer-window">
            <span>{quotaWindowLabel(item, t, 'list')}</span><strong>{item.valueText}</strong>
            {item.showProgress !== false && <progress max={100} value={item.progressPercent ?? item.percentage}
              aria-label={quotaWindowLabel(item, t, 'list')} />}
            {item.resetText && <small>{item.resetText} 重置</small>}
          </div>) : <p>暂无额度窗口数据</p>}
        </section>
        {!serviceOnly && <>
          {renderDetails(account)}
          <section className="dock-account-preferences">
            <h3>启动偏好</h3>
            <CodexSpeedControl scope="account" account={account} disabled={switching} onError={setSpeedError} />
            {speedError && <p className="dock-service-failure" role="alert">{speedError}</p>}
            <CodexAccountProxyCard account={account} placement="summary" />
            <CodexAccountProxyCard account={account} placement="detailed" />
          </section>
        </>}
      </div>
    </div>, document.body,
  );
}
