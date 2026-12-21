import { useMemo } from "react";
import type { CodexAccount } from "../types/codex";
import type { CodexLocalAccessCollection } from "../types/codexLocalAccess";
import { buildCodexApiServiceAccountView } from "../utils/codexApiServiceAccountView";
import { serviceQuotaPools } from "../presentation/codexAcpQuotaPool";
import { useChatGptPlanOverview } from "./useChatGptPlanOverview";

export function useCodexApiServiceAccounts(
  codexAccounts: CodexAccount[],
  collection: CodexLocalAccessCollection | null,
  _loadSources = true,
  identityIds?: Record<string, string>,
) {
  const planOverview = useChatGptPlanOverview(collection?.accountIds, collection?.officialAccountBindings);
  const quotaPoolSummary = useMemo(() => serviceQuotaPools(collection, {
    sourceAccounts: codexAccounts, grants: planOverview.accounts, displaySourceIds: planOverview.displaySourceIds,
  }, [], [], identityIds), [
    collection, codexAccounts, planOverview.accounts, planOverview.displaySourceIds,
    identityIds,
  ]);

  const view = useMemo(
    () => buildCodexApiServiceAccountView(codexAccounts, collection, {
      antigravityAccounts: [], workbuddyAccounts: [],
      antigravityChecked: true, workbuddyChecked: true,
    }),
    [codexAccounts, collection],
  );
  return { ...view, planOverview, quotaPoolSummary };
}
