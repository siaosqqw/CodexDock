import { useEffect, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { useTranslation } from 'react-i18next';
import { PlatformProxySettings, ProxyAddressFields, ProxySettingsActions } from '../PlatformProxySettings';
import { CodexProxyDirectHosts } from './CodexProxyDirectHosts';
import './ProxyManagementSections.css';

interface DefaultProxy {
  enabled: boolean;
  url: string;
  no_proxy: string;
}

export function GlobalProxySection() {
  const { t } = useTranslation();
  const [draft, setDraft] = useState<DefaultProxy | null>(null);
  const [revision, setRevision] = useState(0);
  const [error, setError] = useState('');
  const [saved, setSaved] = useState(false);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    let active = true;
    setError('');
    void invoke<DefaultProxy>('get_global_proxy_config').then((value) => {
      if (active) {
        setDraft(value);
      }
    }).catch((failure) => {
      if (active) setError(String(failure));
    });
    return () => { active = false; };
  }, [revision]);

  const update = (change: Partial<DefaultProxy>) => {
    setDraft((value) => value && { ...value, ...change });
    setSaved(false);
    setError('');
  };

  const save = async () => {
    if (!draft || saving) return;
    setError('');
    setSaved(false);
    setSaving(true);
    try {
      await invoke('save_global_proxy_config', {
        enabled: draft.enabled,
        url: draft.url,
        noProxy: draft.no_proxy,
        platforms: ['codex'],
      });
      setSaved(true);
    } catch (failure) {
      setError(String(failure));
    } finally {
      setSaving(false);
    }
  };

  if (!draft) {
    return error ? (
      <div role="alert" className="codex-proxy-page-error">
        {error}
        <button className="btn btn-secondary" onClick={() => setRevision((value) => value + 1)}>{t('common.retry')}</button>
      </div>
    ) : <p role="status">{t('common.loading')}</p>;
  }

  const invalidUrl = error === 'PROXY_INVALID_URL';
  return (
    <form className="proxy-management-default platform-proxy-form" aria-label={t('proxyManagement.defaultProxy')}
      onSubmit={(event) => { event.preventDefault(); void save(); }}>
      <div className="proxy-management-setting">
        <div>
          <strong>{t('settings.network.proxyEnabled')}</strong>
          <p>{t('proxyManagement.defaultHint')}</p>
        </div>
        <label className="switch">
          <input type="checkbox" checked={draft.enabled} disabled={saving}
            aria-label={t('settings.network.proxyEnabled')}
            onChange={(event) => update({ enabled: event.target.checked })} />
          <span className="slider" />
        </label>
      </div>
      {draft.enabled && (
        <>
          <ProxyAddressFields value={draft} disabled={saving} invalidUrl={invalidUrl} onChange={update} />
        </>
      )}
      <ProxySettingsActions saving={saving} saved={saved} error={invalidUrl ? '' : error} />
    </form>
  );
}

export function ProxyPlatformRulesSection() {
  return (
    <div className="proxy-management-settings">
      <div className="proxy-management-default">
        <PlatformProxySettings platform="codex" />
        <div className="proxy-management-direct-hosts"><CodexProxyDirectHosts /></div>
      </div>
    </div>
  );
}
