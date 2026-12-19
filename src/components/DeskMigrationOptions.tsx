import { useState } from 'react';
import { open } from '@tauri-apps/plugin-dialog';
import { FolderOpen } from 'lucide-react';

export interface DeskCopyOptions {
  externalSessionDirs: string[];
  proxyPreferences: boolean;
  launchArguments: boolean;
  recycleBin: boolean;
}

export const defaultDeskCopyOptions: DeskCopyOptions = {
  externalSessionDirs: [],
  proxyPreferences: false,
  launchArguments: false,
  recycleBin: false,
};

interface Props {
  includeSessions: boolean;
  options: DeskCopyOptions;
  onChange: (options: DeskCopyOptions) => void;
}

export function DeskMigrationOptions({ includeSessions, options, onChange }: Props) {
  const [error, setError] = useState<string>();
  const [choosing, setChoosing] = useState(false);
  async function choose() {
    setChoosing(true);
    setError(undefined);
    try {
      const paths = await open({ directory: true, multiple: true, title: '选择已登记的自定义多开实例根目录' });
      if (paths) onChange({ ...options, externalSessionDirs: [...new Set([...options.externalSessionDirs, ...paths])] });
    } catch (cause) {
      setError(String(cause));
    } finally {
      setChoosing(false);
    }
  }
  return <>
    {includeSessions && <div className="ds-actions">
      <button type="button" className="ds-btn" disabled={choosing} onClick={() => void choose()}>
        <FolderOpen />添加自定义实例目录
      </button>
      <p>请选择登记的实例根目录，恢复快照时无需另选。</p>
    </div>}
    {includeSessions && options.externalSessionDirs.map(path => <div className="ds-actions" key={path}>
      <code>{path}</code>
      <button type="button" className="ds-btn" onClick={() =>
        onChange({ ...options, externalSessionDirs: options.externalSessionDirs.filter(item => item !== path) })
      }>移除</button>
    </div>)}
    {error && <p role="alert">{error}</p>}
    <div className="ds-actions">
      <label><input type="checkbox" checked={options.recycleBin} onChange={event =>
        onChange({ ...options, recycleBin: event.target.checked })} /> 账号回收站{includeSessions && '和会话废纸篓'}</label>
      <label><input type="checkbox" checked={options.proxyPreferences} onChange={event =>
        onChange({ ...options, proxyPreferences: event.target.checked })} /> 代理偏好和直连名单</label>
      <label><input type="checkbox" checked={options.launchArguments} onChange={event =>
        onChange({ ...options, launchArguments: event.target.checked })} /> 启动参数清单</label>
    </div>
    {(options.proxyPreferences || options.launchArguments) &&
      <p>还原后代理默认关闭。启动参数只保存供核对，不会自动应用。以上内容可能包含敏感信息。</p>}
  </>;
}
