import type { CodexAccount } from '../../types/codex';
import type { CodexLocalAccessApiKey, CodexLocalAccessCollection } from '../../types/codexLocalAccess';

export function splitBatchTags(input: string) {
  return [...new Set(input.split(/[,，\n]/).map(tag => tag.trim().toLowerCase()).filter(Boolean))];
}

export type AccountEditRow = {
  id: string;
  status: '待更新' | '无需修改' | '超过 10 个标签' | '账号已移除' | '未授权' | '已更新' | '写入失败';
  tags?: string[];
};

export function planTagEdit(
  ids: string[], members: ReadonlyMap<string, Pick<CodexAccount, 'tags'>>, tags: string[], remove: boolean,
): AccountEditRow[] {
  const chosen = new Set(tags);
  return ids.map(id => {
    const account = members.get(id);
    if (!account) return { id, status: '账号已移除' };
    const original = account.tags ?? [];
    const existing = new Set(original.map(tag => tag.trim().toLowerCase()));
    const next = remove
      ? original.filter(tag => !chosen.has(tag.trim().toLowerCase()))
      : original.concat(tags.filter(tag => !existing.has(tag)));
    if (next.length === original.length) return { id, status: '无需修改' };
    if (!remove && next.length > 10) return { id, status: '超过 10 个标签' };
    return { id, tags: next, status: '待更新' };
  });
}

export async function saveTagEdit(
  rows: AccountEditRow[], write: (id: string, tags: string[]) => Promise<unknown>,
) {
  const results: AccountEditRow[] = [];
  for (const row of rows) {
    if (!row.tags || row.status !== '待更新') {
      results.push(row);
      continue;
    }
    try {
      await write(row.id, row.tags);
      results.push({ id: row.id, status: '已更新' });
    } catch {
      results.push({ id: row.id, status: '写入失败' });
    }
  }
  return results;
}

type KeyScope = Pick<CodexLocalAccessApiKey, 'id' | 'accountIds' | 'inheritAccountPool' | 'providerGateway' | 'workbuddyDelegate'>;

export function canEditPriority(
  key: KeyScope, collection: Pick<CodexLocalAccessCollection, 'accountIds' | 'boundOauthAccountId'>,
) {
  const ids = key.accountIds;
  if (!ids?.length || key.inheritAccountPool || key.providerGateway || key.workbuddyDelegate) return false;
  return !(collection.boundOauthAccountId && !collection.accountIds.length &&
    ids.length === 1 && key.id === 'provider_gateway_' + ids[0]);
}

export function planPriorityEdit(
  ids: string[], key: Pick<CodexLocalAccessApiKey, 'accountIds' | 'priorityAccountIds'>, unpin: boolean,
): AccountEditRow[] {
  const allowed = new Set(key.accountIds);
  const pinned = new Set(key.priorityAccountIds);
  return ids.map(id => {
    if (!allowed.has(id)) return { id, status: '未授权' };
    if (unpin && !pinned.has(id)) return { id, status: '无需修改' };
    return { id, status: '待更新' };
  });
}
