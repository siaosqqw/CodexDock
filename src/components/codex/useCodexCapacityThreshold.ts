import { useSyncExternalStore } from 'react';

const setting = 'codexdock.capacityAlertThreshold';
const changed = 'codexdock:capacity-alert-threshold';
const defaultThreshold = 3;

export function parseCapacityThreshold(value: string | null) {
  if (!value?.trim()) return defaultThreshold;
  const threshold = Number(value);
  return Number.isSafeInteger(threshold) && threshold >= 0 ? threshold : defaultThreshold;
}

function read() {
  return parseCapacityThreshold(localStorage.getItem(setting));
}

function subscribe(onChange: () => void) {
  const onStorage = (event: StorageEvent) => {
    if (event.key === setting || event.key === null) onChange();
  };
  window.addEventListener('storage', onStorage);
  window.addEventListener(changed, onChange);
  return () => {
    window.removeEventListener('storage', onStorage);
    window.removeEventListener(changed, onChange);
  };
}

export function useCodexCapacityThreshold() {
  return useSyncExternalStore(subscribe, read);
}

export function saveCapacityThreshold(value: number) {
  localStorage.setItem(setting, String(value));
  window.dispatchEvent(new Event(changed));
}
