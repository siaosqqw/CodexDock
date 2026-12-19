import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ChevronRight, Cloud, Download, RefreshCw, RotateCcw, Trash2, Upload } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { useCodexAccountStore } from '../stores/useCodexAccountStore';
import { useCodexRestorePreview } from './CodexBackupScope';
import {
  backupMaintenanceWarning,
  createManagedBackup,
  getAutoBackupSettings,
  getSelectionFromAutoBackupSettings,
  restoreCodexBackup,
} from '../services/scheduledBackupService';
import {
  WEBDAV_SYNC_STATE_CHANGED_EVENT,
  WebdavBackupFileEntry,
  WebdavSyncSettings,
  deleteWebdavBackupFile,
  getWebdavSyncSettings,
  listWebdavBackupFiles,
  readWebdavBackupFile,
  saveWebdavSyncSettings,
  testWebdavSyncConnection,
  uploadAutoBackupToWebdav,
} from '../services/webdavSyncService';

type WebdavFeedbackTone = 'loading' | 'success' | 'error';

interface WebdavFeedback {
  tone: WebdavFeedbackTone;
  text: string;
}

interface GroupedWebdavBackup {
  id: string;
  display_name: string;
  zip_file?: WebdavBackupFileEntry;
  json_file?: WebdavBackupFileEntry;
  modified_at: string | null;
  size_bytes: number;
}

function getBackupBaseName(fileName: string): string {
  return fileName.replace(/\.json$|\.zip$/, '');
}

function normalizeError(error: unknown): string {
  const msg = String(error).replace(/^Error:\s*/, '');
  // 针对坚果云等 WebDAV 服务的祖先目录不存在报错进行友好提示
  if (msg.includes('AncestorsNotFound') || msg.includes('The ancestors of this location does not found')) {
    return `${msg}\n\n提示：检测到祖先目录不存在。如果您使用坚果云 WebDAV，坚果云限制了不能在根目录下直接创建文件夹，请确认您的“远端目录”是否填写正确。例如应填写为已存在的同步文件夹路径，如“我的坚果云/cockpit-tools”；或者先在坚果云网页端创建一个名为“cockpit-tools”的同步文件夹，然后在这里将远端目录填为“cockpit-tools”。`;
  }
  return msg;
}

