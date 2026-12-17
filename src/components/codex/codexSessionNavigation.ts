import { create } from 'zustand';
import type { CodexSessionRecord } from '../../types/codex';
import { listSessionsAcrossInstances } from '../../services/codexInstanceService';
import type { SessionTarget } from './codexSessionSearch';

export interface SessionJump {
  sessions: CodexSessionRecord[];
  target: SessionTarget & { cwd: string };
}

// A navigation request can precede the lazy-loaded session manager. Drop the
// snapshot once that manager has consumed it.
export const useSessionJump = create<SessionJump | null>(() => null);

let inFlight: Promise<CodexSessionRecord[]> | undefined;

export function readSessionIndex(): Promise<CodexSessionRecord[]> {
  inFlight ??= listSessionsAcrossInstances().finally(() => { inFlight = undefined; });
  return inFlight;
}
