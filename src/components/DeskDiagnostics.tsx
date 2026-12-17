import { useEffect, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { open } from '@tauri-apps/plugin-dialog';
import { defaultDeskCopyOptions } from './DeskMigrationOptions';
import { writeText } from '@tauri-apps/plugin-clipboard-manager';
import { revealItemInDir } from '@tauri-apps/plugin-opener';
import { ArrowUpRight, CircleAlert, CircleCheck, Copy, FolderOpen, Info, ScanLine, ShieldCheck, TriangleAlert } from 'lucide-react';
import { version } from '../../package.json';
import { buildLabel, buildSummary, deskReleases, summarizeChecks, versionImpact, type VersionActivity, type CheckSection, type ConfigurationCheck, type DeskBuild } from '../desk/diagnostics';
import { DeskOnlineUpdate } from './DeskOnlineUpdate';
import './DeskDiagnostics.css';

type Scan = { status: 'idle' } | { status: 'running' } | { status: 'failure'; message: string }
  | { status: 'done'; time: string; checks: ConfigurationCheck[] };
const icon = { ok: CircleCheck, info: Info, warning: TriangleAlert, error: CircleAlert };
const levelName = { ok: '通过', info: '提示', warning: '注意', error: '异常' };
const destinations: Record<CheckSection, string> = {
  data: '通用与数据', client: '客户端与会话', instances: '多实例管理', api: 'API 服务', network: '网络与命令行',
};

function ConfigurationPanel({ onOpen }: { onOpen: (section: CheckSection) => void }) {
  const [scan, setScan] = useState<Scan>({ status: 'idle' });
  const [issuesOnly, setIssuesOnly] = useState(false);
  const summary = scan.status === 'done' ? summarizeChecks(scan.checks) : null;
  const inspect = async () => {
    setScan({ status: 'running' });
    setIssuesOnly(false);
    try {
      const checks = await invoke<ConfigurationCheck[]>('desk_check_configuration');
      setScan({ status: 'done', time: new Date().toLocaleTimeString('zh-CN', { hour12: false }), checks });
    } catch (error) {
      setScan({ status: 'failure', message: String(error) });
    }
  };
  return <section className="desk-panel ds-data ds-diagnostics">
    <div className="ds-diagnostic-heading">
      <div>
        <h2><ShieldCheck size={18} />配置健康检查</h2>
        <p>检查本地端口、目录、配置文件和官方 Codex 接入。不会改写文件或启动服务。</p>
      </div>
      <button type="button" className="ds-btn ds-accent" disabled={scan.status === 'running'} onClick={() => void inspect()}>
        <ScanLine />{scan.status === 'running' ? '正在检查…' : scan.status === 'idle' ? '开始检查' : '重新检查'}
      </button>
    </div>
    {scan.status === 'failure' && <div className="ds-error" role="alert">{scan.message}</div>}
    {scan.status === 'done' && summary && <>
      <div className="ds-check-summary">
        <span role="status">{scan.time} 检查了 {scan.checks.length} 项，{summary.issues.length ? summary.issues.length + ' 项需要关注' : '未发现异常'}</span>
        {summary.issues.length > 0 && <label><input type="checkbox" checked={issuesOnly}
          onChange={event => setIssuesOnly(event.target.checked)} /> 仅显示需关注项</label>}
      </div>
      <ul className="ds-checks">{(issuesOnly ? summary.issues : [...summary.issues, ...summary.rest]).map((item, index) => {
        const Icon = icon[item.level];
        return <li key={index} data-level={item.level}>
          <Icon size={17} aria-label={levelName[item.level]} />
          <div><strong>{item.title}</strong><p>{item.detail}</p></div>
          {(item.level === 'error' || item.level === 'warning') &&
            <button type="button" className="ds-btn" onClick={() => onOpen(item.section)}>
              {destinations[item.section]}<ArrowUpRight />
            </button>}
        </li>;
      })}</ul>
    </>}
  </section>;
}

type LocalVersion = Pick<DeskBuild, 'version' | 'path' | 'sha256'>;
type SwitchState =
  | { status: 'idle' | 'picking' }
  | { status: 'failed'; message: string }
  | { status: 'review' | 'waiting' | 'switching' | 'exiting'; choice: LocalVersion };

function LocalVersionSwitch({ current }: { current: string }) {
  const [state, setState] = useState<SwitchState>({ status: 'idle' });
  const [activity, setActivity] = useState<VersionActivity>();
  const [backup, setBackup] = useState<string>();
  const [backupError, setBackupError] = useState<string>();
  const [backingUp, setBackingUp] = useState(false);
  const saveBackup = async () => {
    setBackingUp(true);
    setBackupError(undefined);
    try {
      const directory = await open({ directory: true, title: '选择切换前的备份目录' });
      if (!directory) return;
      const result = await invoke<{ directory: string }>('desk_backup_database', {
        directory, includeSessions: false, options: defaultDeskCopyOptions,
      });
      setBackup(result.directory);
    } catch (reason) {
      setBackupError(String(reason));
    } finally {
      setBackingUp(false);
    }
  };
  const selectVersion = async (previous = false) => {
    setBackup(undefined);
    setBackupError(undefined);
    setActivity(undefined);
    setState({ status: 'picking' });
    try {
      const choice = await invoke<LocalVersion | null>(previous ? 'desk_previous_version' : 'desk_select_version');
      setState(choice ? { status: 'review', choice } : { status: 'idle' });
    } catch (error) {
      setState({ status: 'failed', message: String(error) });
    }
  };

  const switchVersion = async (choice: LocalVersion) => {
    setState({ status: 'switching', choice });
    try {
      const accepted = await invoke<boolean>('desk_switch_version', { choice });
      setState({ status: accepted ? 'exiting' : 'waiting', choice });
    } catch (error) {
      setState({ status: 'failed', message: String(error) });
    }
  };

  useEffect(() => {
    if (state.status !== 'review' && state.status !== 'waiting') return;
    const waiting = state.status === 'waiting';
    let cancelled = false;
    let timer: number;
    let reading = false;
    const check = async () => {
      if (reading || (!waiting && document.hidden)) return;
      window.clearTimeout(timer);
      reading = true;
      try {
        const snapshot = await invoke<VersionActivity>('desk_version_busy');
        if (cancelled) return;
        setActivity(snapshot);
        if (waiting && !snapshot.busy) void switchVersion(state.choice);
        else timer = window.setTimeout(check, waiting ? 1500 : 4000);
      } catch (error) {
        if (!cancelled) setState({ status: 'failed', message: String(error) });
      } finally {
        reading = false;
      }
    };
    void check();
    if (!waiting) document.addEventListener('visibilitychange', check);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
      document.removeEventListener('visibilitychange', check);
    };
  }, [state]);

  if (!('choice' in state)) return <div className="ds-version-switch">
    <div className="ds-diagnostic-heading">
      <div><strong>本机版本切换</strong><p>选择另一份已解压的 CodexDock.app，核对版本后再切换。</p></div>
      <div className="ds-switch-actions">
        <button type="button" className="ds-btn" disabled={state.status === 'picking'} onClick={() => void selectVersion(true)}>查看上个版本</button>
        <button type="button" className="ds-btn" disabled={state.status === 'picking'} onClick={() => void selectVersion()}>
          <FolderOpen />{state.status === 'picking' ? '正在选择与校验…' : '选择本机版本'}
        </button>
      </div>
    </div>
    {state.status === 'failed' && <div className="ds-error" role="alert">{state.message}</div>}
  </div>;

  const { choice, status } = state;
  const downgrade = choice.version.localeCompare(current, 'en', { numeric: true }) < 0;
  return <div className="ds-version-switch">
    <strong>CodexDock {current} → {choice.version}</strong>
    <code>{choice.path}</code>
    <code>SHA-256 · {choice.sha256}</code>
    {downgrade && <p className="ds-downgrade">将切换到旧版，旧版可能无法读取新设置，建议先备份。</p>}
    <p>两个版本共用本机数据。请只使用可信来源，签名校验无法确认发布者。</p>
    {status === 'review' && <>
      <p className="ds-version-impact" data-busy={activity?.busy} role="status">
        {activity ? versionImpact(activity) : '正在检查 API 服务和在途请求…'}
      </p>
      <p>可先备份账号与配置，备份含凭据，不含聊天记录。需要会话时请使用「备份与恢复」。</p>
      {backup && <p role="status">备份已保存到 <code>{backup}</code></p>}
      {backupError && <div className="ds-error" role="alert">{backupError}</div>}
    </>}
    <div className="ds-switch-actions" role="status">
      {status === 'review' && !backup && <button type="button" className="ds-btn" disabled={backingUp}
        onClick={() => void saveBackup()}>{backingUp ? '正在备份…' : '备份账号与配置'}</button>}
      {status === 'waiting' && <span>{activity?.activeTurns ? `仍有 ${activity.activeTurns} 条对话请求，` : '正在等待 API 请求结束，'}空闲后自动切换。离开此页会取消等待。</span>}
      {status === 'switching' && <span>正在复核应用和 API 状态…</span>}
      {status === 'exiting' && <span>正在退出并打开所选版本…</span>}
      {(status === 'review' || status === 'waiting') && <button type="button" className="ds-btn"
        disabled={backingUp} onClick={() => setState({ status: 'idle' })}>{status === 'waiting' ? '取消等待' : '取消'}</button>}
      {status === 'review' && <button type="button" className="ds-btn ds-accent"
        disabled={backingUp || !activity} onClick={() => void switchVersion(choice)}>{activity?.busy ? '空闲后切换' : '确认切换'}</button>}
    </div>
  </div>;
}

