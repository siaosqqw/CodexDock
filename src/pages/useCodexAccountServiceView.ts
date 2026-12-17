import { useCallback, useEffect, useMemo, useState, useSyncExternalStore, type Dispatch, type SetStateAction } from 'react';
import type { CodexAccount } from '../types/codex';
import type { CodexLocalAccessState } from '../types/codexLocalAccess';
import { updateCodexOverloadMembers } from '../services/codexLocalAccessService';
import { isMainWindowContentVisible, subscribeMainWindowContentVisibility } from '../utils/mainWindowContentVisibility';
import {
  buildAccountServiceRows, projectDefaultAccounts, selectedPoolActions, smartAccountOrder,
  type AccountServiceMembership, type AccountServiceRow, type ServiceFilter, type ServiceStatus,
} from './codexAccountServiceStatus';

import { servicePoolSnapshot, type DefaultPoolFilter, type OverloadMember } from '../components/codex/codexOverloadPoolModel';
import { backToService, useServiceAccountTarget } from '../desk/accountNavigation';

interface Options {
  serviceEndpoints: CodexAccount[];
  serviceOnly: ReadonlyMap<string, CodexAccount>;
  healthAccounts: CodexAccount[];
  reloadState: () => Promise<CodexLocalAccessState>;
  active: boolean;
  accounts: CodexAccount[];
  scopedAccounts: CodexAccount[];
  membership: AccountServiceMembership;
  state: CodexLocalAccessState | null;
  applyState: (state: CodexLocalAccessState) => void;
  selected: ReadonlySet<string>;
  setSelected: Dispatch<SetStateAction<Set<string>>>;
  setIsAllFilteredSelected: (selected: boolean) => void;
}

