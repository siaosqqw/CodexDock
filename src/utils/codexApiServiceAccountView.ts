import type { Account } from '../types/account';
import type { CodexAccount } from '../types/codex';
import type { CodexLocalAccessCollection } from '../types/codexLocalAccess';
import type { WorkbuddyAccount } from '../types/workbuddy';

const ANTIGRAVITY_PREFIX = 'antigravity-oauth:';
const WORKBUDDY_PREFIX = 'workbuddy-oauth:';

/** Third-party ACP records remain readable for migration, but are not CodexDock accounts. */
export function isThirdPartyAcpAccountId(id: string): boolean {
  return id.startsWith(ANTIGRAVITY_PREFIX) || id.startsWith(WORKBUDDY_PREFIX);
}

export function isOfficialCodexAccount(account: CodexAccount): boolean {
  return !isThirdPartyAcpAccountId(account.id)
    && account.api_credential_kind !== 'antigravity_acp'
    && account.api_credential_kind !== 'workbuddy_acp';
}

export function codexApiServiceAcpSource(id: string) {
  if (id.startsWith(ANTIGRAVITY_PREFIX)) return { platform: 'antigravity' as const, id: id.slice(ANTIGRAVITY_PREFIX.length) };
  if (id.startsWith(WORKBUDDY_PREFIX)) return { platform: 'workbuddy' as const, id: id.slice(WORKBUDDY_PREFIX.length) };
  return null;
}

export function isCodexApiServiceAcpMember(id: string): boolean {
  return codexApiServiceAcpSource(id) !== null;
}

export function buildCodexApiServiceAccountView(
  codexAccounts: CodexAccount[],
  _collection: CodexLocalAccessCollection | null,
  _sources: {
    antigravityAccounts: readonly Account[];
    workbuddyAccounts: readonly WorkbuddyAccount[];
    antigravityChecked: boolean;
    workbuddyChecked: boolean;
  },
) {
  const officialAccounts = codexAccounts.filter(isOfficialCodexAccount);
  return {
    hasAcpMembers: false,
    memberAccounts: officialAccounts,
    healthAccounts: officialAccounts,
    unconfirmedAccountIds: new Set<string>(),
  };
}
