import { useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { open } from '@tauri-apps/plugin-dialog';
import { DeskMigrationOptions, defaultDeskCopyOptions } from './DeskMigrationOptions';
import { DatabaseBackup, FolderOpen } from 'lucide-react';
import { SettingsAccountTransferSection } from './SettingsAccountTransferSection';
import { SettingsWebdavSyncSection } from './SettingsWebdavSyncSection';

interface DeskBackupReceipt {
  directory: string;
  skippedSessionDirs: string[];
  skippedTrash: number;
}

function DatabaseBackupSection() {
  const [includeSessions, setIncludeSessions] = useState(false);
  const [options, setOptions] = useState(defaultDeskCopyOptions);
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState<DeskBackupReceipt>();
  const [error, setError] = useState<string>();

  async function backup() {
    setBusy(true);
    setError(undefined);
    try {
      const directory = await open({ directory: true, title: '选择 Codex 数据库备份的保存目录' });
      if (directory === null) return;
      setSaved(undefined);
      setSaved(await invoke<DeskBackupReceipt>('desk_backup_database', { directory, includeSessions, options }));
    } catch (cause) {
      setError(String(cause));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="desk-panel ds-data">
      <h2><DatabaseBackup size={17} />Codex 数据库备份</h2>
      <p>将账号、分组、实例绑定、模型供应商、代理、API 服务、SSH 主机清单、重置券记录和唤醒设置保存到新文件夹。备份含凭据，请妥善保管。</p>
      <fieldset disabled={busy} className="ds-import-options">
        <label>
          <input type="checkbox" checked={includeSessions} onChange={event => {
            setIncludeSessions(event.target.checked);
            if (!event.target.checked) setOptions({ ...options, externalSessionDirs: [] });
          }} />
          包含本机官方 Codex 和库内多开实例的会话
        </label>
        <DeskMigrationOptions includeSessions={includeSessions} options={options} onChange={setOptions} />
        <p>恢复时为官方会话创建独立副本。SSH 主机不含私钥，切号同步需重新启用。</p>
        <div className="ds-actions">
          <button className="ds-btn ds-accent" onClick={() => void backup()}>
            <FolderOpen />{busy ? '正在准备备份…' : '备份 Codex 数据库'}
          </button>
        </div>
      </fieldset>
      {saved && <div className="ds-feedback" role="status">
        备份已保存到 <code>{saved.directory}</code>
        {saved.skippedSessionDirs.length > 0 && <p>未包含以下自定义实例的会话，添加目录后可重新备份。</p>}
        {saved.skippedSessionDirs.map(dir => <p key={dir}><code>{dir}</code></p>)}
        {saved.skippedTrash > 0 && <p>另有 {saved.skippedTrash} 条废纸篓记录没有对应实例，已跳过。</p>}
      </div>}
      {error && <div className="ds-error" role="alert">{error}</div>}
      <p>恢复时，前往「通用与数据」，勾选需要恢复的项目。点击「选择数据目录」并选中备份文件夹，预览后点击「创建独立副本并切换」，再重启 CodexDock。新库默认关闭 API 服务和自动化任务。</p>
    </section>
  );
}

export default function DeskBackupSettings() {
  return <>
    <DatabaseBackupSection />
    <SettingsAccountTransferSection />
    <SettingsWebdavSyncSection />
  </>;
}
