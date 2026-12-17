import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { ChevronLeft, CircleHelp, Download, PanelLeftClose, PanelLeftOpen } from 'lucide-react';
import { CodexAccountQuickSearch } from './components/codex/CodexAccountQuickSearch';
import { CodexSessionQuickSearch } from './components/codex/CodexSessionQuickSearch';
import { BootReadyMarker } from './components/BootReadyMarker';
import { GlobalModal } from './components/GlobalModal';
import { CodexSwitchProgressModal } from './components/CodexSwitchProgressModal';
import { CodexCliDaemonNotice } from './components/CodexCliDaemonNotice';
import { CodexInstanceLaunchProgressModal } from './components/CodexInstanceLaunchProgressModal';
import { CodexPathRecoveryDialog } from './components/codex/CodexPathRecoveryDialog';
import { CodexWakeupConfirmation } from './components/CodexWakeupConfirmation';
import { WakeupFailureAlert } from './components/WakeupFailureAlert';
import { WindowsOperationDialog } from './components/WindowsOperationDialog';
import { ClientInitializationStatus } from './components/ClientInitializationStatus';
import { LinuxWindowTitlebar } from './components/layout/LinuxWindowTitlebar';
import { CloseConfirmDialog } from './components/CloseConfirmDialog';
import type { DeskSettingsTab } from './components/DeskSettings';
import type { LogViewerMode } from './components/LogViewerModal';
import { isMainWindowNavigablePage, type Page } from './types/navigation';
import { useMainWindowNavigation } from './hooks/useMainWindowNavigation';
import { useAutoRefresh } from './hooks/useAutoRefresh';
import { useCodexQuotaSync } from './hooks/useCodexQuotaSync';
import { useGlobalModal } from './hooks/useGlobalModal';
import { CODEX_SUITE_ENSURE_MOUNTED_EVENT } from './utils/codexAddAccountRequest';
import { subscribeTauriEvent } from './utils/tauriEventListener';
import { openProxyManagement } from './utils/proxyManagementNavigation';
import { showFloatingCardWindow } from './services/floatingCardService';
import { useDeskExternalImport } from './desk/useDeskExternalImport';
import { useDeskAppearance, useDeskRuntime } from './desk/useDeskRuntime';
import { checkForUpdate, useUpdateCheck } from './desk/onlineUpdate';
import { subscribeDeskSettings } from './desk/settingsNavigation';
import { accountSections, deskPage, deskSection, instanceSections, navigationGroups, navigationTitle, restoreAccountTab, type CodexTab, type DeskLink, type DeskPage } from './desk/navigation';
import { DeskTools } from './desk/DeskTools';
import { enterDeskPage } from './desk/accountNavigation';
import { version } from '../package.json';
import './App.css';
import './desk/desk.css';

const QuotaPlanning = lazy(() => import('./desk/QuotaPlanning'));
const AccountSuite = lazy(() => import('./pages/CodexAccountsPage').then(module => ({ default: module.CodexAccountsPage })));
const ApiService = lazy(() => import('./pages/CodexApiServicePage'));
const ClientExtensions = lazy(() => import('./pages/ClientExtensionsPage'));
const ProxyManagement = lazy(() => import('./pages/ProxyManagementPage'));
const TwoFactorAuth = lazy(() => import('./pages/TwoFactorAuthPage').then(module => ({ default: module.TwoFactorAuthPage })));
const DeskSettings = lazy(() => import('./components/DeskSettings').then(module => ({ default: module.DeskSettings })));
const FloatingCard = lazy(() => import('./desk/FloatingCard'));
const LogViewer = lazy(() => import('./components/LogViewerModal').then(module => ({ default: module.LogViewerModal })));
const loading = <div className="loading-state" role="status">正在加载…</div>;

