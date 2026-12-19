import { useSyncExternalStore } from 'react';
import type { DefaultPoolFilter } from '../components/codex/codexOverloadPoolModel';

type AccountTarget = { page: 'codex'; filter: DefaultPoolFilter | null; accountId?: string };
type LogTarget = { page: 'codex-api-service'; id: string; name: string };
type Target = (AccountTarget | LogTarget) & { requestId: number };

// The destination may still be loading. Keep exactly the latest request until
// its page subscribes, including when React replays the mount in development.
let target: Target | null = null;
let sequence = 0;
const listeners = new Set<() => void>();

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

function navigate(next: AccountTarget | LogTarget) {
  target = { ...next, requestId: ++sequence };
  window.dispatchEvent(new CustomEvent('app-request-navigate', { detail: next.page }));
  listeners.forEach(listener => listener());
}

export function openServiceAccounts(filter: DefaultPoolFilter | null, accountId?: string) {
  navigate({ page: 'codex', filter, accountId });
}

export function openServiceLogs(id: string, name: string) {
  navigate({ page: 'codex-api-service', id, name });
}

export function backToService() {
  window.dispatchEvent(new CustomEvent('app-request-navigate', { detail: 'codex-api-service' }));
}

export function useServiceAccountTarget() {
  return useSyncExternalStore(subscribe, () => target?.page === 'codex' ? target : null);
}

export function useServiceLogTarget() {
  return useSyncExternalStore(subscribe, () => target?.page === 'codex-api-service' ? target : null);
}

export function enterDeskPage(current: string) {
  if (!target) return false;
  if (target.page === current) return true;
  target = null;
  listeners.forEach(listener => listener());
  return false;
}
