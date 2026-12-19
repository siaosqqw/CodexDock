import type { DeskSettingsTab } from '../components/DeskSettings';

type SettingsListener = (tab: DeskSettingsTab) => void;
const listeners = new Set<SettingsListener>();

export function openDeskSettings(tab: DeskSettingsTab) {
  listeners.forEach(listener => listener(tab));
}

export function subscribeDeskSettings(listener: SettingsListener) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