function BuildPanel({ networkEnabled }: { networkEnabled?: boolean }) {
  const [build, setBuild] = useState<DeskBuild>();
  const [error, setError] = useState<string>();
  const [feedback, setFeedback] = useState<string>();
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let disposed = false;
    void invoke<DeskBuild>('desk_build_info').then(result => {
      if (!disposed) setBuild(result);
    }).catch(cause => {
      if (!disposed) setError(String(cause));
    });
    return () => { disposed = true; };
  }, [attempt]);
  const run = async (action: () => Promise<void>, success: string) => {
    setFeedback(undefined);
    try {
      await action();
      setFeedback(success);
    } catch (cause) {
      setFeedback(String(cause));
    }
  };
  return <section className="desk-panel ds-data ds-build">
    <div className="ds-diagnostic-heading">
      <div className="ds-build-title">
        <img src="/desk.svg" width={36} height={36} alt="" />
        <div><h2>CodexDock {build?.version ?? version}</h2>
          <p>{build ? buildLabel(build) + ' · 本机版' : '当前版本'}</p></div>
      </div>
      {build && <button type="button" className="ds-btn" onClick={() => void run(() => writeText(buildSummary(build)), '已复制版本、平台和完整校验值')}>
        <Copy />复制版本信息
      </button>}
    </div>
    {error && <div className="ds-error" role="alert">{error} <button className="ds-btn" onClick={() => {
      setError(undefined);
      setAttempt(attempt + 1);
    }}>重试</button></div>}
    {!build && !error && <p role="status">正在读取应用位置与构建标识…</p>}
    {build && <>
      {build.version !== version && <div role="alert" className="ds-error">应用与界面版本 {version} 不一致，请核对打开的应用。</div>}
      <dl className="ds-build-meta">
        <dt>应用位置</dt><dd><code>{build.path}</code>
          <button type="button" className="ds-btn" onClick={() => void run(() => revealItemInDir(build.path), '已在文件管理器中定位')}>
            <FolderOpen />定位应用
          </button>
        </dd>
        <dt>构建标识</dt><dd><code title={build.sha256}>{build.sha256.slice(0, 12)}</code><span>主程序 SHA-256 前 12 位</span></dd>
      </dl>
    </>}
    <DeskOnlineUpdate networkEnabled={networkEnabled} />
    {build?.platform === 'macos' && <LocalVersionSwitch current={build.version} />}
    {feedback && <p role="status" className="ds-build-feedback">{feedback}</p>}
    <h3>版本记录</h3>
    <p>更新或切换后，可在上方核对当前版本和应用位置。</p>
    {deskReleases.map(release => <details key={release.version} open={release.version === version}>
      <summary>{release.version} · {release.title}{release.version === (build?.version ?? version) && <span>当前版本</span>}</summary>
      <ul>{release.changes.map(change => <li key={change}>{change}</li>)}</ul>
    </details>)}
  </section>;
}

export default function DeskDiagnostics({ onOpen, networkEnabled }: { onOpen: (section: CheckSection) => void; networkEnabled?: boolean }) {
  return <><ConfigurationPanel onOpen={onOpen} /><BuildPanel networkEnabled={networkEnabled} /></>;
}
