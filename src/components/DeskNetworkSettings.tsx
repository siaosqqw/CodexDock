import { useEffect, useState, type FormEvent } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { writeText } from '@tauri-apps/plugin-clipboard-manager';
import { openUrl } from '@tauri-apps/plugin-opener';

interface NetworkConfig {
  ws_enabled: boolean;
  ws_port: number;
  actual_port: number | null;
  report_enabled: boolean;
  report_port: number;
  report_actual_port: number | null;
  report_token: string;
}

interface SavedNetworkConfig {
  needsRestart: boolean;
  reportActualPort: number | null;
  reportError: string | null;
}

export function DeskNetworkSettings() {
  const [config, setConfig] = useState<NetworkConfig>();
  const [saved, setSaved] = useState<NetworkConfig>();
  const [error, setError] = useState<string>();
  const [message, setMessage] = useState<string>();
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    invoke<NetworkConfig>('get_network_config').then(value => {
      setSaved(value);
      setConfig(value);
    }).catch(cause => setError(String(cause)));
  }, []);

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!config) return;
    const data = new FormData(event.currentTarget);
    setBusy(true);
    setError(undefined);
    setMessage(undefined);
    try {
      const next = {
        ...config,
        ws_port: config.ws_enabled ? Number(data.get('wsPort')) : config.ws_port,
        report_port: config.report_enabled ? Number(data.get('reportPort')) : config.report_port,
        report_token: config.report_token.trim(),
      };
      const result = await invoke<SavedNetworkConfig>('save_network_config', {
        wsEnabled: next.ws_enabled,
        wsPort: next.ws_port,
        reportEnabled: next.report_enabled,
        reportPort: next.report_port,
        reportToken: next.report_token,
      });
      const applied = { ...next, report_actual_port: result.reportActualPort };
      setConfig(applied);
      setSaved(applied);
      if (result.reportError) setError('配置已保存，网页报表启动失败。' + result.reportError);
      else setMessage(result.needsRestart ? '已保存。WebSocket 变更在重启 CodexDock 后生效。' : '网络服务配置已保存。');
    } catch (cause) {
      setError(String(cause));
    } finally {
      setBusy(false);
    }
  }

  async function report(format: 'html' | 'md' | 'yaml') {
    if (!saved?.report_actual_port) return;
    const url = new URL('/report', 'http://127.0.0.1:' + saved.report_actual_port);
    url.searchParams.set('token', saved.report_token);
    setError(undefined);
    setMessage(undefined);
    try {
      if (format === 'html') {
        url.searchParams.set('render', 'true');
        await openUrl(url.href);
      } else {
        url.searchParams.set('format', format);
        await writeText(url.href);
        setMessage('已复制含访问令牌的本机报表链接，请妥善保管。');
      }
    } catch (cause) {
      setError(String(cause));
    }
  }

  return <form className="desk-panel ds-data" onSubmit={save}>
    <h2>本机网络服务</h2>
    <p>网页报表只在本机开放，显示 Codex 账号的用量和重置时间。链接含访问令牌。</p>
    {config && <fieldset disabled={busy} className="ds-import-options">
      <div className="ds-actions">
        <label><input type="checkbox" checked={config.report_enabled}
          onChange={e => setConfig({ ...config, report_enabled: e.target.checked })} /> 网页额度报表</label>
        {config.report_enabled && <>
          <label className="ds-number">报表端口<input className="settings-input" type="number" min={1} max={65535}
            required name="reportPort" defaultValue={config.report_port} /></label>
          <label className="ds-report-token">访问令牌
            <input type="password" autoComplete="off" className="settings-input" aria-label="报表访问令牌"
              required value={config.report_token} onChange={e => setConfig({ ...config, report_token: e.target.value })} />
          </label>
          <button type="button" className="ds-btn" onClick={() => setConfig({ ...config, report_token: crypto.randomUUID() })}>生成新令牌</button>
        </>}
      </div>
      {saved?.report_enabled && saved.report_actual_port && <div className="ds-actions">
        <span>当前端口 {saved.report_actual_port}</span>
        <button type="button" className="ds-btn" onClick={() => void report('html')}>打开报表</button>
        <button type="button" className="ds-btn" onClick={() => void report('md')}>复制 Markdown 链接</button>
        <button type="button" className="ds-btn" onClick={() => void report('yaml')}>复制 YAML 链接</button>
      </div>}
      <div className="ds-actions">
        <label><input type="checkbox" checked={config.ws_enabled}
          onChange={e => setConfig({ ...config, ws_enabled: e.target.checked })} /> WebSocket 服务</label>
        {config.ws_enabled && <label className="ds-number">WebSocket 端口<input type="number" className="settings-input"
          min={1} max={65535} required name="wsPort" defaultValue={config.ws_port} /></label>}
        {config.actual_port && <span>当前端口 {config.actual_port}</span>}
      </div>
      <div className="ds-actions"><button type="submit" className="ds-btn ds-accent">保存网络服务配置</button></div>
    </fieldset>}
    {message && <p role="status">{message}</p>}
    {error && <div className="ds-error" role="alert">{error}</div>}
  </form>;
}