export function useCodexAccountServiceView({
  active, accounts, scopedAccounts, membership, state, applyState, selected, setSelected, setIsAllFilteredSelected,
  serviceEndpoints, healthAccounts, serviceOnly, reloadState,
}: Options) {
  const target = useServiceAccountTarget();
  const [poolFilter, setPoolFilterState] = useState<DefaultPoolFilter | null>(null);
  const [filter, setFilter] = useState<ServiceFilter>('all');
  const [smart, setSmart] = useState(false);
  const [opened, setOpened] = useState<{ id: string; endpoints?: ReadonlySet<string> } | null>(null);
  const detailId = opened?.id;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [revision, setRevision] = useState(0);
  const windowVisible = useSyncExternalStore(subscribeMainWindowContentVisibility, isMainWindowContentVisible);
  const visible = active && windowVisible;
  const snapshot = useMemo(() => {
    if (!state) return null;
    const now = Date.now();
    const byId = new Map(serviceEndpoints.map(account => [account.id, account]));
    const members = state.collection?.accountIds.flatMap(id => byId.get(id) ?? []) ?? [];
    const pool = servicePoolSnapshot(members, serviceEndpoints, healthAccounts, state.collection, state,
      new Map(state.accountHealth.map(item => [item.accountId, item])), now);
    const cards = new Map(pool.cards.map(card => [card.account.id, card]));
    const local = buildAccountServiceRows(accounts, state, now, membership, cards);
    return { pool, cards, local, now };
  }, [accounts, serviceEndpoints, healthAccounts, state, membership, revision, visible]);
  const nextChange = snapshot && Math.min(snapshot.local.nextChange, snapshot.pool.nextChange);
  const projection = useMemo(() => snapshot && poolFilter && projectDefaultAccounts(
    scopedAccounts, snapshot.local.rows, snapshot.pool.cards, snapshot.pool.defaultIds, poolFilter,
  ), [scopedAccounts, snapshot, poolFilter]);
  const rows = useMemo(() => snapshot && state && projection
    ? buildAccountServiceRows(accounts, state, snapshot.now, membership, snapshot.cards, projection.allowed).rows
    : snapshot?.local.rows, [accounts, state, membership, snapshot, projection]);

  useEffect(() => {
    if (!visible || nextChange == null || !Number.isFinite(nextChange)) return;
    const timer = window.setTimeout(() => setRevision(value => value + 1),
      Math.min(2_147_483_647, Math.max(0, nextChange - Date.now())));
    return () => window.clearTimeout(timer);
  }, [visible, nextChange, revision]);

  useEffect(() => {
    if (!active) setOpened(null);
  }, [active]);

  const counts = useMemo(() => {
    const grouped = new Map<ServiceStatus, number>();
    if (rows) for (const account of scopedAccounts) {
      const status = rows.get(account.id)!.status;
      grouped.set(status, (grouped.get(status) ?? 0) + 1);
    }
    return grouped;
  }, [rows, scopedAccounts]);
  const matches = useMemo(() => {
    if (!rows) return poolFilter ? [] : scopedAccounts;
    const accounts = projection ? projection.accounts : filter === 'all' ? scopedAccounts :
      scopedAccounts.filter(account => rows.get(account.id)?.status === filter);
    return smart ? smartAccountOrder(accounts, rows) : accounts;
  }, [scopedAccounts, rows, projection, poolFilter, filter, smart]);
  const filteredAccounts = useMemo(() => matches.filter(account => !serviceOnly.has(account.id)), [matches, serviceOnly]);
  const serviceOnlyAccounts = useMemo(() => matches.filter(account => serviceOnly.has(account.id)), [matches, serviceOnly]);
  const actions = useMemo(() => rows && selected.size ? selectedPoolActions(filteredAccounts, selected, rows) : null,
    [filteredAccounts, selected, rows]);
  const membersOf = useCallback((id: string): OverloadMember[] =>
    snapshot ? snapshot.local.rows.get(id)!.endpoints.flatMap(endpoint =>
      projection && !projection.allowed.has(endpoint) ? [] : snapshot.cards.get(endpoint) ?? []) : [], [projection, snapshot]);
  const selectedMembers = useMemo(() => selected.size
    ? filteredAccounts.flatMap(account => selected.has(account.id) ? membersOf(account.id) : []) : [],
    [filteredAccounts, selected, membersOf]);
  const detail = detailId && accounts.find(account => account.id === detailId);
  const detailRow = useMemo(() => {
    if (!detail || !snapshot || !state) return;
    if (!opened?.endpoints) return snapshot.local.rows.get(detail.id);
    return buildAccountServiceRows([detail], state, snapshot.now, membership, snapshot.cards, opened.endpoints)
      .rows.get(detail.id);
  }, [detail, snapshot, state, opened, membership]);
  const detailMembers = useMemo(() => detailRow && snapshot
    ? detailRow.endpoints.flatMap(id => snapshot.cards.get(id) ?? []) : [], [detailRow, snapshot]);
  const relatedAccounts = detail && projection ? projection.related.get(detail.id) ?? [] : [];

  function clearSelection() {
    setSelected(new Set());
    setIsAllFilteredSelected(false);
  }

  function setPoolFilter(value: DefaultPoolFilter | null) {
    setPoolFilterState(value);
    setFilter('all');
    setError(null);
  }

  async function update(action: 'move' | 'tryEarly', targets: AccountServiceRow[]) {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const ids = new Set(targets.flatMap(row => row.activeEndpoints));
      applyState(await updateCodexOverloadMembers([...ids], action));
      setSelected(previous => {
        const next = new Set(previous);
        for (const row of targets) next.delete(row.accountId);
        return next;
      });
      setIsAllFilteredSelected(false);
    } catch (failure) {
      setError(String(failure));
    } finally {
      setBusy(false);
    }
  }

  function showDetail(id: string | null, endpoint?: string) {
    setError(null);
    if (!id) return setOpened(null);
    // Lock the action scope at open, but keep showing the latest health for
    // those endpoints when a successful action changes the active filter.
    const endpoints = endpoint && snapshot?.local.rows.get(id)?.endpoints.includes(endpoint)
      ? new Set([endpoint]) : projection ? new Set(rows!.get(id)!.endpoints) : undefined;
    setOpened({ id, endpoints });
  }

  return {
    target, fromService: Boolean(target), backToService, poolFilter, setPoolFilter, poolCounts: projection?.counts,
    rawRows: snapshot?.local.rows, selectedMembers, detailMembers, detailRow, relatedAccounts, state, applyState, reloadState, clearSelection,
    serviceOnlyAccounts, isServiceOnly: (id: string) => serviceOnly.has(id),
    rows, total: scopedAccounts.length, counts, filter, setFilter, smart, setSmart,
    detail, showDetail, filteredAccounts, actions, update, busy, error,
  };
}

export type AccountServiceView = ReturnType<typeof useCodexAccountServiceView>;
