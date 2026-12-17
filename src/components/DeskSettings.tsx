import { lazy, useEffect, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { invoke } from '@tauri-apps/api/core';
import { open } from '@tauri-apps/plugin-dialog';
import { DeskMigrationOptions, defaultDeskCopyOptions } from './DeskMigrationOptions';
import { Database, FolderOpen, Import, RotateCcw } from 'lucide-react';
import { create } from 'zustand';
import { useLaunchTerminalOptions } from '../hooks/useLaunchTerminalOptions';
import { useUiConfigStore } from '../stores/useUiConfigStore';
import { UI_SCALE_OPTION_VALUES } from '../utils/uiScale';
import { usePlatformRuntimeSupport } from '../hooks/usePlatformRuntimeSupport';
import { getCodexAccountGroups, type CodexAccountGroup } from '../services/codexAccountGroupService';
import { useCodexAccountStore } from '../stores/useCodexAccountStore';
import type { CodexAutomaticSessionRepair } from '../types/codex';
import { isPrivacyModeEnabledByDefault, maskSensitiveValue } from '../utils/privacy';
import {
  ACCOUNT_REFRESH_OVERRIDES_KEY, CURRENT_ACCOUNT_REFRESH_PREFERENCES_CHANGED_EVENT,
  loadAccountRefreshOverrides, loadCurrentAccountRefreshMinutesMap, persistCurrentAccountRefreshMinutesMap,
} from '../utils/currentAccountRefresh';
import { saveDurableUiSetting } from '../utils/durableUiSettings';
import { DeskNetworkSettings } from './DeskNetworkSettings';
import { resolveCodexAccountDisplayName } from '../utils/codexAccountDisplayName';
import { AutoSwitchAccountScopeSelector, type AutoSwitchAccountScopeMode } from './AutoSwitchAccountScopeSelector';
import { CodexRefreshPlanScopeControl } from './CodexRefreshPlanScopeControl';
import { openProxyManagement } from '../utils/proxyManagementNavigation';
import { CodexAccountPlanBadge } from './codex/CodexAccountPlanBadge';
import { SettingsStorageOverviewSection } from './SettingsStorageOverviewSection';
import { SettingsDesktopCliSection } from './SettingsDesktopCliSection';
import { CodexAppEnhancementSettings } from './codex/CodexAppEnhancementSettings';
import { CodexContextManagementControl } from './codex/CodexContextManagementControl';
import { CodexQuotaHistorySettings } from './codex/CodexQuotaHistorySettings';
import { CodexQuotaRecoverySettings } from './codex/CodexQuotaRecoverySettings';
import { CodexRequestPayloadSetting } from './codex/CodexRequestPayloadSetting';
import { CodexSessionSettings } from './codex/CodexSessionSettings';
import { CodexSshSyncSettingsControl } from './codex/CodexSshSyncSettingsControl';
import '../pages/settings/Settings.css';
import './DeskSettings.css';

interface DataStatus {
  currentRoot: string;
  previousRoot: string | null;
}

interface DeskPreview {
  source: string;
  currentRoot: string;
  accounts: number;
  groups: number;
  instances: number;
  sessions: number;
  serviceMembers: number;
  wakeupTasks: number;
  officialBindings: number;
  hasHistory: boolean;
  sshServers: number;
  hasResetHistory: boolean;
  recycledAccounts: number;
  trashedSessions: number;
  skippedTrash: number;
  skippedSessionDirs: string[];
  hasProxyPreferences: boolean;
  launchArguments: { name: string; args: string }[];
  fromSnapshot: boolean;
  fingerprint: string;
}

// The application can navigate away while a large copy is still in progress.
const useDataSwitch = create<{
  busy: boolean;
  nextRoot?: string;
  error?: string;
  switchRoot: (copy: () => Promise<string>) => Promise<void>;
}>((set, get) => ({
  busy: false,
  switchRoot: async (copy) => {
    if (get().busy || get().nextRoot) return;
    set({ busy: true, error: undefined });
    try {
      set({ nextRoot: await copy() });
    } catch (error) {
      set({ error: String(error) });
    } finally {
      set({ busy: false });
    }
  },
}));

function DataImport({ showImport }: { showImport: boolean }) {
  const [expanded, setExpanded] = useState(showImport);
  const [data, setData] = useState<DataStatus>();
  const [includeSessions, setIncludeSessions] = useState(false);
  const [options, setOptions] = useState(defaultDeskCopyOptions);
  const [preview, setPreview] = useState<DeskPreview>();
  const [reading, setReading] = useState(false);
  const [error, setError] = useState<string>();
  const [restore, setRestore] = useState(false);
  const change = useDataSwitch();

  useEffect(() => {
    void invoke<DataStatus>('desk_data_status').then(setData).catch(cause => setError(String(cause)));
  }, []);

  async function inspect(choose: boolean) {
    setReading(true);
    setError(undefined);
    setRestore(false);
    useDataSwitch.setState({ error: undefined });
    try {
      const source = choose ? await open({ directory: true, title: '选择 Cockpit Tools 数据目录或 CodexDock 快照' }) : null;
      if (choose && source === null) return;
      setPreview(undefined);
      setPreview(await invoke<DeskPreview>('desk_migration_preview', { source, includeSessions, options }));
    } catch (cause) {
      setError(String(cause));
    } finally {
      setReading(false);
    }
  }

  function migrate(source: DeskPreview) {
    setPreview(undefined);
    void change.switchRoot(() => invoke<string>('desk_migrate', {
      source: source.source, includeSessions, options, fingerprint: source.fingerprint,
    }));
  }

  return (
    <details className="desk-panel ds-data" id="desk-import" open={expanded || change.busy || Boolean(change.nextRoot || change.error || error)}
      onToggle={event => setExpanded(event.currentTarget.open)}>
      <summary><Database size={17} />迁移 Cockpit Tools 数据或恢复快照</summary>
      <p>请先退出旧版。将 Codex 账号、分组、实例、模型、代理和服务配置复制到独立目录。原库和当前库均会保留，数据不会合并。</p>
      {data && <p className="ds-path">当前目录 <code>{data.currentRoot}</code></p>}
      {change.nextRoot ? (
        <div className="ds-feedback" role="status">
          <strong>请完全退出 CodexDock 后重新打开</strong>
          <p>下次启动将使用 <code>{change.nextRoot}</code></p>
        </div>
      ) : change.busy ? (
        <div className="ds-feedback" role="status">正在准备数据，请保持 CodexDock 运行…</div>
      ) : (
        <fieldset disabled={reading || !data} className="ds-import-options">
          <label>
            <input type="checkbox" checked={includeSessions} onChange={event => {
              setIncludeSessions(event.target.checked);
              if (!event.target.checked) setOptions({ ...options, externalSessionDirs: [] });
              setPreview(undefined);
            }} />
            一并复制本机会话
          </label>
          {includeSessions && <p>恢复 CodexDock 快照时只读取快照内的会话。迁移 Cockpit Tools 时包含本机官方 Codex 和原库标准多开目录内的会话。自定义实例需手动指定目录。</p>}
          <DeskMigrationOptions includeSessions={includeSessions} options={options} onChange={next => {
            setOptions(next);
            setPreview(undefined);
          }} />
          <div className="ds-actions">
            <button className="ds-btn ds-accent" onClick={() => void inspect(false)}><Import />预览本机 Cockpit 数据</button>
            <button className="ds-btn" onClick={() => void inspect(true)}><FolderOpen />选择数据目录</button>
            {data?.previousRoot && <button className="ds-btn" onClick={() => {
              setRestore(!restore);
              setPreview(undefined);
              setError(undefined);
            }}><RotateCcw />切回上一份数据</button>}
          </div>
          {reading && <p role="status">正在读取目录和统计数据…</p>}
          {restore && data?.previousRoot && (
            <div className="ds-feedback">
              <p>重新启动后将使用 <code>{data.previousRoot}</code>，当前目录仍会保留。</p>
              <button className="ds-btn" onClick={() => {
                setRestore(false);
                void change.switchRoot(() => invoke<string>('desk_restore_previous'));
              }}>确认切回</button>
            </div>
          )}
          {preview && (
            <div className="ds-feedback">
              <p>{preview.fromSnapshot ? '备份快照' : '来源目录'} <code>{preview.source}</code></p>
              <dl className="ds-counts">
                <div><dt>账号</dt><dd>{preview.accounts}</dd></div>
                <div><dt>分组</dt><dd>{preview.groups}</dd></div>
                <div><dt>多开实例</dt><dd>{preview.instances}</dd></div>
                {includeSessions && <div><dt>会话</dt><dd>{preview.sessions}</dd></div>}
                <div><dt>服务成员</dt><dd>{preview.serviceMembers}</dd></div>
                <div><dt>唤醒任务</dt><dd>{preview.wakeupTasks}</dd></div>
                <div><dt>历史记录</dt><dd>{preview.hasHistory ? '有' : '无'}</dd></div>
                <div><dt>SSH 主机</dt><dd>{preview.sshServers}</dd></div>
                <div><dt>重置券历史</dt><dd>{preview.hasResetHistory ? '有' : '无'}</dd></div>
                {options.recycleBin && <div><dt>回收账号</dt><dd>{preview.recycledAccounts}</dd></div>}
                {options.recycleBin && includeSessions && <div><dt>废纸篓会话</dt><dd>{preview.trashedSessions}</dd></div>}
              </dl>
              <p>将创建独立副本，覆盖 0 项。当前库、来源和官方目录保持不变。</p>
              {preview.skippedSessionDirs.length > 0 && <div>
                <p>以下自定义目录的会话将跳过。如需复制，请先添加目录，再重新预览。</p>
                {preview.skippedSessionDirs.map(dir => <p key={dir}><code>{dir}</code></p>)}
              </div>}
              {preview.skippedTrash > 0 && <p>跳过 {preview.skippedTrash} 条找不到对应实例的废纸篓记录。</p>}
              <p>跳过官方登录、插件文件{!includeSessions && '、会话'}{!options.recycleBin && '、回收站'}
                {!options.proxyPreferences && '、代理偏好'}{!options.launchArguments && '、启动参数'}。</p>
              {options.proxyPreferences && <p>{preview.hasProxyPreferences ? '代理偏好将保留，代理保持关闭。' : '来源没有可迁移的代理偏好。'}</p>}
              {options.launchArguments && (preview.launchArguments.length > 0 ? <details>
                <summary>核对 {preview.launchArguments.length} 组启动参数，仅保存至新库的 codex-launch-arguments.json</summary>
                {preview.launchArguments.map((item, i) => <p key={i}>{item.name} <code>{item.args}</code></p>)}
              </details> : <p>来源没有启动参数清单。</p>)}
              {preview.officialBindings > 0 && <p>另有 {preview.officialBindings} 项官方授权需重新绑定。</p>}
              <p>新库重新分配本机 API 端口，暂停 API 服务、自动刷新、自动切号、唤醒和 SSH 同步。复制完成后，完全退出再启动即可使用新库。</p>
              <div className="ds-actions">
                <button className="ds-btn ds-accent" onClick={() => migrate(preview)}>创建独立副本并切换</button>
                <button className="ds-btn" onClick={() => setPreview(undefined)}>取消</button>
              </div>
            </div>
          )}
        </fieldset>
      )}
      {(error || change.error) && <div className="ds-error" role="alert">{error || change.error}</div>}
    </details>
  );
}

interface DeskConfig {
  theme: string;
  ui_scale: number;
  default_terminal: string;
  reduced_motion_enabled: boolean;
  show_tray_icon: boolean;
  tray_icon_style: string;
  menu_bar_left_click_opens_main_window: boolean;
  menu_bar_quota_enabled: boolean;
  menu_bar_quota_layout: 'horizontal' | 'stacked' | 'service';
  menu_bar_show_account_prefix: boolean;
  remember_main_window_state: boolean;
  startup_minimized: boolean;
  startup_page: string;
  webdav_allowed_domains: string;
  floating_card_always_on_top: boolean;
  floating_card_confirm_on_close: boolean;
  token_keeper_enabled: boolean;
  auto_import_from_local_enabled: boolean;
  hide_dock_icon: boolean;
  app_auto_launch_enabled: boolean;
  floating_card_show_on_startup: boolean;
  close_behavior: string;
  external_network_enabled: boolean;
  codex_app_path: string;
  codex_launch_on_switch: boolean;
  codex_cli_auto_refresh_on_switch: boolean;
  codex_automatic_session_repair: CodexAutomaticSessionRepair;
  codex_auto_restore_takeover_on_launch: boolean;
  codex_app_ui_injection_enabled: boolean;
  codex_auto_refresh_minutes: number;
  codex_auto_refresh_plan_types: string[];
  codex_hide_relay_quota: boolean;
  codex_auto_switch_enabled: boolean;
  codex_auto_switch_while_running: boolean;
  codex_auto_switch_primary_threshold: number;
  codex_auto_switch_secondary_threshold: number;
  codex_auto_switch_account_scope_mode: AutoSwitchAccountScopeMode;
  codex_auto_switch_selected_account_ids: string[];
  codex_quota_alert_enabled: boolean;
  codex_quota_alert_primary_threshold: number;
  codex_quota_alert_secondary_threshold: number;
}

function Row({ title, hint, children }: { title: string; hint?: string; children: ReactNode }) {
  return <div className="settings-row">
    <div className="row-label"><div className="row-title">{title}</div>
      {hint && <div className="row-desc">{hint}</div>}
    </div>
    <div className="row-control">{children}</div>
  </div>;
}

function Toggle({ title, hint, checked, onChange }: {
  title: string; hint?: string; checked: boolean; onChange: (value: boolean) => void;
}) {
  return <Row title={title} hint={hint}>
    <label className="switch">
      <input type="checkbox" aria-label={title} checked={checked} onChange={event => onChange(event.target.checked)} />
      <span className="slider" />
    </label>
  </Row>;
}

function NumberField({ label, value, unit, onChange }: {
  label: string; value: number; unit: '%' | '分钟'; onChange: (next: number) => void;
}) {
  const percent = unit === '%';
  return <label className="ds-number">{label}
    <input key={value} className="settings-input" type="number" required aria-label={label} defaultValue={value}
      min={percent ? 0 : 1} max={percent ? 100 : 999}
      onKeyDown={event => { if (event.key === 'Enter') event.currentTarget.blur(); }}
      onBlur={({ currentTarget }) => {
        const next = currentTarget.valueAsNumber;
        const valid = currentTarget.checkValidity();
        currentTarget.value = String(value);
        if (valid && value !== next) onChange(next);
      }} />
    {unit}
  </label>;
}

type Patch = (updates: Partial<DeskConfig>) => void;

function SwitchScope({ config, save }: { config: DeskConfig; save: Patch }) {
  const accounts = useCodexAccountStore(state => state.accounts);
  const [groups, setGroups] = useState<CodexAccountGroup[]>();
  const [error, setError] = useState<string>();
  useEffect(() => {
    void getCodexAccountGroups().then(setGroups).catch(cause => setError(String(cause)));
  }, []);
  return <Row title="自动切换范围">
    {error && <span className="ds-error" role="alert">{error}</span>}
    {groups && <AutoSwitchAccountScopeSelector
      mode={config.codex_auto_switch_account_scope_mode}
      onModeChange={mode => save({
        codex_auto_switch_account_scope_mode: mode,
        ...(mode === 'all_accounts' && { codex_auto_switch_selected_account_ids: [] }),
      })}
      selectedAccountIds={config.codex_auto_switch_selected_account_ids}
      onSelectedAccountIdsChange={ids => save({ codex_auto_switch_selected_account_ids: ids })}
      accounts={accounts.map(account => ({
        id: account.id, label: resolveCodexAccountDisplayName(account, 'API 密钥账号'),
        badge: <CodexAccountPlanBadge account={account} />,
        searchableText: [account.email, account.api_base_url].join(' '), tags: account.tags,
      }))}
      groups={groups}
      useDialog
    />}
  </Row>;
}

function AccountIntervals() {
  const accounts = useCodexAccountStore(state => state.accounts);
  const [current, setCurrent] = useState(() => loadCurrentAccountRefreshMinutesMap().codex);
  const [overrides, setOverrides] = useState(loadAccountRefreshOverrides);
  const [error, setError] = useState<string>();
  const [saving, setSaving] = useState(false);
  useEffect(() => {
    const read = () => {
      setCurrent(loadCurrentAccountRefreshMinutesMap().codex);
      setOverrides(loadAccountRefreshOverrides());
    };
    window.addEventListener(CURRENT_ACCOUNT_REFRESH_PREFERENCES_CHANGED_EVENT, read);
    return () => window.removeEventListener(CURRENT_ACCOUNT_REFRESH_PREFERENCES_CHANGED_EVENT, read);
  }, []);
  async function change(minutes: number | undefined, email?: string) {
    setSaving(true);
    setError(undefined);
    try {
      if (email === undefined) {
        await persistCurrentAccountRefreshMinutesMap({ ...loadCurrentAccountRefreshMinutesMap(), codex: minutes });
      } else {
        const values = loadAccountRefreshOverrides();
        const next = { ...values.codex };
        if (minutes === undefined) delete next[email];
        else next[email] = minutes;
        await saveDurableUiSetting(ACCOUNT_REFRESH_OVERRIDES_KEY, JSON.stringify({ ...values, codex: next }));
      }
    } catch (cause) {
      setError(String(cause));
    } finally {
      setSaving(false);
    }
  }
  return <fieldset className="settings-general-fieldset" disabled={saving}>
    <Row title="当前账号额外刷新" hint="账号处于使用中时生效。独立的分组刷新计划优先。">
      <NumberField label="当前账号每隔" value={current} unit="分钟" onChange={minutes => void change(minutes)} />
    </Row>
    {accounts.length > 0 && <details className="ds-account-intervals">
      <summary>为单个账号设置额外刷新间隔</summary>
      {accounts.map(account => {
        const label = maskSensitiveValue(resolveCodexAccountDisplayName(account), isPrivacyModeEnabledByDefault());
        const interval = overrides.codex?.[account.email];
        return <Row key={account.id} title={label}>
          <select className="ds-select" aria-label={label + ' 刷新策略'}
            value={interval === undefined ? 'inherit' : interval === -1 ? 'off' : 'custom'}
            onChange={event => void change(event.target.value === 'inherit' ? undefined : event.target.value === 'off' ? -1 : current, account.email)}>
            <option value="inherit">跟随当前账号设置</option>
            <option value="off">不额外刷新</option>
            <option value="custom">单独设置</option>
          </select>
          {interval !== undefined && interval > 0 && <NumberField label="每隔" value={interval} unit="分钟"
            onChange={minutes => void change(minutes, account.email)} />}
        </Row>;
      })}
    </details>}
    {error && <p className="ds-error" role="alert">{error}</p>}
  </fieldset>;
}

function QuotaSettings({ config, save }: { config: DeskConfig; save: Patch }) {
  const { t } = useTranslation();
  const minutes = config.codex_auto_refresh_minutes;
  return <>
    <section className="settings-group">
      <Toggle title="定时刷新额度" hint="分组可单独设置刷新间隔。关闭后，设有独立间隔的分组仍会刷新。"
        checked={minutes > 0} onChange={enabled => save({ codex_auto_refresh_minutes: enabled ? 5 : -1 })} />
      {minutes > 0 && <Row title="默认刷新间隔">
        <NumberField label="每隔" value={minutes} unit="分钟" onChange={value => save({ codex_auto_refresh_minutes: value })} />
      </Row>}
      {minutes > 0 && <AccountIntervals />}
      <CodexRefreshPlanScopeControl value={config.codex_auto_refresh_plan_types}
        onChange={types => save({ codex_auto_refresh_plan_types: types })} />
      <Toggle title="授权保活" hint="定期检查受管账号，按需刷新将过期的授权。"
        checked={config.token_keeper_enabled} onChange={enabled => save({ token_keeper_enabled: enabled })} />
      <Toggle title="自动导入默认实例的登录" hint="监听本机官方 Codex 的登录变化，并将账号导入 CodexDock。"
        checked={config.auto_import_from_local_enabled} onChange={enabled => save({ auto_import_from_local_enabled: enabled })} />
      <Toggle title="查询中转站余额" checked={!config.codex_hide_relay_quota}
        onChange={enabled => save({ codex_hide_relay_quota: !enabled })} />
    </section>
    <section className="settings-group">
      <Toggle title="低额度提醒" hint="当前账号的任一周期剩余额度达到预警阈值时提醒。"
        checked={config.codex_quota_alert_enabled} onChange={enabled => save({ codex_quota_alert_enabled: enabled })} />
      {config.codex_quota_alert_enabled && <Row title="提醒阈值">
        <NumberField label="短周期" unit="%" value={config.codex_quota_alert_primary_threshold}
          onChange={value => save({ codex_quota_alert_primary_threshold: value })} />
        <NumberField label="每周" unit="%" value={config.codex_quota_alert_secondary_threshold}
          onChange={value => save({ codex_quota_alert_secondary_threshold: value })} />
      </Row>}
      <Toggle title="低额度时自动切换账号" hint="任一周期剩余额度达到阈值时，在可用账号中选择。"
        checked={config.codex_auto_switch_enabled} onChange={enabled => save({ codex_auto_switch_enabled: enabled })} />
      {config.codex_auto_switch_enabled && <Toggle title={t('codex.activeSwitch.enable')}
        hint={config.codex_launch_on_switch ? t('codex.activeSwitch.hint') : '请先在「客户端与会话」开启「切换账号时启动或重启 Codex」。未开启时仍会等待空闲。'}
        checked={config.codex_auto_switch_while_running} onChange={enabled => save({ codex_auto_switch_while_running: enabled })} />}
      {config.codex_auto_switch_enabled && <Row title="切换阈值">
        <NumberField label="短周期" unit="%" value={config.codex_auto_switch_primary_threshold}
          onChange={value => save({ codex_auto_switch_primary_threshold: value })} />
        <NumberField label="每周" unit="%" value={config.codex_auto_switch_secondary_threshold}
          onChange={value => save({ codex_auto_switch_secondary_threshold: value })} />
      </Row>}
      <SwitchScope config={config} save={save} />
    </section>
    <section className="settings-group">
      <CodexQuotaRecoverySettings variant="settings-row" />
      <CodexQuotaHistorySettings variant="settings-row" />
    </section>
  </>;
}

const DeskDiagnostics = lazy(() => import('./DeskDiagnostics'));
const DeskBackupSettings = lazy(() => import('./DeskBackupSettings'));
const tabs = ['通用与数据', '账号与额度', '客户端与会话', '网络与命令行', '备份与恢复', '检查与版本'] as const;

export type DeskSettingsTab = typeof tabs[number];

interface AppLaunchCandidate {
  target: string;
  label: string;
  supports_multi_instance: boolean;
}

interface DeskSettingsProps {
  showImport: boolean;
  tab: DeskSettingsTab;
  setTab: (tab: DeskSettingsTab) => void;
  onNavigate: (target: 'instances' | 'codex-api-service') => void;
  onOpenLog: () => void;
}

export function DeskSettings({ showImport, tab, setTab, onNavigate, onOpenLog }: DeskSettingsProps) {
  const { terminalOptions } = useLaunchTerminalOptions(tab === '通用与数据');
  const timeDisplayMode = useUiConfigStore(state => state.timeDisplayMode);
  const setTimeDisplayMode = useUiConfigStore(state => state.setTimeDisplayMode);
  const [config, setConfig] = useState<DeskConfig>();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string>();
  const mac = usePlatformRuntimeSupport('macos-only');
  const windows = usePlatformRuntimeSupport('windows-only');
  const [detecting, setDetecting] = useState(false);
  const [pathDraft, setPathDraft] = useState<string>();
  const [candidates, setCandidates] = useState<AppLaunchCandidate[]>([]);

  useEffect(() => {
    let revision = 0;
    const read = () => {
      const request = ++revision;
      void invoke<DeskConfig>('get_general_config').then(result => {
        if (revision === request) setConfig(result);
      }).catch(cause => {
        if (revision === request) setError(String(cause));
      });
    };
    read();
    window.addEventListener('config-updated', read);
    return () => {
      revision++;
      window.removeEventListener('config-updated', read);
    };
  }, []);

  async function save(updates: Partial<DeskConfig>) {
    setError(undefined);
    setSaving(true);
    try {
      await invoke('patch_general_config', { updates });
      setConfig(current => current && { ...current, ...updates });
      if (updates.codex_app_path !== undefined) setPathDraft(undefined);
      window.dispatchEvent(new Event('config-updated'));
    } catch (cause) {
      setError(String(cause));
    } finally {
      setSaving(false);
    }
  }

  async function detectApp() {
    setError(undefined);
    setDetecting(true);
    try {
      if (windows) {
        const results = await invoke<AppLaunchCandidate[]>('scan_app_launch_targets', { app: 'codex' });
        setCandidates(results);
        if (!results.length) setError('未检测到正在运行的 Codex，请手动选择应用。');
      } else {
        // The native detector saves the path when it finds an installed app.
        const path = await invoke<string | null>('detect_app_path', { app: 'codex', force: true });
        if (path) {
          setPathDraft(undefined);
          window.dispatchEvent(new Event('config-updated'));
        } else setError('未检测到 Codex，请手动选择应用。');
      }
    } catch (cause) {
      setError(String(cause));
    } finally {
      setDetecting(false);
    }
  }

  function savePath(path: string) {
    setCandidates([]);
    return save({ codex_app_path: path });
  }

  async function pickApp() {
    try {
      const path = await open({ title: '选择 Codex 应用', directory: false });
      if (path !== null) await savePath(path);
    } catch (cause) {
      setError(String(cause));
    }
  }

  return <div className="ds-settings">
    <nav aria-label="设置分类" className="ds-tabs">
      {tabs.map(name => <button type="button" key={name} aria-pressed={tab === name} onClick={() => setTab(name)}>{name}</button>)}
    </nav>
    {error && <div role="alert" className="ds-error">{error}</div>}
    <div hidden={tab !== '通用与数据'}><DataImport showImport={showImport} /></div>
    {tab === '备份与恢复' && <DeskBackupSettings />}
    {tab === '检查与版本' && <>
      <section className="settings-group">
        <Row title="运行日志" hint="排查应用启动、账号同步等问题。API 请求记录在「API 服务 → 请求日志」。">
          <button type="button" className="ds-btn" onClick={onOpenLog}>查看运行日志</button>
        </Row>
      </section>
      <DeskDiagnostics networkEnabled={config?.external_network_enabled} onOpen={section => {
        switch (section) {
          case 'api': return onNavigate('codex-api-service');
          case 'instances': return onNavigate('instances');
          case 'client': return setTab('客户端与会话');
          case 'network': return setTab('网络与命令行');
          case 'data': return setTab('通用与数据');
        }
      }} />
    </>}
    {!config && !error && <p role="status">正在读取设置…</p>}
    {config && <fieldset className="settings-general-fieldset" disabled={saving}>
      {tab === '通用与数据' && <>
        <section className="settings-group">
          <h3 className="ds-group-heading">外观与操作</h3>
          <Row title="外观"><select aria-label="外观" className="ds-select" value={config.theme}
            onChange={event => void save({ theme: event.target.value })}>
            <option value="system">跟随系统</option><option value="light">浅色</option><option value="dark">深色</option>
          </select></Row>
          <Row title="界面缩放"><select aria-label="界面缩放" className="ds-select" value={config.ui_scale}
            onChange={event => void save({ ui_scale: Number(event.target.value) })}>
            {UI_SCALE_OPTION_VALUES.map(value => <option key={value} value={value}>{Math.round(value * 100)}%</option>)}
          </select></Row>
          <Row title="默认终端" hint="用于启动 Codex CLI。"><select aria-label="默认终端" className="ds-select" value={config.default_terminal}
            onChange={event => void save({ default_terminal: event.target.value })}>
            {terminalOptions.map(option => <option key={option.value} value={option.value}>{option.label}</option>)}
          </select></Row>
          <Row title="账号时间显示"><select aria-label="账号时间显示" className="ds-select" value={timeDisplayMode}
            onChange={event => setTimeDisplayMode(event.target.value === 'refresh' ? 'refresh' : 'switch')}>
            <option value="switch">切换时间</option><option value="refresh">刷新时间</option>
          </select></Row>
          <Toggle title="减少动态效果" checked={config.reduced_motion_enabled} onChange={enabled => void save({ reduced_motion_enabled: enabled })} />
        </section>
        <section className="settings-group">
          <h3 className="ds-group-heading">启动与窗口</h3>
          <Toggle title="登录系统时自动启动" checked={config.app_auto_launch_enabled} onChange={enabled => void save({ app_auto_launch_enabled: enabled })} />
          <Row title="启动页面"><select className="ds-select" aria-label="启动页面" value={config.startup_page === 'dashboard' ? 'codex' : config.startup_page}
            onChange={e => void save({ startup_page: e.target.value })}>
            <option value="last">上次打开的页面</option>
            <option value="codex">账号管理</option><option value="codex-api-service">API 服务</option>
            <option value="instances">实例与会话</option><option value="wakeup">自动化任务</option>
            <option value="mcp-manager">MCP 管理</option><option value="skills-manager">Skills 管理</option>
            <option value="proxy-management">网络代理</option><option value="2fa">验证码</option>
            <option value="settings">设置</option><option value="manual">使用指南</option>
          </select></Row>
          <Toggle title="启动时最小化" checked={config.startup_minimized} onChange={enabled => void save({ startup_minimized: enabled })} />
          <Toggle title="记住主窗口大小与位置" checked={config.remember_main_window_state} onChange={enabled => void save({ remember_main_window_state: enabled })} />
          <Row title="关闭主窗口时"><select aria-label="关闭主窗口时" className="ds-select" value={config.close_behavior}
            onChange={event => void save({ close_behavior: event.target.value })}>
            <option value="ask">每次询问</option><option value="minimize">最小化</option><option value="quit">退出应用</option>
          </select></Row>
        </section>
        <section className="settings-group">
          <h3 className="ds-group-heading">{mac ? '菜单栏与程序坞' : '系统托盘'}</h3>
          <Toggle title={mac ? '显示菜单栏图标' : '显示托盘图标'} checked={config.show_tray_icon}
            onChange={enabled => void save(enabled ? { show_tray_icon: true } : { show_tray_icon: false, hide_dock_icon: false })} />
          {mac && config.show_tray_icon && <Toggle title="隐藏程序坞图标" hint="重新启动后生效。" checked={config.hide_dock_icon}
            onChange={enabled => void save({ hide_dock_icon: enabled })} />}
          {mac && config.show_tray_icon && <>
            <Row title="菜单栏图标样式"><select className="ds-select" aria-label="菜单栏图标样式"
              value={config.tray_icon_style} onChange={e => void save({ tray_icon_style: e.target.value })}>
              <option value="template">单色</option><option value="color">彩色</option>
            </select></Row>
            <Toggle title="左键点击菜单栏图标打开主窗口" checked={config.menu_bar_left_click_opens_main_window}
              onChange={enabled => void save({ menu_bar_left_click_opens_main_window: enabled })} />
            <Row title="菜单栏显示" hint={config.menu_bar_quota_enabled && config.menu_bar_quota_layout === 'service'
              ? '可用数按默认池独立账号统计，并发数为主服务正在处理的对话请求。每 4 秒更新，具体 Key 和模型请查看调度预演。'
              : undefined}>
              <select className="ds-select" aria-label="菜单栏显示"
                value={config.menu_bar_quota_enabled ? config.menu_bar_quota_layout : 'icon'}
                onChange={event => {
                  const mode = event.target.value;
                  if (mode === 'icon') void save({ menu_bar_quota_enabled: false });
                  if (mode === 'horizontal' || mode === 'stacked' || mode === 'service') {
                    void save({ menu_bar_quota_enabled: true, menu_bar_quota_layout: mode });
                  }
                }}>
                <option value="icon">仅图标</option>
                <option value="service">API 服务状态</option>
                <option value="horizontal">额度 · 横向</option>
                <option value="stacked">额度 · 上下</option>
              </select>
            </Row>
            {config.menu_bar_quota_enabled && config.menu_bar_quota_layout !== 'service' &&
              <Toggle title="显示账号前缀" checked={config.menu_bar_show_account_prefix}
                onChange={enabled => void save({ menu_bar_show_account_prefix: enabled })} />}
          </>}
        </section>
        <section className="settings-group">
          <h3 className="ds-group-heading">悬浮窗</h3>
          <Toggle title="悬浮窗置顶" checked={config.floating_card_always_on_top} onChange={enabled => void save({ floating_card_always_on_top: enabled })} />
          <Toggle title="关闭悬浮窗时确认" checked={config.floating_card_confirm_on_close} onChange={enabled => void save({ floating_card_confirm_on_close: enabled })} />
          <Toggle title="启动时显示悬浮窗" checked={config.floating_card_show_on_startup} onChange={enabled => void save({ floating_card_show_on_startup: enabled })} />
        </section>
      </>}
      {tab === '通用与数据' && <SettingsStorageOverviewSection active showAcp={false} />}
      {tab === '账号与额度' && <QuotaSettings config={config} save={save} />}
      {tab === '客户端与会话' && <>
        <section className="settings-group">
          <Row title="Codex 启动路径" hint="可手动输入路径并按回车保存。留空时自动查找应用。">
            <form className="ds-actions" onSubmit={event => {
              event.preventDefault();
              if (pathDraft !== undefined) void savePath(pathDraft.trim());
            }}>
              <input className="settings-input" aria-label="Codex 启动路径" disabled={detecting}
                value={pathDraft ?? config.codex_app_path} placeholder="自动查找"
                onChange={event => setPathDraft(event.target.value)} />
              {pathDraft !== undefined && <button type="submit" disabled={detecting} className="ds-btn">保存路径</button>}
            </form>
            <button type="button" className="ds-btn" disabled={detecting} onClick={() => void pickApp()}><FolderOpen />选择应用</button>
            <button type="button" className="ds-btn" disabled={detecting} onClick={() => void detectApp()}>
              {detecting ? '检测中…' : '自动检测'}
            </button>
            {config.codex_app_path && <button type="button" className="ds-btn" disabled={detecting} onClick={() => void savePath('')}>使用默认路径</button>}
          </Row>
          {candidates.length > 0 && <Row title="检测到的应用">
            {candidates.map(candidate => <button key={candidate.target} type="button" className="ds-btn" title={candidate.target}
              onClick={() => void savePath(candidate.target)}>
              {candidate.label}{!candidate.supports_multi_instance && '（仅默认实例）'}
            </button>)}
          </Row>}
          <Toggle title="切换账号时启动或重启 Codex" checked={config.codex_launch_on_switch}
            hint="托盘快捷切换会操作本机官方 Codex。手动选择「仅切换」或「切换并启动」时，以按钮为准。"
            onChange={enabled => void save({ codex_launch_on_switch: enabled })} />
          <CodexSessionSettings variant="general" isMacOS={mac}
            cliAutoRefresh={config.codex_cli_auto_refresh_on_switch} sessionRepair={config.codex_automatic_session_repair}
            onCliAutoRefreshChange={enabled => void save({ codex_cli_auto_refresh_on_switch: enabled })}
            onSessionRepairChange={mode => void save({ codex_automatic_session_repair: mode })} />
          <Toggle title="启动时恢复 Codex 配置" hint="恢复已启用的模型和仍由本应用管理的 API 接管，保留手动修改的连接。"
            checked={config.codex_auto_restore_takeover_on_launch} onChange={enabled => void save({ codex_auto_restore_takeover_on_launch: enabled })} />
          <CodexContextManagementControl variant="settings" />
          <CodexSshSyncSettingsControl variant="settings" />
        </section>
        <section className="settings-group">
          <Toggle title="显示 Codex 底栏额度" hint="向绑定 API 服务的客户端注入额度和会话统计面板，需保持 CodexDock 运行。"
            checked={config.codex_app_ui_injection_enabled} onChange={enabled => void save({ codex_app_ui_injection_enabled: enabled })} />
          <CodexAppEnhancementSettings variant="settings" />
        </section>
      </>}
      {tab === '网络与命令行' && <>
        <section className="settings-group">
          <Toggle title="允许后台联网" hint="用于启动时检查新版、更新模型目录和检查额度恢复。手动检查更新、账号登录与主动刷新仍会联网。"
            checked={config.external_network_enabled} onChange={enabled => void save({ external_network_enabled: enabled })} />
          <Row title="WebDAV 允许域名" hint="多个域名以英文逗号分隔。留空时不限制目标域名。">
            <input key={config.webdav_allowed_domains} className="settings-input" aria-label="WebDAV 允许域名"
              defaultValue={config.webdav_allowed_domains} onBlur={e => {
                const value = e.currentTarget.value.trim();
                if (value !== config.webdav_allowed_domains) void save({ webdav_allowed_domains: value });
              }} />
          </Row>
          <Row title="Codex 网络代理" hint="在网络代理中管理平台规则和直连地址。">
            <button type="button" className="ds-btn"
              onClick={() => openProxyManagement({ platform: 'codex', section: 'platforms' })}>管理代理规则</button>
          </Row>
          <CodexRequestPayloadSetting />
        </section>
        <DeskNetworkSettings />
        <SettingsDesktopCliSection />
      </>}
    </fieldset>}
  </div>;
}