function MainApp() {
  const [page, setPage] = useState<DeskPage>(() => deskPage(localStorage.getItem('agtools.active_page')));
  const [accountTab, setAccountTab] = useState<CodexTab>(() => restoreAccountTab(
    localStorage.getItem('agtools.active_page'), localStorage.getItem('codexdock.lastTab'),
  ));
  useEffect(() => { localStorage.setItem('agtools.active_page', page); }, [page]);
  useEffect(() => {
    if (page === 'codex') localStorage.setItem('codexdock.lastTab', accountTab);
  }, [page, accountTab]);
  const [accountsMounted, setAccountsMounted] = useState(false);
  const [apiMounted, setApiMounted] = useState(false);
  const [trayVisible, setTrayVisible] = useState<boolean | null>(null);
  const [logMode, setLogMode] = useState<LogViewerMode>('closed');
  const [collapsed, setCollapsed] = useState(() => window.innerWidth < 1020);
  const { showModal } = useGlobalModal();
  const main = useRef<HTMLDivElement>(null);
  const linux = /^linux/i.test(navigator.platform);
  const goToTab = useCallback((tab: CodexTab) => {
    setAccountTab(tab);
    setPage('codex');
  }, []);
  const navigatePage = useCallback((target: Page) => {
    if (target === 'codex-instances' || target === 'instances') goToTab('instances');
    else if (target === 'wakeup') goToTab('wakeup');
    else if (deskPage(target) === 'codex') goToTab('overview');
    else setPage(deskPage(target));
  }, [goToTab]);
  const applyStartup = useCallback((target?: string) => {
    if (target && (isMainWindowNavigablePage(target) || target === 'instances' || target === 'wakeup' || target === '2fa')) {
      navigatePage(target);
    }
  }, [navigatePage]);
  const navigate = useMainWindowNavigation(navigatePage, applyStartup);
  const openAccounts = useCallback(() => navigate('codex'), [navigate]);
  const [settingsTab, setSettingsTab] = useState<DeskSettingsTab>('通用与数据');
  const [showImport, setShowImport] = useState(false);
  const openSettings = useCallback((tab: DeskSettingsTab) => {
    setShowImport(tab === '通用与数据');
    setSettingsTab(tab);
    navigate('settings');
  }, [navigate]);
  useEffect(() => subscribeDeskSettings(openSettings), [openSettings]);
  const openQuotaSettings = useCallback(() => openSettings('账号与额度'), [openSettings]);
  const newVersion = useUpdateCheck(state => state.status === 'available' ? state.version : undefined);
  useEffect(() => {
    const timer = window.setTimeout(() => void checkForUpdate(true), 5000);
    return () => window.clearTimeout(timer);
  }, []);
  useDeskRuntime(page, openAccounts, openQuotaSettings);
  useDeskExternalImport(openAccounts);
  useAutoRefresh();
  useCodexQuotaSync();

  const select = (target: DeskLink) => {
    switch (target) {
      case 'overview': case 'providers': case 'quota-history': case 'wakeup': case 'instances': case 'sessions':
        navigate('codex');
        goToTab(target);
        break;
      case 'proxy-management':
        openProxyManagement({ platform: 'codex', section: 'resources' });
        break;
      default:
        navigate(target);
    }
  };
  useEffect(() => {
    if (page !== 'settings') setShowImport(false);
    if (page === 'codex') setAccountsMounted(true);
    if (page === 'codex-api-service') setApiMounted(true);
  }, [page]);
  useEffect(() => {
    const onNavigate = (event: Event) => navigate((event as CustomEvent<Page>).detail);
    const onEnsure = () => setAccountsMounted(true);
    window.addEventListener('app-request-navigate', onNavigate);
    window.addEventListener(CODEX_SUITE_ENSURE_MOUNTED_EVENT, onEnsure);
    const stop = subscribeTauriEvent<boolean>('window:close_requested', event => setTrayVisible(event.payload));
    return () => {
      stop();
      window.removeEventListener('app-request-navigate', onNavigate);
      window.removeEventListener(CODEX_SUITE_ENSURE_MOUNTED_EVENT, onEnsure);
    };
  }, [navigate]);
  useEffect(() => {
    if (page !== '2fa') return;
    void import('./services/mfaRecoveryService').then(({ startMfaRecovery }) => startMfaRecovery())
      .catch(error => console.warn('[CodexDock] 验证码恢复失败', error));
  }, [page]);
  const current = page === 'codex' ? accountTab : page;
  const section = deskSection(page, accountTab);
  const tabs = section === 'overview' ? accountSections : section === 'instances' ? instanceSections : null;
  const scrollPositions = useRef(new Map<string, number>());
  useLayoutEffect(() => {
    const focused = enterDeskPage(current === 'overview' ? 'codex' : current);
    const container = main.current!;
    const returning = current === 'overview' || current === 'codex-api-service';
    container.scrollTop = returning && !focused ? scrollPositions.current.get(current) ?? 0 : 0;
    if (!returning || (current === 'overview' && focused)) return;
    // Opening a specific log starts at the top, then records the user's
    // position so a later visit to an account can return to that log.
    const capture = () => scrollPositions.current.set(current, container.scrollTop);
    capture();
    container.addEventListener('scroll', capture);
    return () => container.removeEventListener('scroll', capture);
  }, [current]);
  const displayFloating = () => {
    void showFloatingCardWindow().catch(error => showModal({ title: '悬浮窗打开失败', description: String(error) }));
  };
  return (
    <div className={`app-container desk-shell${collapsed ? ' desk-compact' : ''}${linux ? ' app-container-linux' : ''}`}>
      {linux ? <LinuxWindowTitlebar /> : <div className="desk-drag" data-tauri-drag-region />}
      <aside className="desk-sidebar">
        <div className="desk-brand" title={`CodexDock ${version}`}><img src="/desk.svg" alt="" /><strong>CodexDock</strong><span>{version}</span></div>
        <nav aria-label="主导航">
          {navigationGroups.map(group => (
            <div className="desk-nav-group" key={group[0].id}>
              {group.map(({ id, label, icon: Icon }) => (
                <button type="button" key={id} title={label} aria-label={label} aria-current={section === id ? 'page' : undefined}
                  onClick={() => select(id)}>
                  <Icon /><span>{label}</span>
                </button>
              ))}
            </div>
          ))}
        </nav>
      </aside>
      <div className="desk-content">
        <header className="desk-titlebar">
          <button type="button" aria-label={collapsed ? '展开导航' : '收起导航'} onClick={() => setCollapsed(!collapsed)}>
            {collapsed ? <PanelLeftOpen /> : <PanelLeftClose />}
          </button>
          {section === 'desk-tools' && page !== 'desk-tools' &&
            <button aria-label="返回工具" className="desk-tool-back" onClick={() => select('desk-tools')}><ChevronLeft />工具</button>}
          <span>{navigationTitle(page, accountTab)}</span>
          <div data-tauri-drag-region />
          {newVersion && <button type="button" className="desk-tool-back" title="查看在线更新"
            onClick={() => openSettings('检查与版本')}><Download />新版 {newVersion}</button>}
          <CodexAccountQuickSearch onNavigate={() => select('overview')} />
          <CodexSessionQuickSearch onNavigate={() => select('sessions')} />
          <button aria-label="使用指南" title="使用指南" onClick={() => navigate('manual')}><CircleHelp /></button>
        </header>
        <div className="main-wrapper" ref={main}>
          <Suspense fallback={loading}>
            {page === 'desk-tools' && <DeskTools select={select} displayFloating={displayFloating} />}
            {tabs && <nav className="desk-section-tabs" aria-label={section === 'overview' ? '账号管理分类' : '实例与会话分类'}>
              {tabs.map(item => <button key={item.id} type="button" aria-pressed={accountTab === item.id}
                onClick={() => select(item.id)}>{item.label}</button>)}
            </nav>}
            {current === 'quota-history' && <QuotaPlanning navigate={select} onImport={() => openSettings('通用与数据')} />}
            {(accountsMounted || page === 'codex') &&
              <Suspense fallback={page === 'codex' ? loading : null}>
                <div className="app-page-keep-alive" hidden={page !== 'codex'}>
                  <AccountSuite active={page === 'codex'} activeTab={accountTab} setActiveTab={setAccountTab} />
                </div>
              </Suspense>}
            {(apiMounted || page === 'codex-api-service') &&
              <Suspense fallback={page === 'codex-api-service' ? loading : null}>
                <div className="app-page-keep-alive" hidden={page !== 'codex-api-service'}>
                  <ApiService active={page === 'codex-api-service'} />
                </div>
              </Suspense>}
            {page === 'mcp-manager' && <ClientExtensions key="mcp" kind="mcp" />}
            {page === 'skills-manager' && <ClientExtensions key="skills" kind="skills" />}
            {page === 'proxy-management' && <ProxyManagement />}
            {page === '2fa' && <TwoFactorAuth />}
            {page === 'settings' && <div className="desk-settings-scroll">
              <DeskSettings showImport={showImport} tab={settingsTab} setTab={setSettingsTab} onNavigate={select}
                onOpenLog={() => setLogMode('expanded')} />
            </div>}
            {page === 'manual' && <section className="desk-guide">
              <h1>开始使用 CodexDock</h1>
              <p>账号、服务设置和实例保存在本机。首次使用时，可以从原应用迁移数据，也可以单独添加账号。</p>
              <button onClick={() => openSettings('通用与数据')}>从备份迁移数据</button>
              <button onClick={openAccounts}>管理账号并检查额度</button>
              <button onClick={() => select('instances')}>创建实例，绑定账号与工作目录</button>
              <button onClick={() => select('sessions')}>查看、导出或恢复会话</button>
              <button onClick={() => select('codex-api-service')}>配置本地 API 服务与密钥</button>
              <p>默认实例就是本机官方 Codex。桌面模式下，「仅切换」会关闭正在运行的客户端，「切换并启动 Codex」会重新打开它。需要独立环境时，在「实例与会话 → 多实例」中另建实例。</p>
              <p>在 Mac 上想保留原窗口，可先启用 API 服务，点「接入本机官方 Codex」，确认后在原窗口新建对话。要撤销接入，点「恢复」。</p>
              <h2>数据与授权</h2>
              <p>在添加账号中选择「获取本地账号」即可导入本机账号。有多个实例时，请从列表中选择要导入的实例。</p>
              <p>迁移前请退出旧版并暂停会话写入。迁移完成后完全退出并重开 CodexDock。可在「设置 → 通用与数据」切回上一份数据。</p>
              <p>「备份与恢复」支持仅账号、仅配置和账号与配置一起备份。要保留会话，请选用数据库快照。备份文件可能含凭据，请妥善保管。</p>
              <p>第三方会话切回官方后无法继续时，在「实例与会话 → 会话管理」选中会话，点「检查兼容性」。确认后会先备份再修复。</p>
              <h2>快捷键</h2>
              <p>⌘ / Ctrl + Shift + K 快速查找并切换账号。切换前请保存官方 Codex 中的工作。</p>
              <p>⌘ / Ctrl + K 搜索会话，支持标题、项目、目录、实例名和会话 ID。</p>
              <p>⌘ / Ctrl + R 刷新当前页面，⌘ / Ctrl + 加减号缩放，⌘ / Ctrl + 0 恢复默认比例。</p>
              <h2>关于</h2>
              <button onClick={() => openSettings('检查与版本')}>检查配置与查看版本记录</button>
              <p>CodexDock {version} · 基于 jlcodes99 与贡献者的 Cockpit Tools 1.6.1 修改。个人非商业版，沿用 CC BY-NC-SA 4.0 许可。</p>
            </section>}
            <BootReadyMarker />
          </Suspense>
        </div>
      </div>
      <ClientInitializationStatus />
      <GlobalModal />
      <CodexSwitchProgressModal />
      <CodexCliDaemonNotice />
      <CodexWakeupConfirmation />
      <WakeupFailureAlert />
      <CodexInstanceLaunchProgressModal />
      <WindowsOperationDialog />
      {trayVisible !== null && <CloseConfirmDialog trayVisible={trayVisible} onClose={() => setTrayVisible(null)} />}
      {logMode !== 'closed' && <Suspense fallback={null}><LogViewer mode={logMode} onModeChange={setLogMode} /></Suspense>}
    </div>
  );
}

export default function App() {
  const label = getCurrentWindow().label;
  const floating = label === 'floating-card' || label.startsWith('instance-floating-card-');
  useDeskAppearance(floating);
  return <>
    {floating ? <Suspense fallback={null}><FloatingCard label={label} /></Suspense> : <MainApp />}
    <CodexPathRecoveryDialog />
  </>;
}
