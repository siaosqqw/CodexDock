import { useEffect } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { confirm } from '@tauri-apps/plugin-dialog';
import { useGlobalModal } from '../hooks/useGlobalModal';
import { listenSafely } from '../utils/tauriEventListener';
import {
  dispatchExternalProviderImportEvent, externalImportOrigin, type ExternalProviderImportPayload,
} from '../utils/externalProviderImport';

export function useDeskExternalImport(openAccounts: () => void) {
  const { showModal } = useGlobalModal();
  useEffect(() => {
    let disposed = false;
    let stop: (() => void) | undefined;
    let work = Promise.resolve();
    const failed = (error: unknown) => {
      if (!disposed) showModal({ title: '外部导入失败', description: String(error) });
    };
    const checkPending = () => {
      work = work.then(async () => {
        while (!disposed) {
          const request = await invoke<ExternalProviderImportPayload | null>('external_import_take_pending');
          if (disposed || !request || request.providerId !== 'codex') return;
          if (request.importUrl) {
            const origin = externalImportOrigin(request.importUrl);
            const accepted = await confirm(
              `从 ${origin} 下载 Codex 账号导入包？下载后会再次确认导入内容。`,
              { title: '下载外部导入包', kind: 'warning', okLabel: '下载', cancelLabel: '取消' },
            );
            if (!accepted) continue;
          }
          if (disposed) return;
          openAccounts();
          // The account suite is lazy-loaded. Its existing queue consumes this
          // request after mount, then releases the next one after import ends.
          await dispatchExternalProviderImportEvent(request);
        }
      }).catch(failed);
    };
    // Subscribe first so no deep link can fall between the initial read and
    // the event listener. Only the consuming IPC returns sensitive contents.
    void listenSafely('external:provider-import', checkPending).then(unlisten => {
      if (disposed) return unlisten();
      stop = unlisten;
      checkPending();
    }).catch(failed);
    return () => { disposed = true; stop?.(); };
  }, [openAccounts, showModal]);
}