function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes >= 10 * 1024 ? 0 : 1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(bytes >= 10 * 1024 * 1024 ? 0 : 1)} MB`;
}

function formatRemoteTime(value: string | null | undefined, fallback: string): string {
  if (!value) return fallback;
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return value;
  return date.toLocaleString();
}

export function SettingsWebdavSyncSection() {
  const { t } = useTranslation();
  const { ask: previewRestore, modal: restoreModal } = useCodexRestorePreview();

  const [settings, setSettings] = useState<WebdavSyncSettings | null>(null);
  const [url, setUrl] = useState('https://dav.jianguoyun.com/dav/');
  const [username, setUsername] = useState('');
  const [passwordInput, setPasswordInput] = useState('');
  const [remoteDir, setRemoteDir] = useState('codexdock');
  const [retentionInput, setRetentionInput] = useState('15');
  const [remoteFiles, setRemoteFiles] = useState<WebdavBackupFileEntry[]>([]);
  const [showAllRemote, setShowAllRemote] = useState(false);

  const groupedRemoteFiles = useMemo(() => {
    const groups: Record<string, GroupedWebdavBackup> = {};
    for (const file of remoteFiles) {
      const id = getBackupBaseName(file.file_name);
      if (!groups[id]) {
        groups[id] = {
          id,
          display_name: file.file_name,
          modified_at: file.modified_at,
          size_bytes: 0,
        };
      }
      const group = groups[id];
      if (file.file_kind === 'zip') {
        group.zip_file = file;
        group.display_name = file.file_name;
      } else {
        group.json_file = file;
      }
      if (file.modified_at && (!group.modified_at || new Date(file.modified_at) > new Date(group.modified_at))) {
        group.modified_at = file.modified_at;
      }
      group.size_bytes += file.size_bytes;
    }
    return Object.values(groups).sort((a, b) => {
      const timeA = a.modified_at ? new Date(a.modified_at).getTime() : 0;
      const timeB = b.modified_at ? new Date(b.modified_at).getTime() : 0;
      return timeB - timeA;
    });
  }, [remoteFiles]);

  const visibleGroups = showAllRemote ? groupedRemoteFiles : groupedRemoteFiles.slice(0, 3);
  const [feedback, setFeedback] = useState<WebdavFeedback | null>(null);
  const [isRemoteExpanded, setIsRemoteExpanded] = useState(false);
  const isRemoteExpandedRef = useRef(isRemoteExpanded);

  useEffect(() => {
    isRemoteExpandedRef.current = isRemoteExpanded;
  }, [isRemoteExpanded]);
  const [settingsLoading, setSettingsLoading] = useState(true);
  const [remoteLoading, setRemoteLoading] = useState(false);
  const [testing, setTesting] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [restoringFile, setRestoringFile] = useState<string | null>(null);
  const [deletingFile, setDeletingFile] = useState<string | null>(null);
  const [syncingLatest, setSyncingLatest] = useState(false);

  const applySettings = useCallback((next: WebdavSyncSettings) => {
    setSettings(next);
    setUrl(next.url);
    setUsername(next.username);
    setRemoteDir(next.remote_dir);
    setRetentionInput(String(next.retention_days));
    setPasswordInput('');
  }, []);

  const loadRemoteFiles = useCallback(async () => {
    setRemoteLoading(true);
    try {
      const files = await listWebdavBackupFiles();
      setRemoteFiles(files);
    } catch (error) {
      setRemoteFiles([]);
      setFeedback({
        tone: 'error',
        text: t('settings.webdav.feedback.listFailed', {
          error: normalizeError(error),
          defaultValue: '加载远端备份失败：{{error}}',
        }),
      });
    } finally {
      setRemoteLoading(false);
    }
  }, [t]);

  const loadSettings = useCallback(async () => {
    setSettingsLoading(true);
    try {
      const next = await getWebdavSyncSettings();
      applySettings(next);
      if (next.has_password && next.username.trim() && isRemoteExpandedRef.current) {
        await loadRemoteFiles();
      }
    } catch (error) {
      setFeedback({
        tone: 'error',
        text: t('settings.webdav.feedback.loadSettingsFailed', {
          error: normalizeError(error),
          defaultValue: '加载 WebDAV 设置失败：{{error}}',
        }),
      });
    } finally {
      setSettingsLoading(false);
    }
  }, [applySettings, loadRemoteFiles, t]);

  useEffect(() => {
    void loadSettings();
  }, [loadSettings]);

  useEffect(() => {
    const handleStateChanged = () => {
      void loadSettings();
    };
    window.addEventListener(WEBDAV_SYNC_STATE_CHANGED_EVENT, handleStateChanged);
    return () => window.removeEventListener(WEBDAV_SYNC_STATE_CHANGED_EVENT, handleStateChanged);
  }, [loadSettings]);

  const hasUsableSavedCredential = Boolean(settings?.has_password && settings.username.trim());
  const syncActive = Boolean(settings?.enabled && hasUsableSavedCredential);
  const destinationChanged = settings && (
    url !== settings.url || username !== settings.username || remoteDir !== settings.remote_dir
  );

  const toggleSync = async (enabled: boolean) => {
    if (!settings) return;
    if (enabled && !window.confirm(
      `启用 WebDAV 后，定期备份会按选定范围将账号或配置压缩包上传至 ${settings.url} 的 ${settings.remote_dir} 目录。压缩包未加密，可能包含登录凭据及供应商密钥。过期的 CodexDock 备份会按保留天数清理。是否继续？`
    )) return;
    setTesting(true);
    try {
      const next = await saveWebdavSyncSettings({
        enabled,
        url: settings.url,
        username: settings.username,
        remoteDir: settings.remote_dir,
        retentionDays: settings.retention_days,
      });
      applySettings(next);
      setFeedback({ tone: 'success', text: enabled ? 'WebDAV 备份同步已启用' : 'WebDAV 备份同步已停用' });
    } catch (error) {
      setFeedback({ tone: 'error', text: normalizeError(error) });
    } finally {
      setTesting(false);
    }
  };

  const persistSettings = useCallback(async () => {
    if (settings?.has_password && url !== settings.url && !passwordInput.trim()) {
      throw new Error('更换 WebDAV 地址后，请重新填写应用密码');
    }
    let parsedRetention = parseInt(retentionInput, 10);
    if (!Number.isInteger(parsedRetention) || parsedRetention < 1 || parsedRetention > 365) {
      parsedRetention = Math.max(1, Math.min(365, parsedRetention || 15));
      setRetentionInput(String(parsedRetention));
    }

    const next = await saveWebdavSyncSettings({
      enabled: syncActive && !destinationChanged,
      url,
      username,
      password: passwordInput.trim() ? passwordInput : null,
      remoteDir,
      retentionDays: parsedRetention,
    });
    applySettings(next);
    return next;
  }, [applySettings, destinationChanged, passwordInput, remoteDir, retentionInput, settings, syncActive, url, username]);

  const handleTestAndSave = useCallback(async () => {
    setTesting(true);
    setFeedback({
      tone: 'loading',
      text: t('settings.webdav.feedback.testingAndSaving', {
        defaultValue: '正在保存并测试 WebDAV 连接...',
      }),
    });
    try {
      const next = await persistSettings();
      const result = await testWebdavSyncConnection({
        url,
        username,
        password: passwordInput.trim() ? passwordInput : null,
        remoteDir,
      });
      if (result.ok) {
        setFeedback({
          tone: 'success',
          text: t('settings.webdav.feedback.saveAndTestSuccess', {
            defaultValue: '配置已保存，连接测试成功！',
          }),
        });
        if (isRemoteExpandedRef.current && next.has_password && next.username.trim()) {
          await loadRemoteFiles();
        }
      } else {
        setFeedback({
          tone: 'error',
          text: t('settings.webdav.feedback.saveSuccessTestFailed', {
            message: result.message,
            defaultValue: '配置已保存，但连接测试失败：{{message}}',
          }),
        });
      }
    } catch (error) {
      setFeedback({
        tone: 'error',
        text: t('settings.webdav.feedback.saveAndTestFailed', {
          error: normalizeError(error),
          defaultValue: '保存并测试连接失败：{{error}}',
        }),
      });
    } finally {
      setTesting(false);
    }
  }, [passwordInput, remoteDir, url, username, persistSettings, loadRemoteFiles, t]);

  const handleUploadNow = useCallback(async () => {
    setUploading(true);
    setFeedback({
      tone: 'loading',
      text: t('settings.webdav.feedback.uploading', {
        defaultValue: '正在生成并上传备份...',
      }),
    });
    let saved: string | undefined;
    try {
      const backupSettings = await getAutoBackupSettings();
      const backup = await createManagedBackup({
        trigger: 'manual',
        selection: getSelectionFromAutoBackupSettings(backupSettings),
        retentionDays: backupSettings.retention_days,
        markAsLastRun: false,
      });
      saved = backup.file_name;
      const result = await uploadAutoBackupToWebdav(backup.file_name);
      await loadSettings();
      setFeedback({
        tone: 'success',
        text: [t('settings.webdav.feedback.uploadSuccess', {
          count: result.uploaded_files.length,
          deleted: result.deleted_files.length,
          defaultValue: '已上传 {{count}} 个文件，清理 {{deleted}} 个远端过期备份',
        }), backupMaintenanceWarning(t, backup)].filter(Boolean).join(' · '),
      });
    } catch (error) {
      setFeedback({
        tone: 'error',
        text: saved
          ? `本地已保存 ${saved}。WebDAV 同步未完成，可在「定期备份」的文件列表中补传。${normalizeError(error)}`
          : `本地备份失败，未上传。${normalizeError(error)}`,
      });
    } finally {
      setUploading(false);
    }
  }, [loadSettings, t]);

  const handleRefreshRemoteFiles = useCallback(async () => {
    setFeedback(null);
    await loadRemoteFiles();
  }, [loadRemoteFiles]);

  const toggleRemoteExpanded = useCallback(() => {
    setIsRemoteExpanded((prev) => {
      const next = !prev;
      if (next) {
        void loadRemoteFiles();
      }
      return next;
    });
  }, [loadRemoteFiles]);

  const previewAndRestore = useCallback(async (fileName: string) => {
    const content = await readWebdavBackupFile(fileName);
    const selection = await previewRestore(content, fileName.startsWith('cockpit_'));
    if (!selection) {
      setFeedback(null);
      return;
    }
    const result = await restoreCodexBackup(content, selection);
    const store = useCodexAccountStore.getState();
    await Promise.all([store.fetchAccounts(), store.fetchCurrentAccount()]);
    const failure = result.account_result?.details.find(item => item.error);
    if (failure?.error) throw new Error(failure.error);
    if (!result.imported_account_count && !result.config_result?.applied) {
      throw new Error('未恢复任何 Codex 数据');
    }
    const config = result.config_result;
    const parts = [
      result.imported_account_count > 0 && `已导入 ${result.imported_account_count} 个 Codex 账号`,
      config?.applied && '配置已恢复，唤醒已暂停，请重启 CodexDock 后核对设置',
      config?.skipped_deleted_provider_count && `已跳过 ${config.skipped_deleted_provider_count} 个本机已删除的供应商`,
      config && config.unresolved_account_ref_count > 0 && `已跳过 ${config.unresolved_account_ref_count} 个未匹配的账号绑定`,
    ];
    setFeedback({ tone: 'success', text: parts.filter(Boolean).join(' · ') });
  }, [previewRestore]);

  const handleRestore = useCallback(
    async (group: GroupedWebdavBackup) => {
      const fileToRestore = group.zip_file ?? group.json_file;
      if (!fileToRestore) return;
      setRestoringFile(group.id);
      setFeedback({
        tone: 'loading',
        text: t('settings.webdav.feedback.restoring', {
          defaultValue: '正在读取远端备份并导入...',
        }),
      });
      try {
        await previewAndRestore(fileToRestore.file_name);
      } catch (error) {
        setFeedback({
          tone: 'error',
          text: t('common.shared.import.failedMsg', {
            error: normalizeError(error),
            defaultValue: '导入失败：{{error}}',
          }),
        });
      } finally {
        setRestoringFile(null);
      }
    },
    [previewAndRestore, t],
  );

  const handleDelete = useCallback(
    async (group: GroupedWebdavBackup) => {
      if (!window.confirm(t('settings.webdav.deleteConfirm', {
        name: group.display_name,
        defaultValue: '确认删除远端备份 {{name}}？',
      }))) {
        return;
      }
      setDeletingFile(group.id);
      try {
        if (group.zip_file) {
          await deleteWebdavBackupFile(group.zip_file.file_name);
        }
        if (group.json_file) {
          await deleteWebdavBackupFile(group.json_file.file_name);
        }
        await loadRemoteFiles();
        setFeedback({
          tone: 'success',
          text: t('settings.webdav.feedback.deleteSuccess', {
            defaultValue: '远端备份已删除',
          }),
        });
      } catch (error) {
        setFeedback({
          tone: 'error',
          text: t('settings.webdav.feedback.deleteFailed', {
            error: normalizeError(error),
            defaultValue: '删除远端备份失败：{{error}}',
          }),
        });
      } finally {
        setDeletingFile(null);
      }
    },
    [loadRemoteFiles, t],
  );

  const handleSyncConfigLatest = useCallback(async () => {
    setSyncingLatest(true);
    setFeedback({
      tone: 'loading',
      text: '正在读取远端最新 CodexDock 备份…',
    });
    try {
      const files = await listWebdavBackupFiles();
      setRemoteFiles(files);

      const latestBackup = files
        .filter(f => f.file_name.startsWith('codexdock_'))
        .sort((a, b) => {
          const timeA = a.modified_at ? new Date(a.modified_at).getTime() : 0;
          const timeB = b.modified_at ? new Date(b.modified_at).getTime() : 0;
          return timeB - timeA;
        })[0];

      if (!latestBackup) {
        setFeedback({
          tone: 'error',
          text: t('settings.webdav.feedback.noRemoteBackup', {
            defaultValue: '远端未发现可同步的备份文件',
          }),
        });
        return;
      }

      await previewAndRestore(latestBackup.file_name);
    } catch (error) {
      setFeedback({
        tone: 'error',
        text: t('settings.webdav.feedback.syncFailed', {
          error: normalizeError(error),
          defaultValue: '同步最新配置失败：{{error}}',
        }),
      });
    } finally {
      setSyncingLatest(false);
    }
  }, [previewAndRestore, t]);

  const busy = testing || uploading || remoteLoading || restoringFile !== null || deletingFile !== null || syncingLatest;
  const passwordPlaceholder = settings?.has_password
    ? t('settings.webdav.passwordSavedPlaceholder', {
        defaultValue: '已保存，留空保持不变',
      })
    : t('settings.webdav.passwordPlaceholder', {
        defaultValue: '坚果云第三方应用密码',
      });
  const lastUploadText = useMemo(() => {
    const time = formatRemoteTime(
      settings?.last_upload_at,
      t('settings.webdav.never', { defaultValue: '尚未同步' }),
    );
    return settings?.last_upload_file_name ? `${time} · ${settings.last_upload_file_name}` : time;
  }, [settings?.last_upload_at, settings?.last_upload_file_name, t]);
  const lastDownloadText = useMemo(() => {
    const time = formatRemoteTime(
      settings?.last_download_at,
      t('settings.webdav.never', { defaultValue: '尚未恢复' }),
    );
    return settings?.last_download_file_name ? `${time} · ${settings.last_download_file_name}` : time;
  }, [settings?.last_download_at, settings?.last_download_file_name, t]);

  return (
    <>
      {restoreModal}
      <div className="group-title">{t('settings.webdav.groupTitle', 'WebDAV 同步')}</div>
      <div className="settings-group">
        <div className="settings-row">
          <div className="row-label">
            <div className="row-title">启用 WebDAV 备份同步</div>
            <div className="row-desc">先测试并保存配置，再手动开启。按「定期备份」选择的范围上传未加密 ZIP，可能含账号凭据和供应商密钥。更换地址、账号或目录后需重新开启。</div>
          </div>
          <div className="row-control">
            <label className="switch">
              <input type="checkbox" aria-label="启用 WebDAV 备份同步" checked={syncActive}
                disabled={settingsLoading || busy || !hasUsableSavedCredential || Boolean(destinationChanged)}
                onChange={event => void toggleSync(event.target.checked)} />
              <span className="slider" />
            </label>
          </div>
        </div>
        <div className="settings-row">
          <div className="row-label">
            <div className="row-title">{t('settings.webdav.urlTitle', '服务地址')}</div>
            <div className="row-desc">{t('settings.webdav.urlDesc', '坚果云默认地址：https://dav.jianguoyun.com/dav/')}</div>
          </div>
          <div className="row-control row-control--grow" style={{ maxWidth: '240px' }}>
            <input
              className="settings-select settings-select--input-mode settings-webdav-input"
              style={{ width: '100%' }}
              value={url}
              disabled={settingsLoading || busy}
              onChange={(event) => setUrl(event.target.value)}
            />
          </div>
        </div>

        <div className="settings-webdav-grid-row" style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', borderBottom: '1px solid var(--border-light)' }}>
          <div className="settings-row" style={{ borderBottom: 'none', paddingRight: '24px' }}>
            <div className="row-label" style={{ minWidth: 'auto' }}>
              <div className="row-title">{t('settings.webdav.usernameTitle', '账号')}</div>
              <div className="row-desc">{t('settings.webdav.usernameDesc', '坚果云使用账号邮箱。')}</div>
            </div>
            <div className="row-control row-control--grow" style={{ maxWidth: '240px' }}>
              <input
                className="settings-select settings-select--input-mode settings-webdav-input"
                style={{ width: '100%' }}
                value={username}
                disabled={settingsLoading || busy}
                placeholder={t('settings.webdav.usernamePlaceholder', '邮箱或用户名')}
                onChange={(event) => setUsername(event.target.value)}
              />
            </div>
          </div>
          <div className="settings-row" style={{ borderBottom: 'none', paddingLeft: '24px', borderLeft: '1px solid var(--border-light)' }}>
            <div className="row-label" style={{ minWidth: 'auto' }}>
              <div className="row-title">{t('settings.webdav.remoteDirTitle', '远端目录')}</div>
              <div className="row-desc">仅清理此目录中的 CodexDock 备份。要读取旧版备份，请选择原目录。</div>
            </div>
            <div className="row-control row-control--grow" style={{ maxWidth: '240px' }}>
              <input
                className="settings-select settings-select--input-mode settings-webdav-input"
                style={{ width: '100%' }}
                value={remoteDir}
                disabled={settingsLoading || busy}
                onChange={(event) => setRemoteDir(event.target.value)}
              />
            </div>
          </div>
        </div>

        <div className="settings-webdav-grid-row" style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', borderBottom: '1px solid var(--border-light)' }}>
          <div className="settings-row" style={{ borderBottom: 'none', paddingRight: '24px' }}>
            <div className="row-label" style={{ minWidth: 'auto' }}>
              <div className="row-title">{t('settings.webdav.passwordTitle', '应用密码')}</div>
              <div className="row-desc">{t('settings.webdav.passwordDesc', '保存到本地配置；留空会保留已保存密码。')}</div>
            </div>
            <div className="row-control row-control--grow settings-webdav-password-control" style={{ maxWidth: '240px' }}>
              <input
                type="password"
                className="settings-select settings-select--input-mode settings-webdav-input"
                style={{ width: '100%' }}
                value={passwordInput}
                disabled={settingsLoading || busy}
                placeholder={passwordPlaceholder}
                onChange={(event) => setPasswordInput(event.target.value)}
              />
            </div>
          </div>
          <div className="settings-row" style={{ borderBottom: 'none', paddingLeft: '24px', borderLeft: '1px solid var(--border-light)' }}>
            <div className="row-label" style={{ minWidth: 'auto' }}>
              <div className="row-title">{t('settings.webdav.retentionTitle', '云端保留天数')}</div>
              <div className="row-desc">{t('settings.webdav.retentionDesc', '云端超过天数的备份会在下次同步时自动清理。')}</div>
            </div>
            <div className="row-control row-control--grow" style={{ maxWidth: '240px' }}>
              <div className="settings-inline-input settings-backup-retention-input" style={{ width: '100%' }}>
                <input
                  type="number"
                  min={1}
                  max={365}
                  className="settings-select settings-select--input-mode settings-select--with-unit settings-webdav-input"
                  style={{ width: '100%' }}
                  value={retentionInput}
                  disabled={settingsLoading || busy}
                  onChange={(event) =>
                    setRetentionInput(event.target.value.replace(/[^\d]/g, ''))
                  }
                />
                <span className="settings-input-unit">
                  {t('settings.webdav.retentionUnit', '天')}
                </span>
              </div>
            </div>
          </div>
        </div>

        <div className="settings-row settings-row--align-start">
          <div className="row-label">
            <div className="row-title">{t('settings.webdav.statusTitle', '同步状态')}</div>
            <div className="row-desc">{t('settings.webdav.statusDesc', '远端恢复需要手动选择备份，不会静默覆盖本地数据。')}</div>
            <div className="settings-backup-inline-meta">
              {t('settings.webdav.lastUpload', {
                time: lastUploadText,
                defaultValue: '最近上传：{{time}}',
              })}
              <br />
              {t('settings.webdav.lastDownload', {
                time: lastDownloadText,
                defaultValue: '最近恢复：{{time}}',
              })}
            </div>
          </div>
          <div className="row-control settings-webdav-actions">
            <button className="btn btn-secondary" disabled={settingsLoading || busy} onClick={() => void handleTestAndSave()}>
              {testing ? <RefreshCw size={16} className="loading-spinner" /> : <Cloud size={16} />}
              {t('settings.webdav.testAction', '测试/保存配置')}
            </button>
            <button
              className="btn btn-primary"
              disabled={settingsLoading || busy || !syncActive || Boolean(destinationChanged)}
              onClick={() => void handleUploadNow()}
            >
              {uploading ? <RefreshCw size={16} className="loading-spinner" /> : <Upload size={16} />}
              {t('settings.webdav.uploadAction', '生成并上传')}
            </button>
            <button
              className="btn btn-secondary"
              disabled={settingsLoading || busy || !hasUsableSavedCredential}
              onClick={() => void handleSyncConfigLatest()}
            >
              {syncingLatest ? <RefreshCw size={16} className="loading-spinner" /> : <RefreshCw size={16} />}
              恢复最新 CodexDock 备份
            </button>
          </div>
        </div>

        {feedback && (
          <div className="settings-transfer-feedback-wrap">
            <div className={`add-feedback ${feedback.tone}`}>{feedback.text}</div>
          </div>
        )}

        <div
          className="settings-row settings-row--align-start settings-row--no-border settings-webdav-remote-header"
          style={{ cursor: 'pointer', userSelect: 'none' }}
          onClick={hasUsableSavedCredential ? toggleRemoteExpanded : undefined}
        >
          <div className="row-label">
            <div className="row-title" style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
              <span className={`settings-webdav-chevron ${isRemoteExpanded ? 'expanded' : ''}`}>
                <ChevronRight size={16} />
              </span>
              {t('settings.webdav.remoteListTitle', '远端备份')}
            </div>
            <div className="row-desc">可预览后恢复。旧版 Cockpit 文件仅可读取其中的 Codex 账号。</div>
          </div>
          <div className="row-control" onClick={(e) => e.stopPropagation()}>
            {isRemoteExpanded && (
              <button
                className="btn btn-secondary"
                disabled={settingsLoading || busy || !hasUsableSavedCredential}
                onClick={() => void handleRefreshRemoteFiles()}
              >
                {remoteLoading ? <RefreshCw size={16} className="loading-spinner" /> : <RotateCcw size={16} />}
                {t('common.refresh', '刷新')}
              </button>
            )}
          </div>
        </div>

        {isRemoteExpanded && (
          <div className="settings-webdav-list-wrap">
            {remoteLoading ? (
              <div className="settings-backup-empty">
                <div className="settings-backup-empty-title">{t('common.loading', '加载中...')}</div>
              </div>
            ) : groupedRemoteFiles.length === 0 ? (
              <div className="settings-backup-empty">
                <div className="settings-backup-empty-title">{t('settings.webdav.emptyTitle', '暂无远端备份')}</div>
                <div className="settings-backup-empty-desc">{t('settings.webdav.emptyDesc', '保存设置后可以生成并上传一份备份。')}</div>
              </div>
            ) : (
              <div className="settings-backup-list">
                {visibleGroups.map((group) => {
                  const isRestoring = restoringFile === group.id;
                  const isDeleting = deletingFile === group.id;
                  return (
                    <div className="settings-backup-item" key={group.id}>
                      <div className="settings-backup-item-head">
                        <div>
                          <div className="settings-backup-item-name">{group.display_name}</div>
                          <div className="settings-backup-item-tags">
                            {group.id.startsWith('cockpit_') && <span className="settings-backup-tag">原版 · 只读</span>}
                            {group.zip_file && <span className="settings-backup-tag" style={{ marginRight: '4px' }}>ZIP</span>}
                            {group.json_file && <span className="settings-backup-tag">JSON</span>}
                          </div>
                        </div>
                      </div>
                      <div className="settings-backup-item-meta">
                        <span>
                          {t('settings.transfer.backup.fileTime', {
                            time: formatRemoteTime(group.modified_at, t('settings.webdav.unknownTime', '未知')),
                            defaultValue: '时间：{{time}}',
                          })}
                        </span>
                        <span>
                          {t('settings.transfer.backup.fileSize', {
                            size: formatFileSize(group.size_bytes),
                            defaultValue: '大小：{{size}}',
                          })}
                        </span>
                      </div>
                      <div className="settings-backup-item-actions">
                        <button
                          className="btn btn-secondary"
                          disabled={busy}
                          onClick={() => void handleRestore(group)}
                        >
                          {isRestoring ? <RefreshCw size={16} className="loading-spinner" /> : <Download size={16} />}
                          {t('settings.webdav.restoreAction', '恢复')}
                        </button>
                        {!group.id.startsWith('cockpit_') && <button
                          className="btn btn-secondary"
                          disabled={busy}
                          onClick={() => void handleDelete(group)}
                        >
                          {isDeleting ? <RefreshCw size={16} className="loading-spinner" /> : <Trash2 size={16} />}
                          {t('settings.transfer.backup.deleteAction', '删除')}
                        </button>}
                      </div>
                    </div>
                  );
                })}
                {groupedRemoteFiles.length > 3 && (
                  <div style={{ display: 'flex', justifyContent: 'center', marginTop: '12px', marginBottom: '16px' }}>
                    <button
                      type="button"
                      className="btn btn-secondary"
                      onClick={() => setShowAllRemote((prev) => !prev)}
                    >
                      {showAllRemote
                        ? t('settings.webdav.collapseAll', '收起远端备份')
                        : t('settings.webdav.expandAll', {
                            count: groupedRemoteFiles.length - 3,
                            defaultValue: '展开全部远端备份 (还有 {{count}} 个)',
                          })}
                    </button>
                  </div>
                )}
              </div>
            )}
          </div>
        )}
      </div>
    </>
  );
}
