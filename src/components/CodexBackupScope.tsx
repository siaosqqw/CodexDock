import { useCallback, useId, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useEscCloseTopmost } from '../hooks/useEscClose';
import { useModalFocusTrap } from '../hooks/useModalFocusTrap';
import { previewCodexBackup, type DataTransferSelection } from '../services/dataTransferService';
import {
  autoBackupModeToSelection, selectionToAutoBackupMode, type AutoBackupMode,
} from '../services/scheduledBackupService';

const modes: [AutoBackupMode, string][] = [
  ['accounts', '仅账号'],
  ['config', '仅配置'],
  ['full', '账号和配置'],
];

export function CodexBackupScope({ selection, onChange, disabled }: {
  selection: DataTransferSelection;
  onChange: (selection: DataTransferSelection) => void;
  disabled: boolean;
}) {
  const group = useId();
  return <div className="settings-transfer-selection-group">
    <div role="radiogroup" aria-label="备份内容" style={{ display: 'flex', flexWrap: 'wrap', gap: 12, fontSize: 13 }}>
      {modes.map(([mode, label]) => <label key={mode}>
        <input type="radio" name={group} checked={selectionToAutoBackupMode(selection) === mode}
          disabled={disabled} onChange={() => onChange(autoBackupModeToSelection(mode))} /> {label}
      </label>)}
    </div>
    <div className="settings-transfer-selection-desc">
      {selection.includeAccounts && '账号含登录凭据。'}
      {selection.includeConfig && '配置含账号分组、模型供应商、唤醒规则与预设、顶部布局、排序和刷新间隔。'}
      {selection.includeConfig && (selection.includeAccounts ? '含供应商密钥。' : '不含供应商密钥或自定义余额查询。')}
      文件未加密，不含会话。
    </div>
  </div>;
}

interface RestoreRequest {
  preview: ReturnType<typeof previewCodexBackup>;
  resolve: (selection: DataTransferSelection | null) => void;
}

export function useCodexRestorePreview() {
  const [request, setRequest] = useState<RestoreRequest>();
  const [selection, setSelection] = useState<DataTransferSelection>();
  const dialog = useRef<HTMLDivElement>(null);
  const titleId = useId();
  const ask = useCallback((content: string, legacyAccountsOnly = false) => {
    const preview = previewCodexBackup(content, legacyAccountsOnly);
    setSelection({ accountPlatform: 'codex', includeAccounts: preview.accountCount > 0, includeConfig: preview.groups !== undefined });
    return new Promise<DataTransferSelection | null>(resolve => setRequest({ preview, resolve }));
  }, []);
  const finish = (selected: DataTransferSelection | null) => {
    request?.resolve(selected);
    setRequest(undefined);
  };
  useModalFocusTrap(dialog, Boolean(request));
  useEscCloseTopmost(Boolean(request), () => finish(null), dialog);
  const modal = request && selection && createPortal(
    <div className="modal-overlay settings-backup-migration-confirm-overlay">
      <div className="modal settings-transfer-modal" ref={dialog} tabIndex={-1}
        role="dialog" aria-modal="true" aria-labelledby={titleId}>
        <div className="modal-header"><h2 id={titleId}>恢复预览</h2></div>
        <div className="modal-body settings-transfer-modal-body">
          {(request.preview.accountCount > 0 || request.preview.credentialProviders > 0) && <label className="settings-transfer-selection-item">
            <input type="checkbox" checked={selection.includeAccounts}
              disabled={!request.preview.accountCount && !selection.includeConfig}
              onChange={event => setSelection({ ...selection, includeAccounts: event.target.checked })} />
            <div className="settings-transfer-selection-copy">
              <div className="settings-transfer-selection-name">
                {request.preview.accountCount > 0 ? `${request.preview.accountCount} 个 Codex 账号` : '供应商凭据与绑定'}
              </div>
              <div className="settings-transfer-selection-desc">
                {request.preview.accountCount > 0 && '添加新账号，更新匹配账号的登录信息。其他平台数据将跳过。'}
                {request.preview.credentialProviders > 0 && selection.includeConfig &&
                  `包括 ${request.preview.credentialProviders} 个供应商的密钥、自定义余额查询或绑定。已删除的供应商将跳过。`}
              </div>
            </div>
          </label>}
          {request.preview.groups !== undefined && <label className="settings-transfer-selection-item">
            <input type="checkbox" checked={selection.includeConfig}
              onChange={event => setSelection({
                ...selection, includeConfig: event.target.checked,
                includeAccounts: (event.target.checked || request.preview.accountCount > 0) && selection.includeAccounts,
              })} />
            <div className="settings-transfer-selection-copy">
              <div className="settings-transfer-selection-name">
                {request.preview.groups} 个分组 · {request.preview.providers} 个供应商 · {request.preview.tasks} 条唤醒规则
              </div>
              <div className="settings-transfer-selection-desc">
                替换分组、唤醒规则与预设、排序、顶部布局和刷新间隔，合并供应商。唤醒总开关将关闭。
                {selection.includeAccounts ? '一并恢复备份里的供应商密钥。' : '保留本机供应商密钥。'}
              </div>
            </div>
          </label>}
          {request.preview.skippedConfig && <p className="settings-transfer-modal-desc">旧版全局配置将跳过。</p>}
          <p className="settings-transfer-modal-desc">
            {selection.includeConfig && '恢复前会先在本地保存所选内容的备份。'}
            不改动官方 Codex 配置、实例路径、会话及 WebDAV 设置。
          </p>
          <div className="settings-transfer-modal-actions">
            <button className="btn btn-secondary" onClick={() => finish(null)}>取消</button>
            <button className="btn btn-primary" disabled={!selection.includeAccounts && !selection.includeConfig}
              onClick={() => finish(selection)}>确认恢复</button>
          </div>
        </div>
      </div>
    </div>, document.body,
  );
  return { ask, modal };
}
