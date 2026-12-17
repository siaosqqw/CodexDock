import { GatewayPulse } from './GatewayPulse';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { buildCodexAccountPresentation } from '../presentation/platformAccountPresentation';
import { refreshFloatingQuota } from './quotaRefresh';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { TauriEvent } from '@tauri-apps/api/event';
import { invoke } from '@tauri-apps/api/core';
import { ArrowUpRight, ChevronLeft, ChevronRight, Contrast, Maximize2, Minimize2, Pin, Star, Undo2, X } from 'lucide-react';
import { BootReadyMarker } from '../components/BootReadyMarker';
import { useCodexAccountStore } from '../stores/useCodexAccountStore';
import { isCodexChatgptPlanAccount } from '../types/codex';
import { subscribeTauriEvent } from '../utils/tauriEventListener';
import { useFloatingCardAppearance } from '../hooks/useFloatingCardAppearance';
import { FLOATING_CARD_WIDTH, floatingCardTargetHeight, measureFloatingCardContentHeight, nextFloatingCardOpacity } from '../utils/floatingCardAppearance';
import { useCodexQuotaSync } from '../hooks/useCodexQuotaSync';
import { ACCOUNTS_CHANGED_EVENT, CURRENT_ACCOUNT_CHANGED_EVENT } from '../utils/accountSyncEvents';
import { isCodexLaunchCancelled } from '../utils/codexLaunchCancellation';
import { accountLabel, canQuickSwitch, recommendAccount, switchQuickAccount } from './quickAccount';
import { QuickQuota } from './QuickQuota';
import {
  getFloatingCardContext, hideCurrentFloatingCardWindow, hideFloatingCardWindow,
  resizeCurrentFloatingCardWindow, saveFloatingCardPosition, setCurrentFloatingCardWindowAlwaysOnTop, setFloatingCardAlwaysOnTop,
  showMainWindowAndNavigate, type FloatingCardInstanceContext,
} from '../services/floatingCardService';

