import type { CodexLocalAccessState } from '../../types/codexLocalAccess';
import { CODEX_SUITE_ENSURE_MOUNTED_EVENT } from '../../utils/codexAddAccountRequest';

type Listener = (state: CodexLocalAccessState) => void;

// The account suite owns the instance chooser, including OAuth and model edits.
// A cold navigation may still be loading that suite when the user clicks.
let pending: CodexLocalAccessState | null = null;
let preview: Listener | undefined;
type LaunchResult = CodexLocalAccessState | 'unconfirmed';
let onResult: ((result: LaunchResult) => void) | undefined;

export function requestApiLaunchPreview(state: CodexLocalAccessState) {
  if (preview) return preview(state);
  pending = state;
  window.dispatchEvent(new Event(CODEX_SUITE_ENSURE_MOUNTED_EVENT));
}

export function subscribeApiLaunchPreview(listener: Listener) {
  preview = listener;
  if (pending) {
    const state = pending;
    pending = null;
    listener(state);
  }
  return () => { preview = undefined; };
}

export function notifyApiLaunchResult(result: LaunchResult) {
  onResult?.(result);
}

export function subscribeApiLaunchResult(listener: (result: LaunchResult) => void) {
  onResult = listener;
  return () => { onResult = undefined; };
}
