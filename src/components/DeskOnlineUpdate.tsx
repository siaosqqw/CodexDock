import { useEffect, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { openUrl } from '@tauri-apps/plugin-opener';
import { ArrowUpRight, Download, RefreshCw } from 'lucide-react';
import { checkForUpdate, installUpdate, useUpdateCheck, type InstallProgress } from '../desk/onlineUpdate';

type Preferences = { auto_check: boolean };

export function DeskOnlineUpdate({ networkEnabled }: { networkEnabled?: boolean }) {
  const check = useUpdateCheck();
  const [preferences, setPreferences] = useState<Preferences>();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string>();
  const [progress, setProgress] = useState<InstallProgress>();
  const installation = useRef<AbortController | null>(null);
  useEffect(() => {
    let disposed = false;
    void invoke<Preferences>('get_update_settings').then(result => {
      if (!disposed) setPreferences(result);
    }).catch(cause => {
      if (!disposed) setError(String(cause));
    });
    return () => {
      disposed = true;
      installation.current?.abort();
    };
  }, []);

  async function savePreference(autoCheck: boolean) {
    setSaving(true);
    setError(undefined);
    try {
      setPreferences(await invoke<Preferences>('patch_update_settings', { autoCheck }));
    } catch (cause) {
      setError(String(cause));
    } finally {
      setSaving(false);
    }
  }

  async function start(rid: number) {
    if (installation.current) return;
    const controller = new AbortController();
    installation.current = controller;
    setError(undefined);
    try {
      await installUpdate(rid, controller.signal, setProgress);
    } catch (cause) {
      if (!controller.signal.aborted) {
        setError(String(cause));
        setProgress(undefined);
      }
    } finally {
      if (installation.current === controller) installation.current = null;
    }
  }

  function cancelWaiting() {
    installation.current?.abort();
    installation.current = null;
    setProgress(undefined);
  }

  return <div className="ds-version-switch ds-online-update">
    <div className="ds-diagnostic-heading">
      <div><strong>在线更新</strong>
        <p>检查 GitHub 发布的版本。确认更新后才会下载、验证签名并重启 CodexDock。</p>
      </div>
      <button type="button" className="ds-btn" disabled={check.status === 'checking' || !!progress}
        onClick={() => { setError(undefined); void checkForUpdate(false); }}>
        <RefreshCw />{check.status === 'checking' ? '正在检查…' : '检查更新'}
      </button>
    </div>
    {preferences && <div className="ds-update-options">
      <label><input type="checkbox" disabled={saving} checked={preferences.auto_check}
        onChange={event => void savePreference(event.target.checked)} /> 启动时检查更新</label>
      {preferences.auto_check && <span>{networkEnabled === false
        ? '已暂停，可在「网络与命令行」允许后台联网。' : '每小时最多自动检查一次。'}</span>}
    </div>}
    {check.status === 'current' && <p className="ds-version-impact" role="status">已是最新版本</p>}
    {check.status === 'manual' && <>
      <p className="ds-version-impact" role="status">{check.reason}</p>
      {check.kind === 'portable' && <p className="ds-update-notes">
        便携版不会直接覆盖正在运行的目录。请下载最新 ZIP，退出 CodexDock 后解压并替换原目录中的文件。
      </p>}
    </>}
    {check.status === 'failed' && <div className="ds-error" role="alert">{check.message}</div>}
    {check.status === 'available' && <>
      <p className="ds-version-impact" role="status">发现新版本 CodexDock {check.version}</p>
      {check.notes && <div className="ds-update-notes">{check.notes}</div>}
      {!progress && <p>安装前会等所有 API 请求结束。重启期间 API 服务会短暂停止。</p>}
      {progress?.status === 'downloading' && <p role="status">{progress.percent === 100
        ? '下载完成，正在验证签名…' : '正在下载更新包' + (progress.percent ? ' ' + progress.percent + '%' : '…')}</p>}
      {progress?.status === 'waiting' && <p role="status">{progress.activeTurns
        ? '仍有 ' + progress.activeTurns + ' 条对话请求。' : '正在等待 API 请求和结果发送结束。'}空闲后将安装并重启，离开此页会取消等待。</p>}
      {progress?.status === 'installing' && <p role="status">签名验证通过，正在安装更新…</p>}
      {progress?.status === 'restarting' && <p role="status">安装完成，正在重新打开 CodexDock…</p>}
    </>}
    {error && <div className="ds-error" role="alert">{error}</div>}
    <div className="ds-switch-actions">
      {progress?.status === 'waiting' && <button type="button" className="ds-btn" onClick={cancelWaiting}>取消等待</button>}
      {!progress && <>
        <button type="button" className="ds-btn"
          onClick={() => void openUrl('https://github.com/siaosqqw/CodexDock/releases/latest').catch(cause => setError(String(cause)))}>
          {check.status === 'manual' && check.kind === 'portable' ? '下载新版 ZIP' : 'GitHub 发布页'}<ArrowUpRight />
        </button>
        {check.status === 'available' && <button type="button" className="ds-btn ds-accent" onClick={() => void start(check.rid)}>
          <Download />下载更新并重启
        </button>}
      </>}
    </div>
  </div>;
}
