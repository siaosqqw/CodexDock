import type { CodexRoutePreview } from '../../types/codexLocalAccess';
import { previewAvailability } from './codexServiceOverviewModel';

export interface KeyWatch {
  keyId: string;
  model: string;
}

export function watchId(watch: KeyWatch) {
  return JSON.stringify([watch.keyId, watch.model]);
}

export function parseKeyWatches(raw: string | null): KeyWatch[] {
  if (raw === null) return [];
  const data: unknown = JSON.parse(raw);
  if (!Array.isArray(data)) throw new Error('关注列表格式错误');
  const watches = new Map<string, KeyWatch>();
  for (const item of data) {
    if (!item || typeof item.keyId !== 'string' || !item.keyId || typeof item.model !== 'string' || !item.model.trim()) {
      throw new Error('关注记录缺少 Key 标识或模型');
    }
    const watch = { keyId: item.keyId, model: item.model.trim() };
    watches.set(watchId(watch), watch);
  }
  return [...watches.values()];
}

export function requestedModel(model: string, prefix?: string) {
  return prefix ? prefix + '/' + model : model;
}

export function routeCapacity(preview: CodexRoutePreview, sources: Map<string, string>) {
  const ready = previewAvailability(preview, sources);
  const backups = Math.max(0, ready - 1);
  const limit = preview.softFallback ? '仅临时冷却候选'
    : preview.candidates.some(candidate => candidate.trial && !candidate.busy) ? '有账号待验证'
    : preview.candidates.some(candidate => candidate.busy) ? '有账号并发已满' : undefined;
  const count = ready ? ready + ' 个可用 · ' + (backups ? backups + ' 个备用' : '无备用账号') : '暂无可用账号';
  return { ready, backups, text: !backups && limit ? count + ' · ' + limit : count };
}