export default function FloatingCard({ label }: { label: string }) {
  useCodexQuotaSync();
  const { t } = useTranslation();
  const accounts = useCodexAccountStore(state => state.accounts).filter(account => !isCodexChatgptPlanAccount(account));
  const current = useCodexAccountStore(state => state.currentAccount);
  const storeError = useCodexAccountStore(state => state.error);
  const [context, setContext] = useState<FloatingCardInstanceContext | null>(null);
  const [selectedId, setSelectedId] = useState<string>();
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [refreshError, setRefreshError] = useState<string>();
  const [pinned, setPinned] = useState(false);
  const [confirmClose, setConfirmClose] = useState(true);
  const [closing, setClosing] = useState(false);
  const appearance = useFloatingCardAppearance();
  const shell = useRef<HTMLElement>(null);
  const primary = label === 'floating-card';
  const currentId = primary ? current?.id : context?.boundAccountId;
  const recommended = recommendAccount(accounts, currentId);
  const account = accounts.find(item => item.id === selectedId)
    ?? accounts.find(item => item.id === currentId) ?? accounts[0];
  const viewingCurrent = account && account.id === currentId;
  const target = primary ? 'default' : context;
  const presentation = account && buildCodexAccountPresentation(account, t);
  const selectedAccountId = account?.id;
  useEffect(() => {
    setRefreshError(undefined);
    if (!selectedAccountId || closing || busy) return;
    let disposed = false;
    let running = false;
    const refresh = async () => {
      if (running || document.hidden) return;
      running = true;
      try {
        if (!await getCurrentWindow().isVisible() || disposed) return;
        const latest = useCodexAccountStore.getState().accounts.find(item => item.id === selectedAccountId);
        if (latest) await refreshFloatingQuota(latest);
        if (!disposed) setRefreshError(undefined);
      } catch (failure) {
        if (!disposed) setRefreshError(String(failure));
      } finally {
        running = false;
      }
    };
    const timer = window.setInterval(refresh, 60_000);
    return () => { disposed = true; window.clearInterval(timer); };
  }, [selectedAccountId, closing, busy]);
  const failure = error || storeError || appearance.error || refreshError;
  useLayoutEffect(() => {
    if (appearance.busy || !shell.current) return;
    const element = shell.current;
    const resize = () => {
      const height = floatingCardTargetHeight(appearance.minimal, measureFloatingCardContentHeight(element), closing);
      if (Math.abs(window.innerHeight - height) > 2 || Math.abs(window.innerWidth - FLOATING_CARD_WIDTH) > 2) {
        void resizeCurrentFloatingCardWindow(height).catch(reason => setError(String(reason)));
      }
    };
    const observer = new ResizeObserver(resize);
    for (const child of element.children) observer.observe(child);
    window.addEventListener('resize', resize);
    return () => { observer.disconnect(); window.removeEventListener('resize', resize); };
  }, [appearance.minimal, appearance.busy, closing, account?.id, failure]);
  const run = async (operation: () => Promise<unknown>) => {
    setBusy(true);
    setError(undefined);
    try { await operation(); }
    catch (failure) { if (!isCodexLaunchCancelled(failure)) setError(String(failure)); }
    finally { setBusy(false); }
  };

  useEffect(() => {
    let disposed = false;
    const currentWindow = getCurrentWindow();
    const reload = () => {
      const store = useCodexAccountStore.getState();
      void store.fetchAccounts();
      void store.fetchCurrentAccount();
      if (!primary) {
        void getFloatingCardContext(label)
          .then(value => { if (!disposed) setContext(value); })
          .catch(failure => { if (!disposed) setError(String(failure)); });
      }
    };
    reload();
    void Promise.all([
      currentWindow.isAlwaysOnTop(),
      invoke<{ floating_card_confirm_on_close: boolean }>('get_general_config'),
    ]).then(([pin, config]) => {
      if (disposed) return;
      setPinned(pin);
      setConfirmClose(config.floating_card_confirm_on_close);
    }).catch(failure => { if (!disposed) setError(String(failure)); });
    const stops = [
      subscribeTauriEvent('floating-card:context-changed', reload),
      subscribeTauriEvent(CURRENT_ACCOUNT_CHANGED_EVENT, () => { setSelectedId(undefined); reload(); }),
      subscribeTauriEvent(ACCOUNTS_CHANGED_EVENT, reload),
      subscribeTauriEvent(TauriEvent.WINDOW_FOCUS, reload, { target: label }),
    ];
    if (primary) {
      stops.push(subscribeTauriEvent<{ x: number; y: number }>(TauriEvent.WINDOW_MOVED, ({ payload }) => {
        void saveFloatingCardPosition(payload.x, payload.y).catch(failure => setError(String(failure)));
      }, { target: label }));
    }
    return () => { disposed = true; stops.forEach(stop => stop()); };
  }, [primary, label]);

  const hide = () => run(async () => {
    if (primary) await hideFloatingCardWindow();
    else await hideCurrentFloatingCardWindow();
    setClosing(false);
  });
  const select = (id?: string) => {
    setError(undefined);
    setSelectedId(id);
  };
  const turn = (step: number) => select(accounts[(accounts.indexOf(account) + step + accounts.length) % accounts.length].id);
  const switchAccount = () => run(async () => {
    if (!target) throw new Error('无法读取实例信息，请重新打开悬浮窗。');
    const next = await switchQuickAccount(account, target);
    if (next) setContext(next);
  });
  return <main ref={shell} className={appearance.minimal ? 'desk-float desk-float-mini' : 'desk-float'}
    style={{ backgroundColor: `color-mix(in srgb, var(--desk-paper) ${appearance.backgroundOpacity * 100}%, transparent)` }}>
    <BootReadyMarker />
    <header data-tauri-drag-region>
      <b data-tauri-drag-region>{context?.instanceName ?? 'CodexDock'}</b>
      <button disabled={appearance.busy} title={appearance.minimal ? '展开' : '精简显示'}
        onClick={() => appearance.update({ minimal: !appearance.minimal })}>
        {appearance.minimal ? <Maximize2 /> : <Minimize2 />}
      </button>
      <button disabled={appearance.busy} title={`背景不透明度 ${Math.round(appearance.backgroundOpacity * 100)}%`}
        onClick={() => appearance.update({ backgroundOpacity: nextFloatingCardOpacity(appearance.backgroundOpacity) })}>
        <Contrast />
      </button>
      <button title="置顶" aria-pressed={pinned} disabled={busy} onClick={() => run(async () => {
        if (primary) await setFloatingCardAlwaysOnTop(!pinned);
        else await setCurrentFloatingCardWindowAlwaysOnTop(!pinned);
        setPinned(!pinned);
      })}><Pin /></button>
      <button title="隐藏悬浮窗" onClick={() => confirmClose ? setClosing(true) : hide()}><X /></button>
    </header>
    {closing ? <><p>隐藏这个悬浮窗？</p><footer><button onClick={() => setClosing(false)}>取消</button><button onClick={hide}>隐藏</button></footer></>
      : <>
        <div className="desk-float-account">
          {accounts.length > 1 && <button title="上一个账号" disabled={busy} onClick={() => turn(-1)}><ChevronLeft /></button>}
          <strong>{appearance.minimal && account && !viewingCurrent ? '预览 · ' : ''}{account ? accountLabel(account) : '暂无绑定账号'}</strong>
          {accounts.length > 1 && <button title="下一个账号" disabled={busy} onClick={() => turn(1)}><ChevronRight /></button>}
        </div>
        {account && !appearance.minimal && <div className="desk-float-choice">
          <span>{[presentation.planLabel, presentation.cycleText].filter(Boolean).join(' · ')}</span>
          <small>{accounts.indexOf(account) + 1} / {accounts.length}</small>
        </div>}
        {account && !appearance.minimal && <div className="desk-float-choice">
          <span>{viewingCurrent ? '当前账号' : recommended?.id === account.id ? '推荐账号' : '账号预览'}</span>
          {viewingCurrent && recommended && <button disabled={busy} onClick={() => select(recommended.id)}><Star />查看推荐</button>}
          {!viewingCurrent && accounts.some(item => item.id === currentId) && <button disabled={busy} onClick={() => select()}><Undo2 />回到当前</button>}
        </div>}
        {account && <QuickQuota key={account.id} account={account} minimal={appearance.minimal} />}
        {primary && !appearance.minimal && <GatewayPulse onOpen={() => run(() => showMainWindowAndNavigate('codex-api-service'))} />}
        {!appearance.minimal && <footer>
          {account && !viewingCurrent && canQuickSwitch(account) &&
            <button disabled={busy || !target} className="desk-switch" onClick={switchAccount}>{busy ? '切换中…' : '切换到此账号'}</button>}
          <button onClick={() => run(() => showMainWindowAndNavigate('codex'))}>管理账号 <ArrowUpRight /></button>
        </footer>}
      </>}
    {failure && <p className="desk-error" role="alert">{failure}</p>}
  </main>;
}
