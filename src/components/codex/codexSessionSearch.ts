import type { CodexSessionLocation, CodexSessionRecord } from '../../types/codex';

export interface SessionMatch {
  sessionId: string;
  location: CodexSessionLocation;
}

export type SessionTarget = { sessionId: string; instanceId: string };

export function sessionInstanceLabel(location: CodexSessionLocation): string {
  return location.instanceId === '__default__' ? '本机官方 Codex · 默认实例' : location.instanceName;
}

export function indexSessionLocations(sessions: CodexSessionRecord[]) {
  return sessions.flatMap(({ sessionId, locations }) =>
    locations.map(location => ({
      sessionId,
      location,
      text: [sessionId, location.title, location.cwd, location.projectName,
        location.instanceId, sessionInstanceLabel(location)].join('\n').toLowerCase(),
    })),
  ).sort((a, b) => (b.location.updatedAt ?? 0) - (a.location.updatedAt ?? 0));
}

export function searchSessionLocations(
  index: ReturnType<typeof indexSessionLocations>,
  query: string,
): SessionMatch[] {
  const normalized = query.trim().toLowerCase();
  if (!normalized) return index;
  const words = normalized.split(/\s+/);
  return index.filter(item => words.every(word => item.text.includes(word)));
}

// Keep the original location set for all cross-instance actions. Only the row's
// displayed metadata and folder should follow the matching copy.
export function findSessionRows(
  sessions: CodexSessionRecord[],
  matches: SessionMatch[],
  target: SessionTarget | null,
): CodexSessionRecord[] {
  const display = new Map<string, CodexSessionLocation>();
  for (const { sessionId, location } of matches) {
    if (target && (target.sessionId !== sessionId || target.instanceId !== location.instanceId)) continue;
    if (!display.has(sessionId)) display.set(sessionId, location);
  }
  const rows = [];
  for (const session of sessions) {
    const location = display.get(session.sessionId);
    if (location) {
      const { title, cwd, projectName, updatedAt } = location;
      rows.push({ ...session, title, cwd, projectName, updatedAt });
    }
  }
  return rows;
}
