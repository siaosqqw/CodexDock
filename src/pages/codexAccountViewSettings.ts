import { defaultPoolFilters, type DefaultPoolFilter } from '../components/codex/codexOverloadPoolModel';
import { serviceStatusLabels, type ServiceFilter } from './codexAccountServiceStatus';

export const accountColumns = ['plan', 'expiry', 'quota'] as const;
export type AccountColumn = typeof accountColumns[number];
export type AccountFilters = {
  filterTypes: string[];
  tagFilter: string[];
  groupFilter: string[];
  activeGroupId: string | null;
  service: ServiceFilter;
  pool?: DefaultPoolFilter;
  groupByTag: boolean;
};
type NamedFilters = AccountFilters & { name: string };
export type AccountViewSettings = {
  columns: AccountColumn[];
  saved: NamedFilters[];
};

export const viewSettingsKey = 'codexdock.account-views.v1';
export const defaultAccountView: AccountViewSettings = { columns: ['plan', 'quota'], saved: [] };

function stringList(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(item => typeof item === 'string' && item.trim());
}

function isSavedFilter(value: unknown): value is NamedFilters {
  if (!value || typeof value !== 'object') return false;
  return 'name' in value && typeof value.name === 'string' && !!value.name.trim()
    && 'activeGroupId' in value && (value.activeGroupId === null ||
      (typeof value.activeGroupId === 'string' && !!value.activeGroupId))
    && 'filterTypes' in value && stringList(value.filterTypes)
    && 'groupFilter' in value && stringList(value.groupFilter)
    && 'tagFilter' in value && stringList(value.tagFilter)
    && 'groupByTag' in value && typeof value.groupByTag === 'boolean'
    && (!('pool' in value) || (defaultPoolFilters.some(filter => filter === value.pool) && 'service' in value && value.service === 'all'))
    && 'service' in value && typeof value.service === 'string'
    && (value.service === 'all' || Object.prototype.hasOwnProperty.call(serviceStatusLabels, value.service));
}

function isAccountView(value: unknown): value is AccountViewSettings {
  return !!value && typeof value === 'object'
    && 'columns' in value && Array.isArray(value.columns)
    && value.columns.every(column => accountColumns.includes(column))
    && new Set(value.columns).size === value.columns.length
    && 'saved' in value && Array.isArray(value.saved) && value.saved.every(isSavedFilter)
    && new Set(value.saved.map(item => item.name)).size === value.saved.length;
}

export function decodeAccountView(raw: string | null): AccountViewSettings {
  if (raw === null) return defaultAccountView;
  const value: unknown = JSON.parse(raw);
  if (!isAccountView(value)) throw new Error('视图设置格式无效');
  return value;
}

export function moveAccountColumn(columns: AccountColumn[], index: number, step: -1 | 1) {
  const next = columns.slice();
  const [column] = next.splice(index, 1);
  next.splice(index + step, 0, column);
  return next;
}

export function canApplyAccountFilter(filter: AccountFilters, groups: ReadonlySet<string>, serviceReady: boolean) {
  if ((filter.activeGroupId && !groups.has(filter.activeGroupId)) || filter.groupFilter.some(id => !groups.has(id))) {
    return '分组已移除或尚未加载，无法应用此筛选。';
  }
  if ((filter.pool || filter.service !== 'all') && !serviceReady) return 'API 状态暂不可用，请稍后再试。';
}
