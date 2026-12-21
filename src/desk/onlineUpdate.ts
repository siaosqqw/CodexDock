import { Channel, invoke, Resource } from '@tauri-apps/api/core';
import { create } from 'zustand';
import type { VersionActivity } from './diagnostics';

type CheckResult =
  | { status: 'current' }
  | { status: 'manual'; reason: string; kind?: 'portable' | 'unsupported' | 'unavailable' }
  | { status: 'available'; version: string; notes: string | null; rid: number };
type CheckState = CheckResult | { status: 'idle' | 'checking' } | { status: 'failed'; message: string };

// Retain a startup result for the settings tab, without checking a second time.
export const useUpdateCheck = create<CheckState>(() => ({ status: 'idle' }));

export async function checkForUpdate(automatic: boolean) {
  const previous = useUpdateCheck.getState();
  if (previous.status === 'checking' || (automatic && previous.status !== 'idle')) return;
  useUpdateCheck.setState({ status: 'checking' }, true);
  try {
    if (previous.status === 'available') {
      // The Rust command may already have consumed the resource after a successful install.
      // Closing it is still the correct cleanup for a discarded check result.
      await new Resource(previous.rid).close().catch(() => undefined);
    }
    const result = await invoke<CheckResult | null>('desk_check_update', { automatic });
    useUpdateCheck.setState(result ?? { status: 'idle' }, true);
  } catch (error) {
    useUpdateCheck.setState({ status: 'failed', message: String(error) }, true);
  }
}

export type InstallProgress =
  | { status: 'downloading'; percent?: number }
  | { status: 'waiting'; activeTurns: number | null }
  | { status: 'installing' | 'restarting' };

export async function installUpdate(
  releaseId: number,
  signal: AbortSignal,
  report: (progress: InstallProgress) => void,
) {
  report({ status: 'downloading' });
  const onProgress = new Channel<number>(percent => {
    if (!signal.aborted) report({ status: 'downloading', percent });
  });
  const rid = await invoke<number>('desk_download_update', { rid: releaseId, onProgress });
  try {
    while (!signal.aborted) {
      const activity = await invoke<VersionActivity>('desk_version_busy');
      if (signal.aborted) return;
      if (!activity.busy) {
        report({ status: 'installing' });
        // A new turn may have started after the preview. Only Rust can reserve idle time.
        if (await invoke<boolean>('desk_install_update', { rid })) {
          report({ status: 'restarting' });
          return;
        }
      }
      if (signal.aborted) return;
      report({ status: 'waiting', activeTurns: activity.activeTurns });
      if (!signal.aborted) await new Promise(resolve => setTimeout(resolve, 1500));
    }
  } finally {
    await new Resource(rid).close();
  }
}
