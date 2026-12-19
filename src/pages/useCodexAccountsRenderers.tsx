import type { AccountColumn } from "./codexAccountViewSettings";
import { AccountCard } from '../components/platform/AccountAppearance';
import { getCodexOverviewPlanBadge } from "../presentation/platformPlanBadge";
import { ResponsiveDisclosure } from '../components/ResponsiveDisclosure';
import { CodexPlatformAccount, usePlatformAccountData } from '../components/codex/CodexPlatformAccount';
import { acpSource } from '../services/acpCodexService';
import { CodexDeviceRestrictionBadge } from "../components/codex/CodexDeviceRestrictions";
import { resolveNewApiQuotaSnapshot } from "../services/modelProviderUsageService";
import { ModelProviderUsagePanel } from "../components/model-provider/ModelProviderUsagePanel";
import { resolveCodexAccountDailyUsage } from "./codexApiKeyUsagePanel";
import { codexDailyUsageMetrics } from "../components/codex/CodexDailyUsagePanel";
import { isCodexOfficialApiAccount } from "../types/codex";
import { OpenAIOfficialUsagePanel } from '../components/codex/OpenAIOfficialUsagePanel';
import { CodexRemoteServiceDetails } from '../components/codex/CodexRemoteServiceDetails';
import { currentOpenAIUsageState, isOpenAIOfficialUsageAccount, resolveAccountUsageBaseUrl } from '../utils/openaiOfficialUsage';
import { useEffect, useMemo, useRef, useState } from "react";
import { useCodexCardReorder } from "../hooks/useCodexCardReorder";
import { codexWakeupResultLabel, useCodexAccountWakeupResults } from "../hooks/useCodexAccountWakeupResults";
import { mergeCodexCardOrder } from "../utils/codexCardOrder";
import { writeCodexCustomSortActive, writeCodexCustomSortOrder } from "../utils/codexAccountOverview";
import { RefreshCw, Upload, Trash2, X, Database, Copy, Check, Play, RotateCw, CircleAlert, Info, Tag, Eye, EyeOff, FileText, Pencil, ChevronRight, Terminal, Link2 } from "lucide-react";
import { AccountLastUsed } from '../components/AccountLastUsed';
import { isCodexApiKeyAccount, isCodexAgentIdentityAccount, isCodexChatCompletionsApiKeyAccount, isCodexNewApiAccount } from "../types/codex";
import { getCodexAccountRefreshFeedback, type CodexAccountRefreshMessage } from "../utils/codexQuotaRefreshFeedback";
import { CodexQuotaMiniRows, CodexQuotaWindowStats, quotaWindowLabel } from "../components/codex/CodexQuotaMiniRows";
import { CodexAccountProxyButton } from "../components/codex/CodexAccountProxyButton";
import { serviceStatusLabels } from "./codexAccountServiceStatus";
import { Countdown } from "../components/codex/CodexOverloadPool";
import { resolveCodexAccountCardSkin } from "../utils/codexAccountCardSkin";
import "../styles/pages/codex-account-card-skins.css";
import "./CodexAccountCards.css";
import { CodexTeamQuotaHistory } from "../components/codex/CodexTeamQuotaHistory";
import { isCodexAccountReauthRequired, isCodexApiUsableReauthNotice, isCodexRefreshTokenNoticeOnly, isCodexRefreshTokenReusedAccount, isCodexServerRevokedReauth } from "../utils/codexSwitchAuthFailure";
 import { isDeepSeekAccount, isMoonshotBalanceUrl, shouldShowCodexApiKeyUsagePanel } from "../utils/codexDeepSeekAccess";
import { COCKPIT_API_BASE_URL } from "../utils/codexProviderPresets";
import { formatCockpitApiInteger, formatCockpitApiTokenCount, getCockpitApiStatsRecord, getCockpitApiUsageRecord, readCockpitApiNumber, readCockpitApiString, toCockpitApiRecord, type CockpitApiJsonRecord, getCodexAccountNoteTitle, hasCodexAccountNoteDetails, isPendingOAuthCodexAccount, isSponsorModelProvider, resolveApiKeyUsageMode } from "./codexAccountsControllerModel";
import type { useCodexAccountsBaseController } from "./useCodexAccountsBaseController";
import type { useCodexAccountsOAuthController } from "./useCodexAccountsOAuthController";
import type { useCodexAccountsAccessController } from "./useCodexAccountsAccessController";
import type { useCodexAccountsLocalAccessController } from "./useCodexAccountsLocalAccessController";
import type { useCodexAccountsOverviewController } from "./useCodexAccountsOverviewController";

/** 封装 useCodexAccountsPageController 的 useCodexAccountsRenderers 业务域状态与动作。 */
export function useCodexAccountsRenderers(context: Pick<ReturnType<typeof useCodexAccountsBaseController> & ReturnType<typeof useCodexAccountsOAuthController> & ReturnType<typeof useCodexAccountsAccessController> & ReturnType<typeof useCodexAccountsLocalAccessController> & ReturnType<typeof useCodexAccountsOverviewController>,
  | "accountIdLabel"
  | "accounts"
  | "activeGroupId"
  | "activeTab"
  | "addingLocalAccessAccountId"
  | "defaultPoolActions"
  | "hasAcpMembers"
  | "apiKeyUsageDetailAccount"
  | "apiKeyUsageMap"
  | "applyWindowStatsToQuotaItems"
  | "canRefreshApiKeyUsage"
  | "clearInlineRename"
  | "cliLaunchingAccountId"
  | "closeExternalImportProgressModal"
  | "cockpitApiPanelAccount"
  | "codexGroups"
  | "compareAccountsBySort"
  | "editingApiKeyNameId"
  | "editingApiKeyNameValue"
  | "externalImportProgress"
  | "filteredAccounts"
  | "findApiKeyUsageDetail"
  | "formatApiKeyUsageDetailByKey"
  | "formatApiKeyUsageDetailLabel"
  | "formatApiKeyUsageDetailValue"
  | "formatApiKeyUsageMoney"
  | "formatApiKeyUsageQuotaValue"
  | "formatDate"
  | "getCodexSwitchOrLaunchBlockedReason"
  | "groupByTag"
  | "handleAccountNameDoubleClick"
  | "handleDelete"
  | "handleExportByIds"
  | "handleLaunchCodexCli"
  | "handleRefresh"
  | "handleRefreshSubscriptionInfo"
  | "handleSubmitInlineRename"
  | "handleSwitch"
  | "handleToggleOverviewAccount"
  | "hideRelayQuota"
  | "inlineRenameDiscardRef"
  | "maskAccountText"
  | "privacyModeEnabled"
  | "openAccountNoteModal"
  | "openApiKeyCredentialsModal"
  | "openCodexAddModal"
  | "openQuickSwitchProviderModal"
  | "openTagModal"
  | "accountService"
  | "active"
  | "overviewCurrentAccountId"
  | "overviewAccounts"
  | "overviewLayoutMode"
  | "paginatedAccounts"
  | "refreshApiKeyUsage"
  | "refreshApiKeyUsageByAccountId"
  | "refreshing"
  | "refreshingSubscriptionAccountId"
  | "renderApiKeyRevealLine"
  | "renderApiKeyUsagePanel"
  | "renderOAuthBindingLine"
  | "renderQuotaErrorInline"
  | "renderResetCreditControls"
  | "resolveAccountMeta"
  | "resolveApiKeyDisplayText"
  | "resolveApiProviderDisplayName"
  | "resolveCockpitApiAccountBalanceText"
  | "resolvePresentation"
  | "resolveQuotaErrorMeta"
  | "resolveSingleExportBaseName"
  | "resolveSubscriptionPresentation"
  | "resolveUsageProviderForApiKeyAccount"
  | "resolveVisibleQuotaItems"
  | "savingApiKeyNameId"
  | "selected"
  | "setActiveTab"
  | "setApiKeyUsageDetailAccountId"
  | "setCockpitApiPanelAccountId"
  | "customSortOrder"
  | "setCustomSortOrder"
  | "setEditingApiKeyNameValue"
  | "setExternalImportSyncError"
  | "setMessage"
  | "setSortBy"
  | "shouldOfferReauthorizeAction"
  | "sponsorApiProviderTemplates"
  | "store"
  | "switching"
  | "t"
  | "toggleAccountApiKeyVisible"
  | "visibleApiKeyAccountIds"
>) {
  const {
    findApiKeyUsageDetail,
    formatApiKeyUsageDetailByKey,
    formatApiKeyUsageDetailLabel,
    formatApiKeyUsageDetailValue,
    formatApiKeyUsageMoney,
    formatApiKeyUsageQuotaValue,
    resolveCockpitApiAccountBalanceText,
    accountIdLabel,
    accounts,
    activeTab,
    addingLocalAccessAccountId,
    defaultPoolActions,
    hasAcpMembers,
    apiKeyUsageDetailAccount,
    apiKeyUsageMap,
    applyWindowStatsToQuotaItems,
    canRefreshApiKeyUsage,
    clearInlineRename,
    cliLaunchingAccountId,
    closeExternalImportProgressModal,
    cockpitApiPanelAccount,
    codexGroups,
    compareAccountsBySort,
    editingApiKeyNameId,
    editingApiKeyNameValue,
    externalImportProgress,
    filteredAccounts,
    formatDate,
    getCodexSwitchOrLaunchBlockedReason,
    handleAccountNameDoubleClick,
    handleDelete,
    handleExportByIds,
    handleLaunchCodexCli,
    handleRefresh,
    handleRefreshSubscriptionInfo,
    handleSubmitInlineRename,
    handleSwitch,
    handleToggleOverviewAccount,
    hideRelayQuota,
    inlineRenameDiscardRef,
    maskAccountText,
    privacyModeEnabled,
    openAccountNoteModal,
    openApiKeyCredentialsModal,
    openCodexAddModal,
    openQuickSwitchProviderModal,
    openTagModal,
    accountService,
    active,
    overviewAccounts,
    overviewCurrentAccountId,
    overviewLayoutMode,
    paginatedAccounts,
    refreshApiKeyUsage,
    refreshApiKeyUsageByAccountId,
    refreshing,
    refreshingSubscriptionAccountId,
    renderApiKeyRevealLine,
    renderApiKeyUsagePanel,
    renderOAuthBindingLine,
    renderQuotaErrorInline,
    renderResetCreditControls,
    resolveAccountMeta,
    resolveApiKeyDisplayText,
    resolveApiProviderDisplayName,
    resolvePresentation,
    resolveQuotaErrorMeta,
    resolveSingleExportBaseName,
    resolveSubscriptionPresentation,
    resolveUsageProviderForApiKeyAccount,
    resolveVisibleQuotaItems,
    savingApiKeyNameId,
    selected,
    setActiveTab,
    setApiKeyUsageDetailAccountId,
    setCockpitApiPanelAccountId,
    customSortOrder,
    setCustomSortOrder,
    setEditingApiKeyNameValue,
    setExternalImportSyncError,
    setMessage,
    setSortBy,
    shouldOfferReauthorizeAction,
    sponsorApiProviderTemplates,
    switching,
    t,
    toggleAccountApiKeyVisible,
    visibleApiKeyAccountIds,
  } = context;
  usePlatformAccountData(hasAcpMembers ? [] : accounts);
  const [accountRefreshStates, setAccountRefreshStates] = useState(
    () => new Map<string, "pending" | CodexAccountRefreshMessage>(),
  );
  const accountRefreshInFlight = useRef(new Set<string>());
  const accountRefreshTimers = useRef(new Map<string, number>());
  useEffect(() => {
    const timers = accountRefreshTimers.current;
    const inFlight = accountRefreshInFlight.current;
    return () => {
      for (const timer of timers.values()) window.clearTimeout(timer);
      timers.clear();
      inFlight.clear();
    };
  }, []);

  const handleOverviewAccountRefresh = async (
    account: (typeof accounts)[number],
    provider: Parameters<typeof refreshApiKeyUsage>[1],
  ) => {
    const accountId = account.id;
    if (accountRefreshInFlight.current.has(accountId)) return;
    accountRefreshInFlight.current.add(accountId);
    const timers = accountRefreshTimers.current;
    const timer = timers.get(accountId);
    if (timer !== undefined) window.clearTimeout(timer);
    timers.delete(accountId);
    setAccountRefreshStates((previous) => new Map(previous).set(accountId, "pending"));
    const message = await getCodexAccountRefreshFeedback(async () => {
      if (canRefreshApiKeyUsage(account, provider)) return refreshApiKeyUsage(account, provider);
      await context.store.refreshQuota(accountId);
      return { ok: true };
    }, t);
    if (!accountRefreshInFlight.current.delete(accountId)) return;
    setAccountRefreshStates((previous) => {
      const next = new Map(previous);
      if (message) next.set(accountId, message);
      else next.delete(accountId);
      return next;
    });
    if (message?.tone === "success") {
      timers.set(accountId, window.setTimeout(() => {
        timers.delete(accountId);
        setAccountRefreshStates((previous) => {
          if (previous.get(accountId) !== message) return previous;
          const next = new Map(previous);
          next.delete(accountId);
          return next;
        });
      }, 5000));
    }
  };

  const renderAccountRefreshFeedback = (accountId: string) => {
    const message = accountRefreshStates.get(accountId);
    return (
      <div className="codex-account-refresh-status" role="status">
        {message && message !== "pending" && (
          <span className={`codex-account-refresh-feedback ${message.tone}`}>
            {message.tone === "success" ? <Check size={12} aria-hidden /> : <CircleAlert size={12} aria-hidden />}
            <span className="codex-account-refresh-feedback-text" title={message.text}>{message.text}</span>
          </span>
        )}
      </div>
    );
  };

  const isQuotaRefreshPending = (
    account: (typeof accounts)[number],
    provider: Parameters<typeof refreshApiKeyUsage>[1],
  ) =>
    accountRefreshStates.get(account.id) === "pending" ||
    (canRefreshApiKeyUsage(account, provider)
      ? apiKeyUsageMap[account.id]?.loading === true
      : refreshing === account.id);

  const activeOverview = active && activeTab === "overview";
  const reorderEnabled = activeOverview && overviewLayoutMode === "grid" && !accountService.smart;
  const wakeupResults = useCodexAccountWakeupResults(activeOverview && overviewLayoutMode === "list");
  const renderServiceStatus = (account: (typeof accounts)[number], displayName: string) => {
    const row = accountService.rows?.get(account.id);
    const label = row ? (row.entry?.testing && row.status === "pending" ? "验证中" : row.reason ?? serviceStatusLabels[row.status]) : "未知";
    return (
      <button type="button" className="dock-account-service" data-status={row?.status}
        aria-haspopup="dialog" aria-label={maskAccountText(displayName) + " · API " + label + " · 查看账号详情"}
        onClick={() => accountService.showDetail(account.id)}>
        API {label}
        {row?.status === "cooling" && row.entry && <Countdown until={row.entry.retryAt} visible={activeOverview} />}
        <ChevronRight size={12} aria-hidden />
      </button>
    );
  };
  const renderWakeupResult = (accountId: string) => {
    const result = wakeupResults.get(accountId);
    if (!result) return null;
    const label = codexWakeupResultLabel(result, t);
    return <div className="codex-account-wakeup-result" title={`${label} · ${formatDate(result.timestamp)}`}>{label}</div>;
  };
  const orderedCardIds = useMemo(
    () => reorderEnabled ? [...overviewAccounts].sort(compareAccountsBySort).map((account) => account.id) : [],
    [reorderEnabled, overviewAccounts, compareAccountsBySort],
  );
  const { cardProps } = useCodexCardReorder({
    orderedIds: orderedCardIds,
    enabled: reorderEnabled,
    viewKey: reorderEnabled ? JSON.stringify([
      context.activeGroupId, context.groupByTag,
      filteredAccounts.map((account) => account.id),
      paginatedAccounts.map((account) => [account.id, account.tags]),
    ]) : "inactive",
    onReorder: (ids) => {
      const next = mergeCodexCardOrder(customSortOrder, ids);
      setCustomSortOrder(next);
      writeCodexCustomSortOrder(next);
      setSortBy("custom");
      writeCodexCustomSortActive(true);
    },
  });

  const groupNames = useMemo(() => {
    const names = new Map<string, string[]>();
    for (const group of codexGroups) {
      for (const id of group.accountIds) {
        const list = names.get(id);
        if (list) list.push(group.name);
        else names.set(id, [group.name]);
      }
    }
    return names;
  }, [codexGroups]);

  const renderAccountContext = (account: (typeof accounts)[number]) => {
    const groups = groupNames.get(account.id);
    const workspace = resolveAccountMeta(account).accountContextText;
    const showWorkspace = workspace && workspace !== resolvePresentation(account).displayName && !groups?.includes(workspace);
    const text = [groups?.map(maskAccountText).join("、"), showWorkspace && maskAccountText(workspace)]
      .filter(Boolean).join(" · ");
    return text && <span className="dock-account-workspace" title={text}>{text}</span>;
  };

  const renderAccountExtraDetails = (account: (typeof accounts)[number]) => {
    const subscription = !isCodexApiKeyAccount(account) && !isCodexAgentIdentityAccount(account)
      ? resolveSubscriptionPresentation(account) : null;
    const canRefresh = subscription && subscription.bucket !== "access_token_only" && !isPendingOAuthCodexAccount(account);
    const pending = refreshingSubscriptionAccountId === account.id ||
      accountRefreshStates.get(account.id) === "pending" || refreshing === account.id;
    const tags = account.tags?.map(tag => tag.trim()).filter(Boolean);
    const contextLine = renderAccountContext(account);
    return (
      <section className="dock-account-extra">
        <h3>账号信息</h3>
        <dl>
          {contextLine && <><dt>分组与空间</dt><dd>{contextLine}</dd></>}
          {subscription && <>
            <dt>{t("codex.subscription.label", "有效期")}</dt>
            <dd title={subscription.titleText}>
              {subscription.valueText}
              {subscription.timestampMs != null && <small> · {subscription.detailText}</small>}
              {canRefresh && <button type="button" className="btn btn-icon" disabled={pending}
                onClick={() => void handleRefreshSubscriptionInfo(account.id)}
                aria-label={t("codex.subscription.refresh")} title={t("codex.subscription.refresh")}>
                <RefreshCw size={13} className={pending ? "loading-spinner" : ""} />
              </button>}
            </dd>
          </>}
          {!!tags?.length && <><dt>标签</dt><dd>{tags.map(maskAccountText).join("、")}</dd></>}
          {account.account_note?.trim() && <><dt>备注</dt><dd>
            {getCodexAccountNoteTitle(account, t("codex.accountNote.title", "账号备注"), privacyModeEnabled)}
          </dd></>}
        </dl>
        <AccountLastUsed accountId={account.id} lastSwitchedAt={account.last_switched_at}
          refreshAt={account.usage_updated_at} createdAt={account.created_at} formatDate={formatDate} />
      </section>
    );
  };

  const renderApiConnection = (
    account: (typeof accounts)[number],
    providerName: string,
    showUsageDetails: boolean,
  ) => {
    const baseUrl = resolveAccountUsageBaseUrl(account);
    return (
      <details className="dock-api-connection">
        <summary title={providerName}>{providerName}</summary>
        <div className="account-sub-line">{renderApiKeyRevealLine(account)}</div>
        {renderOAuthBindingLine(account)}
        {baseUrl && <div className="account-sub-line codex-login-subline">{baseUrl}</div>}
        <div className="account-sub-line codex-provider-inline-line">
          {!isCodexNewApiAccount(account) && <button type="button" className="codex-provider-inline-switch"
            onClick={() => openQuickSwitchProviderModal(account)}>
            {t("codex.quickSwitch.action", "快速切换供应商")}
          </button>}
          {showUsageDetails && <button type="button" className="codex-provider-inline-switch"
            onClick={() => setApiKeyUsageDetailAccountId(account.id)}>
            {t("codex.modelProviders.usage.detailTitle", "服务面板")}
          </button>}
        </div>
      </details>
    );
  };

  const renderCompactRows = (
      items: typeof filteredAccounts,
      groupKey?: string,
    ) =>
      items.map((account) => {
        if (acpSource(account)) return (
          <CodexPlatformAccount key={groupKey ? groupKey + '-' + account.id : account.id}
            account={account} view="compact" current={overviewCurrentAccountId === account.id} selected={selected.has(account.id)}
            serviceStatus={renderServiceStatus(account, account.account_name || account.email)}
            mask={maskAccountText} onToggle={() => handleToggleOverviewAccount(account.id)}
            onLaunch={() => void handleSwitch(account.id)} onDelete={() => handleDelete(account.id)}
          />
        );
        const presentation = resolvePresentation(account);
        const isCurrent = overviewCurrentAccountId === account.id;
        const isSelected = selected.has(account.id);
        const isApiKeyAccount = isCodexApiKeyAccount(account);
        const serverRevokedReauth = isCodexServerRevokedReauth(account);
        const refreshTokenReusedState = isCodexRefreshTokenReusedAccount(account);
        const reauthNoticeOnly =
          !serverRevokedReauth &&
          !refreshTokenReusedState &&
          isCodexApiUsableReauthNotice(account);
        const switchOrLaunchBlockedReason =
          getCodexSwitchOrLaunchBlockedReason(account);
        const isChatCompletionsApiKey =
          isCodexChatCompletionsApiKeyAccount(account);
        const compactOfficialQuotaItems = applyWindowStatsToQuotaItems(
          account,
          presentation.quotaItems,
        ).filter((item) => item.key === "primary" || item.key === "secondary");
        const provider = resolveUsageProviderForApiKeyAccount(account);
        const pending = isQuotaRefreshPending(account, provider);
        return (
          <div
            key={groupKey ? `${groupKey}-${account.id}` : account.id}
            className={`codex-compact-row ${isCurrent ? "current" : ""} ${isSelected ? "selected" : ""}`}
          >
            <div className="codex-compact-header">
              <div className="codex-compact-select">
                <input
                  type="checkbox"
                  aria-label={maskAccountText(presentation.displayName)}
                  checked={isSelected}
                  onChange={() => handleToggleOverviewAccount(account.id)}
                />
              </div>
              <span
                className="codex-compact-email"
                title={maskAccountText(presentation.displayName)}
              >
                {maskAccountText(presentation.displayName)}
              </span>
              {!isApiKeyAccount &&
                !refreshTokenReusedState &&
                (account.requires_reauth || serverRevokedReauth) && (
                <span
                  className={`codex-status-pill ${reauthNoticeOnly ? "quota-refresh" : "quota-error"} codex-client-auth-status-pill`}
                  title={account.reauth_reason || t("codex.authError.badge", "授权异常")}
                >
                  <CircleAlert size={11} />
                  {t("codex.authError.badge", "授权异常")}
                </span>
              )}
              <CodexDeviceRestrictionBadge accountId={account.id} />
              {renderServiceStatus(account, presentation.displayName)}
            </div>
            {renderAccountRefreshFeedback(account.id)}
            <div className="codex-compact-quotas">
              {isApiKeyAccount ? (
                (!hideRelayQuota || apiKeyUsageMap[account.id]?.summary?.cockpit || shouldShowCodexApiKeyUsagePanel(account, hideRelayQuota)) &&
                (isOpenAIOfficialUsageAccount(account) || isMoonshotBalanceUrl(account.api_base_url)
                  ? renderApiKeyUsagePanel(account, resolveUsageProviderForApiKeyAccount(account), 'table')
                  : codexDailyUsageMetrics(resolveCodexAccountDailyUsage(account, apiKeyUsageMap[account.id]?.summary), t).map(item => (
                  <span key={`${account.id}-${item.key}`} className="codex-compact-quota" title={`${item.label} ${item.value}`}>
                    <span className="codex-compact-dot" /><span>{item.label}</span>
                    <span className="codex-compact-quota-value high">{item.value}</span>
                  </span>
                )))
              ) : !isChatCompletionsApiKey && (
                <>{account.plan_type !== 'self_serve_business_usage_based' && <CodexQuotaMiniRows items={compactOfficialQuotaItems} t={t} variant="overview" />}<CodexTeamQuotaHistory account={account} /></>
              )}
            </div>
            <div className="codex-compact-actions dock-list-actions">
              {isCodexAccountReauthRequired(account) && (
                <button
                  type="button"
                  className="codex-compact-note-btn codex-compact-reauthorize-btn"
                  onClick={() => openCodexAddModal("tempLogin", account)}
                  title={t("common.reauthorize", "重新授权")}
                  aria-label={t("common.reauthorize", "重新授权")}
                >
                  <RefreshCw size={13} />
                </button>
              )}
              <button
                className="dock-switch"
                aria-label={t("codex.switch", "切换")}
                onClick={() => handleSwitch(account.id)}
                disabled={!!switching || Boolean(switchOrLaunchBlockedReason)}
                title={switchOrLaunchBlockedReason || t("codex.switch", "切换")}
              >
                {switching === account.id ? (
                  <RefreshCw size={14} className="loading-spinner" />
                ) : (
                  <Play size={14} />
                )}
              </button>
              {!isPendingOAuthCodexAccount(account) && (!isApiKeyAccount ||
                (isCodexNewApiAccount(account) && !hideRelayQuota) || canRefreshApiKeyUsage(account, provider)) && (
                <button type="button" className="dock-refresh"
                  aria-label={t("common.shared.refreshQuota", "刷新配额")}
                  title={t("common.shared.refreshQuota", "刷新配额")}
                  disabled={pending} onClick={() => void handleOverviewAccountRefresh(account, provider)}>
                  <RotateCw size={14} className={pending ? "loading-spinner" : ""} />
                </button>
              )}
              {renderAccountMenu(account, presentation.displayName, compactOfficialQuotaItems)}
            </div>
          </div>
        );
      });

    const renderAccountMenu = (
      account: (typeof filteredAccounts)[number],
      displayName: string,
      quotaItems: ReturnType<typeof applyWindowStatsToQuotaItems>,
    ) => {
      const isApiKeyAccount = isCodexApiKeyAccount(account);
      const isNewApiAccount = isCodexNewApiAccount(account);
      const switchOrLaunchBlockedReason = getCodexSwitchOrLaunchBlockedReason(account);
      const isInLocalAccess = accountService.rows?.get(account.id)?.defaultMember === true;
      const meta = resolveAccountMeta(account);
      const accountIdText = meta.chatgptAccountId && meta.chatgptAccountId !== t("common.none", "暂无")
        ? meta.chatgptAccountId : meta.userId;
      return (
        <ResponsiveDisclosure variant="row">
          <div className="dock-account-menu">
            <div className="dock-account-info">
              <strong>{maskAccountText(displayName)}</strong>
              {!isApiKeyAccount && <span>{meta.signedInWithText} · {accountIdLabel} {maskAccountText(accountIdText)}</span>}
              {quotaItems.filter(item => item.windowStats).map(item => (
                <div key={item.key} className="dock-account-usage">
                  <strong>{quotaWindowLabel(item, t)}</strong>
                  <CodexQuotaWindowStats item={item} t={t} />
                </div>
              ))}
            </div>
            <button type="button" className="card-action-btn" onClick={() => accountService.showDetail(account.id)}>
              <Info size={14} />账号详情
            </button>
            <button
              className="card-action-btn"
              onClick={() => void handleLaunchCodexCli(account)}
              disabled={
                cliLaunchingAccountId === account.id ||
                Boolean(switchOrLaunchBlockedReason)
              }
              title={
                switchOrLaunchBlockedReason ||
                t("common.cliQuickLaunch", "CLI 快速启动")
              }
            >
              {cliLaunchingAccountId === account.id ? (
                <RefreshCw size={14} className="loading-spinner" />
              ) : (
                <Terminal size={14} />
              )}
              {t("common.cliQuickLaunch", "CLI 快速启动")}
            </button>
            {isNewApiAccount && (
              <button
                className="card-action-btn"
                onClick={() => setCockpitApiPanelAccountId(account.id)}
                title={t("codex.cockpitApi.servicePanel", "服务面板")}
              >
                <Database size={14} />{t("codex.cockpitApi.servicePanel", "服务面板")}
              </button>
            )}
            <button
              className="card-action-btn"
              onClick={() => openTagModal(account.id)}
              title={t("accounts.editTags", "编辑标签")}
            >
              <Tag size={14} />{t("accounts.editTags", "编辑标签")}
            </button>
            {!isApiKeyAccount && !isNewApiAccount && (
              <button
                className={`card-action-btn ${hasCodexAccountNoteDetails(account) ? "active" : ""}`}
                onClick={() => openAccountNoteModal(account)}
                title={t("codex.accountNote.title", "账号备注")}
                aria-label={t("codex.accountNote.title", "账号备注")}
              >
                <FileText size={14} />{t("codex.accountNote.title", "账号备注")}
              </button>
            )}
            {isApiKeyAccount && !isNewApiAccount && (
              <button
                className="card-action-btn"
                onClick={() => openApiKeyCredentialsModal(account)}
                title={t("instances.actions.edit", "编辑")}
              >
                <Pencil size={14} />{t("instances.actions.edit", "编辑")}
              </button>
            )}
            {isInLocalAccess && (
              <button
                type="button"
                className="group-account-badge codex-local-access-inline-remove"
                onClick={() => void defaultPoolActions.remove([account], accountService.rows)}
                disabled={addingLocalAccessAccountId !== null}
                title="移出默认池，保留本机账号"
                aria-label="移出默认池"
              >
                {addingLocalAccessAccountId === account.id ? (
                  <RefreshCw size={11} className="loading-spinner" />
                ) : (
                  <Link2 size={11} />
                )}
                移出默认池
              </button>
            )}
            {!isInLocalAccess && defaultPoolActions.canAdd(account) && (
              <button
                type="button"
                className="group-account-badge codex-local-access-inline-add"
                onClick={() => void defaultPoolActions.add([account])}
                disabled={addingLocalAccessAccountId !== null}
                title="加入默认池"
              >
                <Link2 size={11} />
                加入默认池
              </button>
            )}
            <CodexAccountProxyButton account={account} />
            {renderResetCreditControls(account)}
            <button
              className="card-action-btn export-btn"
              onClick={() =>
                handleExportByIds(
                  [account.id],
                  resolveSingleExportBaseName(account),
                )
              }
              title={t("common.shared.export.title", "导出")}
            >
              <Upload size={14} />{t("common.shared.export.title", "导出")}
            </button>
            <button
              className="card-action-btn danger"
              onClick={() => handleDelete(account.id)}
              title="删除本机账号，移入回收站"
            >
              <Trash2 size={14} />删除本机账号
            </button>
          </div>
        </ResponsiveDisclosure>
      );
    };

    const renderGridCards = (items: typeof filteredAccounts, groupKey?: string, ordered = items) => {
      const groupIds = ordered.map(item => item.id);
      return items.map((account) => {
        if (acpSource(account)) return (
          <CodexPlatformAccount key={groupKey ? groupKey + '-' + account.id : account.id}
            account={account} view="grid" current={overviewCurrentAccountId === account.id} selected={selected.has(account.id)}
            serviceStatus={renderServiceStatus(account, account.account_name || account.email)}
            mask={maskAccountText} onToggle={() => handleToggleOverviewAccount(account.id)}
            onLaunch={() => void handleSwitch(account.id)} onDelete={() => handleDelete(account.id)}
            drag={cardProps(account.id, groupIds)}
          />
        );
        const presentation = resolvePresentation(account);
        const isCurrent = overviewCurrentAccountId === account.id;
        const isApiKeyAccount = isCodexApiKeyAccount(account);
        const isCockpitAccount = isApiKeyAccount && Boolean(apiKeyUsageMap[account.id]?.summary?.cockpit);
        const cardSkin = isCockpitAccount ? "codex-card-skin-cockpit" : isApiKeyAccount ? resolveCodexAccountCardSkin(account.api_base_url) : "";
        const serverRevokedReauth = isCodexServerRevokedReauth(account);
        const refreshTokenReusedState = isCodexRefreshTokenReusedAccount(account);
        const switchOrLaunchBlockedReason =
          getCodexSwitchOrLaunchBlockedReason(account);
        const isPendingOAuthAccount = isPendingOAuthCodexAccount(account);
        const isNewApiAccount = isCodexNewApiAccount(account);
        const isEditingApiKeyName =
          isApiKeyAccount && editingApiKeyNameId === account.id;
        const isSavingApiKeyName = savingApiKeyNameId === account.id;
        const isSelected = selected.has(account.id);
        const quotaItems = applyWindowStatsToQuotaItems(
          account,
          resolveVisibleQuotaItems(
            presentation,
            isApiKeyAccount,
            isNewApiAccount,
          ),
        );
        const reauthErrorMeta = resolveQuotaErrorMeta(
          !refreshTokenReusedState && account.requires_reauth && account.reauth_reason
            ? {
                message: account.reauth_reason,
                timestamp: account.token_updated_at || account.last_used,
              }
            : undefined,
        );
        const quotaErrorMeta = resolveQuotaErrorMeta(
          refreshTokenReusedState ? undefined : account.quota_error,
        );
        const accountIssueMeta = reauthErrorMeta.rawMessage
          ? reauthErrorMeta
          : quotaErrorMeta;
        const hasQuotaError = Boolean(accountIssueMeta.rawMessage);
        const isRefreshTokenNotice = isCodexRefreshTokenNoticeOnly(account);
        const isClientReauthNotice =
          !serverRevokedReauth &&
          !refreshTokenReusedState &&
          isCodexApiUsableReauthNotice(account);
        const isQuotaRefreshNotice =
          isClientReauthNotice ||
          (!reauthErrorMeta.rawMessage &&
            quotaErrorMeta.isRefreshRequestFailure &&
            !quotaErrorMeta.statusCode &&
            !quotaErrorMeta.errorCode);
        const accountIssueDisplayText = isRefreshTokenNotice
          ? t(
              "codex.quotaError.authRefreshDeferred",
              "refresh_token 已失效；当前 access_token 仍可用于 API 服务，但不能切换到官方客户端，请重新授权后再切号。",
            )
          : accountIssueMeta.displayText;
        const showReauthorizeAction =
          !isApiKeyAccount &&
          !isRefreshTokenNotice &&
          (isPendingOAuthAccount ||
            isCodexAccountReauthRequired(account) ||
            (hasQuotaError && shouldOfferReauthorizeAction(accountIssueMeta)));
        const apiProviderName = resolveApiProviderDisplayName(account);
        const apiKeyUsageProvider = resolveUsageProviderForApiKeyAccount(account);
        const isSponsorApiKeyAccount =
          isApiKeyAccount &&
          isSponsorModelProvider(
            apiKeyUsageProvider,
            sponsorApiProviderTemplates,
          );
        const apiKeyUsageMode = resolveApiKeyUsageMode(
          apiKeyUsageMap[account.id]?.summary,
        );
        const showApiKeyUsagePanel = isCockpitAccount || (isApiKeyAccount && !hideRelayQuota) || shouldShowCodexApiKeyUsagePanel(
          account,
          hideRelayQuota,
        );
        const isSub2ApiUsageAccount =
          showApiKeyUsagePanel &&
          (apiKeyUsageMode === "sub2api" ||
            apiKeyUsageProvider?.integrationType === "sub2api");
        const isTokenPlanUsageAccount =
          showApiKeyUsagePanel && apiKeyUsageMode === "token_plan";
        const isQuotaAwareApiKeyAccount =
          showApiKeyUsagePanel &&
          !isSponsorApiKeyAccount &&
          (apiKeyUsageMode !== null ||
            isDeepSeekAccount(account) ||
            apiKeyUsageProvider?.integrationType === "new_api" ||
            apiKeyUsageProvider?.integrationType === "sub2api");
        const shouldRenderQuotaSection =
          showApiKeyUsagePanel ||
          !isApiKeyAccount ||
          (isNewApiAccount && !hideRelayQuota);
        const officialApi = isCodexOfficialApiAccount(account);
        const { className: displayPlanClass, label: displayPlanLabel } = getCodexOverviewPlanBadge(
          presentation, {
            isCockpitAccount, officialApi, isSponsorApiKeyAccount, isQuotaAwareApiKeyAccount,
            providerName: isSponsorApiKeyAccount && cardSkin !== "codex-card-skin-apikey-fun" ? apiProviderName : undefined,
          },
        );
        const quotaRefreshPending = isQuotaRefreshPending(account, apiKeyUsageProvider);
        const compactNotice = hasQuotaError && isQuotaRefreshNotice &&
          !isRefreshTokenNotice && !showReauthorizeAction && !isPendingOAuthAccount &&
          !showApiKeyUsagePanel && shouldRenderQuotaSection;
        const issue = hasQuotaError && !isPendingOAuthAccount && renderQuotaErrorInline({
          accountName: maskAccountText(presentation.displayName),
          accountContext: {
            id: account.id,
            timestamp: isRefreshTokenNotice ? account.token_updated_at : account.quota_error?.timestamp,
          },
          displayText: accountIssueDisplayText,
          compactLabel: compactNotice
            ? t("codex.quotaError.refreshFailedBadge", "刷新失败")
            : undefined,
          rawMessage: accountIssueMeta.rawMessage,
          isVerbose: accountIssueMeta.isVerbose,
          detailSummary: isRefreshTokenNotice || compactNotice ? accountIssueDisplayText : undefined,
          detailReauthorizeAccountId: isRefreshTokenNotice || showReauthorizeAction ? account.id : undefined,
          isRefreshNotice: isQuotaRefreshNotice,
          showReauthorize: showReauthorizeAction,
          onReauthorize: () => openCodexAddModal("tempLogin", account),
        });
        return (
          <AccountCard
            key={groupKey ? `${groupKey}-${account.id}` : account.id}
            className={`codex-account-card dock-account ${isCurrent ? "current" : ""} ${isSelected ? "selected" : ""} ${isPendingOAuthAccount ? "pending-auth" : ""} ${isNewApiAccount ? "new-api-exclusive" : ""} ${isQuotaAwareApiKeyAccount ? "api-key-usage-account" : ""} ${isSponsorApiKeyAccount ? "sponsor-api-account" : ""} ${cardSkin}`}
            {...cardProps(account.id, groupIds)}
          >
            <div className="card-top">
              <div className="card-select">
                <input
                  type="checkbox"
                  aria-label={maskAccountText(presentation.displayName)}
                  checked={isSelected}
                  onChange={() => handleToggleOverviewAccount(account.id)}
                />
              </div>
              {isEditingApiKeyName ? (
                <input
                  className="account-email inline-name-editor"
                  value={editingApiKeyNameValue}
                  onChange={(event) =>
                    setEditingApiKeyNameValue(event.target.value)
                  }
                  onBlur={() => void handleSubmitInlineRename(account)}
                  onKeyDown={(event) => {
                    if (event.key === "Enter") {
                      event.preventDefault();
                      void handleSubmitInlineRename(account);
                    } else if (event.key === "Escape") {
                      event.preventDefault();
                      inlineRenameDiscardRef.current = true;
                      clearInlineRename();
                    }
                  }}
                  disabled={isSavingApiKeyName}
                  autoFocus
                />
              ) : (
                <span
                  className={`account-email ${isApiKeyAccount ? "editable" : ""}`}
                  title={maskAccountText(presentation.displayName)}
                  onDoubleClick={() => handleAccountNameDoubleClick(account)}
                >
                  {maskAccountText(presentation.displayName)}
                </span>
              )}
              {isCurrent && (
                <span className="current-tag">{t("codex.current", "当前")}</span>
              )}
              <CodexDeviceRestrictionBadge accountId={account.id} />
              <span className={`tier-badge ${displayPlanClass}`}
                title={officialApi ? t("codex.officialApi.hint") : undefined}>
                {displayPlanLabel}
              </span>
            </div>
            <div className="dock-account-meta">
              {renderAccountContext(account)}
              {renderServiceStatus(account, presentation.displayName)}
              {compactNotice && issue}
            </div>
            {renderResetCreditControls(account, 'availableExpiry')}
            {!compactNotice && issue}
            {isApiKeyAccount && renderApiConnection(account, apiProviderName,
              isCockpitAccount || isSub2ApiUsageAccount || isTokenPlanUsageAccount || isOpenAIOfficialUsageAccount(account))}
            {shouldRenderQuotaSection && (
              <div className="codex-quota-section">
                {showApiKeyUsagePanel ? (
                  renderApiKeyUsagePanel(account, apiKeyUsageProvider)
                ) : (
                  <>
                    {account.plan_type !== 'self_serve_business_usage_based' && <CodexQuotaMiniRows items={quotaItems} t={t} variant="overview" />}
                    <CodexTeamQuotaHistory account={account} />
                    {quotaItems.length === 0 && (
                      <div className="quota-empty">
                        {t("common.shared.quota.noData", "暂无配额数据")}
                      </div>
                    )}
                    {isPendingOAuthAccount && (
                      <div className="codex-card-action-inline">
                        <button
                          className="btn btn-sm btn-outline"
                          onClick={() => openCodexAddModal("oauth", account)}
                          title={t("common.shared.addModal.oauth", "OAuth 授权")}
                        >
                          {t("common.shared.addModal.oauth", "OAuth 授权")}
                        </button>
                      </div>
                    )}
                  </>
                )}
              </div>
            )}
            <div className="codex-card-bottom">
              {renderAccountRefreshFeedback(account.id)}
              <div className="card-footer">
                <div className="card-actions">
                  <button
                    className="card-action-btn dock-switch"
                    onClick={() => handleSwitch(account.id)}
                    disabled={!!switching || Boolean(switchOrLaunchBlockedReason)}
                    title={
                      switchOrLaunchBlockedReason || t("codex.switch", "切换")
                    }
                  >
                    {switching === account.id ? (
                      <RefreshCw size={14} className="loading-spinner" />
                    ) : (
                      <Play size={14} />
                    )}
                    {t("codex.switch", "切换")}
                  </button>
                  {!isPendingOAuthAccount &&
                    (!isApiKeyAccount ||
                      (isNewApiAccount && !hideRelayQuota) ||
                      canRefreshApiKeyUsage(account, apiKeyUsageProvider)) && (
                      <button
                        className="card-action-btn dock-refresh"
                        onClick={() => void handleOverviewAccountRefresh(account, apiKeyUsageProvider)}
                        disabled={quotaRefreshPending}
                        title={t("common.shared.refreshQuota", "刷新配额")}
                      >
                        <RotateCw
                          size={14}
                          className={quotaRefreshPending ? "loading-spinner" : ""}
                        />
                        {t("common.refresh", "刷新")}
                      </button>
                    )}
                  {renderAccountMenu(account, presentation.displayName, quotaItems)}
                </div>
              </div>
            </div>
          </AccountCard>
        );
      });
    };

    const renderTableRows = (items: typeof filteredAccounts, columns: AccountColumn[], groupKey?: string) =>
      items.map((account) => {
        if (acpSource(account)) return (
          <CodexPlatformAccount key={groupKey ? groupKey + '-' + account.id : account.id}
            account={account} view="table" columns={columns} current={overviewCurrentAccountId === account.id} selected={selected.has(account.id)}
            serviceStatus={renderServiceStatus(account, account.account_name || account.email)}
            mask={maskAccountText} onToggle={() => handleToggleOverviewAccount(account.id)}
            onLaunch={() => void handleSwitch(account.id)} onDelete={() => handleDelete(account.id)}
          />
        );
        const presentation = resolvePresentation(account);
        const isCurrent = overviewCurrentAccountId === account.id;
        const isApiKeyAccount = isCodexApiKeyAccount(account);
        const isCockpitAccount = isApiKeyAccount && Boolean(apiKeyUsageMap[account.id]?.summary?.cockpit);
        const serverRevokedReauth = isCodexServerRevokedReauth(account);
        const refreshTokenReusedState = isCodexRefreshTokenReusedAccount(account);
        const switchOrLaunchBlockedReason =
          getCodexSwitchOrLaunchBlockedReason(account);
        const isPendingOAuthAccount = isPendingOAuthCodexAccount(account);
        const isNewApiAccount = isCodexNewApiAccount(account);
        const isChatCompletionsApiKey =
          isCodexChatCompletionsApiKeyAccount(account);
        const isEditingApiKeyName =
          isApiKeyAccount && editingApiKeyNameId === account.id;
        const isSavingApiKeyName = savingApiKeyNameId === account.id;
        const quotaItems = applyWindowStatsToQuotaItems(
          account,
          resolveVisibleQuotaItems(
            presentation,
            isApiKeyAccount,
            isNewApiAccount,
          ),
        );
        const reauthErrorMeta = resolveQuotaErrorMeta(
          !refreshTokenReusedState && account.requires_reauth && account.reauth_reason
            ? {
                message: account.reauth_reason,
                timestamp: account.token_updated_at || account.last_used,
              }
            : undefined,
        );
        const quotaErrorMeta = resolveQuotaErrorMeta(
          refreshTokenReusedState ? undefined : account.quota_error,
        );
        const accountIssueMeta = reauthErrorMeta.rawMessage
          ? reauthErrorMeta
          : quotaErrorMeta;
        const hasQuotaError = Boolean(accountIssueMeta.rawMessage);
        const isRefreshTokenNotice = isCodexRefreshTokenNoticeOnly(account);
        const isClientReauthNotice =
          !serverRevokedReauth &&
          !refreshTokenReusedState &&
          isCodexApiUsableReauthNotice(account);
        const isQuotaRefreshNotice =
          isClientReauthNotice ||
          (!reauthErrorMeta.rawMessage &&
            quotaErrorMeta.isRefreshRequestFailure &&
            !quotaErrorMeta.statusCode &&
            !quotaErrorMeta.errorCode);
        const accountIssueDisplayText = isRefreshTokenNotice
          ? t(
              "codex.quotaError.authRefreshDeferred",
              "refresh_token 已失效；当前 access_token 仍可用于 API 服务，但不能切换到官方客户端，请重新授权后再切号。",
            )
          : accountIssueMeta.displayText;
        const accountIssueBadge = isRefreshTokenNotice
          ? t("codex.authError.badge", "授权异常")
          : isQuotaRefreshNotice
            ? t("codex.quotaError.refreshFailedBadge", "刷新失败")
            : reauthErrorMeta.rawMessage
              ? t("codex.authError.badge", "授权异常")
              : accountIssueMeta.statusCode ||
                t("codex.quotaError.badge", "配额异常");
        const showReauthorizeAction =
          !isApiKeyAccount &&
          !isRefreshTokenNotice &&
          (isPendingOAuthAccount ||
            isCodexAccountReauthRequired(account) ||
            (hasQuotaError && shouldOfferReauthorizeAction(accountIssueMeta)));
        const apiProviderName = resolveApiProviderDisplayName(account);
        const apiKeyUsageProvider = resolveUsageProviderForApiKeyAccount(account);
        const isSponsorApiKeyAccount =
          isApiKeyAccount &&
          isSponsorModelProvider(
            apiKeyUsageProvider,
            sponsorApiProviderTemplates,
          );
        const apiKeyUsageMode = resolveApiKeyUsageMode(
          apiKeyUsageMap[account.id]?.summary,
        );
        const showApiKeyUsagePanel = isCockpitAccount || (isApiKeyAccount && !hideRelayQuota) || shouldShowCodexApiKeyUsagePanel(
          account,
          hideRelayQuota,
        );
        const isSub2ApiUsageAccount =
          showApiKeyUsagePanel &&
          (apiKeyUsageMode === "sub2api" ||
            apiKeyUsageProvider?.integrationType === "sub2api");
        const isTokenPlanUsageAccount =
          showApiKeyUsagePanel && apiKeyUsageMode === "token_plan";
        const isQuotaAwareApiKeyAccount =
          showApiKeyUsagePanel &&
          !isSponsorApiKeyAccount &&
          (apiKeyUsageMode !== null ||
            isDeepSeekAccount(account) ||
            apiKeyUsageProvider?.integrationType === "new_api" ||
            apiKeyUsageProvider?.integrationType === "sub2api");
        const officialApi = isCodexOfficialApiAccount(account);
        const { className: displayPlanClass, label: displayPlanLabel } = getCodexOverviewPlanBadge(
          presentation, {
            isCockpitAccount, officialApi, isSponsorApiKeyAccount, isQuotaAwareApiKeyAccount,
            providerName: isSponsorApiKeyAccount ? apiProviderName : undefined,
          },
        );
        const subscriptionInfo = resolveSubscriptionPresentation(account);
        const showSubscriptionRefreshAction =
          !isApiKeyAccount &&
          !isPendingOAuthAccount &&
          subscriptionInfo.bucket !== "access_token_only";
        const isSubscriptionRefreshPending =
          refreshingSubscriptionAccountId === account.id ||
          accountRefreshStates.get(account.id) === "pending" ||
          refreshing === account.id;
        const quotaRefreshPending = isQuotaRefreshPending(account, apiKeyUsageProvider);
        return (
          <tr
            key={groupKey ? `${groupKey}-${account.id}` : account.id}
            className={`${isCurrent ? "current" : ""} ${isPendingOAuthAccount ? "pending-auth" : ""} ${isNewApiAccount ? "new-api-exclusive" : ""} ${isQuotaAwareApiKeyAccount ? "api-key-usage-account" : ""} ${isSponsorApiKeyAccount ? "sponsor-api-account" : ""}`}
          >
            <td>
              <input
                type="checkbox"
                aria-label={maskAccountText(presentation.displayName)}
                checked={selected.has(account.id)}
                onChange={() => handleToggleOverviewAccount(account.id)}
              />
            </td>
            <td>
              <div className="account-cell">
                <div className="account-main-line">
                  {isEditingApiKeyName ? (
                    <input
                      className="account-email-text inline-name-editor"
                      value={editingApiKeyNameValue}
                      onChange={(event) =>
                        setEditingApiKeyNameValue(event.target.value)
                      }
                      onBlur={() => void handleSubmitInlineRename(account)}
                      onKeyDown={(event) => {
                        if (event.key === "Enter") {
                          event.preventDefault();
                          void handleSubmitInlineRename(account);
                        } else if (event.key === "Escape") {
                          event.preventDefault();
                          inlineRenameDiscardRef.current = true;
                          clearInlineRename();
                        }
                      }}
                      disabled={isSavingApiKeyName}
                      autoFocus
                    />
                  ) : (
                    <span
                      className={`account-email-text ${isApiKeyAccount ? "editable" : ""}`}
                      title={maskAccountText(presentation.displayName)}
                      onDoubleClick={() => handleAccountNameDoubleClick(account)}
                    >
                      {maskAccountText(presentation.displayName)}
                    </span>
                  )}
                  {isCurrent && (
                    <span className="mini-tag current">
                      {t("codex.current", "当前")}
                    </span>
                  )}
                </div>
                {renderAccountRefreshFeedback(account.id)}
                {renderWakeupResult(account.id)}
                <div className="dock-account-meta">
                  {renderAccountContext(account)}
                  {renderServiceStatus(account, presentation.displayName)}
                </div>
                {renderResetCreditControls(account, 'availableExpiry')}
                {isApiKeyAccount && renderApiConnection(account, apiProviderName,
                  isCockpitAccount || isSub2ApiUsageAccount || isTokenPlanUsageAccount || isOpenAIOfficialUsageAccount(account))}
              </div>
            </td>
            {columns.map(column => {
              if (column === "plan") return (
                <td key={column} data-column={column}>
                    <span className={`tier-badge ${displayPlanClass}`}
                      title={officialApi ? t("codex.officialApi.hint") : undefined}>
                      {displayPlanLabel}
                    </span>
                    {!isPendingOAuthAccount && hasQuotaError && (
                      <div className={isQuotaRefreshNotice ? "dock-list-notice" : "dock-list-error"}>
                        {renderQuotaErrorInline({
                          accountName: maskAccountText(presentation.displayName),
                          accountContext: {
                            id: account.id,
                            timestamp: isRefreshTokenNotice ? account.token_updated_at : account.quota_error?.timestamp,
                          },
                          compactLabel: accountIssueBadge,
                          displayText: accountIssueDisplayText,
                          rawMessage: accountIssueMeta.rawMessage,
                          isVerbose: accountIssueMeta.isVerbose,
                          detailSummary: accountIssueDisplayText,
                          detailReauthorizeAccountId: isRefreshTokenNotice || showReauthorizeAction ? account.id : undefined,
                        })}
                        {showReauthorizeAction && (
                          <button type="button" className="dock-reauthorize" onClick={() => openCodexAddModal("tempLogin", account)}>
                            {t("common.reauthorize", "重新授权")}
                          </button>
                        )}
                      </div>
                    )}
                </td>
              );
              if (column === "expiry") return (
                <td key={column} data-column={column}>
                    {isApiKeyAccount ? (
                      isNewApiAccount ? (
                        <div
                          className="codex-subscription-table-cell"
                          title={presentation.planLabel}
                        >
                          <span className="codex-subscription-badge new-api-exclusive">
                            {presentation.planLabel}
                          </span>
                        </div>
                      ) : (
                        <span className="codex-subscription-table-empty">-</span>
                      )
                    ) : (
                      <div
                        className="codex-subscription-table-cell"
                        title={subscriptionInfo.titleText}
                      >
                        <div className="codex-subscription-table-head">
                          <span
                            className={`codex-subscription-badge ${subscriptionInfo.tone}`}
                          >
                            {subscriptionInfo.valueText}
                          </span>
                          {showSubscriptionRefreshAction && (
                            <button
                              type="button"
                              className="codex-subscription-refresh-btn"
                              onClick={() =>
                                void handleRefreshSubscriptionInfo(account.id)
                              }
                              disabled={isSubscriptionRefreshPending}
                              title={t("codex.subscription.refresh")}
                              aria-label={t("codex.subscription.refresh")}
                            >
                              <RotateCw size={12} className={isSubscriptionRefreshPending ? "loading-spinner" : ""} />
                            </button>
                          )}
                        </div>
                        {subscriptionInfo.timestampMs != null && (
                          <span className="codex-subscription-date">
                            {subscriptionInfo.detailText}
                          </span>
                        )}
                      </div>
                    )}
                </td>
              );
              return (
                <td key={column} data-column={column}>
                    {showApiKeyUsagePanel ? (
                      renderApiKeyUsagePanel(account, apiKeyUsageProvider, "table")
                    ) : isChatCompletionsApiKey || (isApiKeyAccount && hideRelayQuota) ? (
                      <span className="codex-subscription-table-empty">-</span>
                    ) : (
                      <>
                        <div className="quota-grid">
                          {account.plan_type !== 'self_serve_business_usage_based' && <CodexQuotaMiniRows items={quotaItems} t={t} variant="list" />}
                          <CodexTeamQuotaHistory account={account} />
                          {quotaItems.length === 0 && !isPendingOAuthAccount && (
                            <span style={{ color: "var(--text-muted)", fontSize: 13 }}>
                              {t("common.shared.quota.noData", "暂无配额数据")}
                            </span>
                          )}
                        </div>
                        {isPendingOAuthAccount && (
                          <div className="quota-error-inline table quota-refresh-notice">
                            <Info size={12} />
                            <span>
                              {t("common.shared.quota.noData", "暂无配额数据")}
                            </span>
                            <button
                              className="btn btn-sm btn-outline"
                              onClick={() => openCodexAddModal("oauth", account)}
                              title={t("common.shared.addModal.oauth", "OAuth 授权")}
                            >
                              {t("common.shared.addModal.oauth", "OAuth 授权")}
                            </button>
                          </div>
                        )}
                      </>
                    )}
                </td>
              );
            })}
            <td>
              <div className="dock-list-actions">
                <button
                  className="dock-switch"
                  aria-label={t("codex.switch", "切换")}
                  onClick={() => handleSwitch(account.id)}
                  disabled={!!switching || Boolean(switchOrLaunchBlockedReason)}
                  title={switchOrLaunchBlockedReason || t("codex.switch", "切换")}
                >
                  {switching === account.id ? (
                    <RefreshCw size={14} className="loading-spinner" />
                  ) : (
                    <Play size={14} />
                  )}
                  <span>{t("codex.switch", "切换")}</span>
                </button>
                {!isPendingOAuthAccount &&
                  (!isApiKeyAccount ||
                    (isNewApiAccount && !hideRelayQuota) ||
                    canRefreshApiKeyUsage(account, apiKeyUsageProvider)) && (
                    <button
                      className="dock-refresh"
                      aria-label={t("common.shared.refreshQuota", "刷新配额")}
                      onClick={() => void handleOverviewAccountRefresh(account, apiKeyUsageProvider)}
                      disabled={quotaRefreshPending}
                      title={t("common.shared.refreshQuota", "刷新配额")}
                    >
                      <RotateCw
                        size={14}
                        className={quotaRefreshPending ? "loading-spinner" : ""}
                      />
                    </button>
                  )}
                {renderAccountMenu(account, presentation.displayName, quotaItems)}
              </div>
            </td>
          </tr>
        );
      });
  
    const externalImportRunning = [
      "receiving",
      "fetching",
      "parsing",
      "importing",
      "refreshing",
    ].includes(externalImportProgress.status);
    const externalImportStepIndex = (() => {
      switch (externalImportProgress.status) {
        case "receiving":
          return 0;
        case "fetching":
          return 1;
        case "parsing":
          return 2;
        case "importing":
          return 3;
        case "refreshing":
          return 4;
        case "success":
        case "partial":
        case "error":
          return 5;
        default:
          return -1;
      }
    })();
    const externalImportSteps = [
      t("common.shared.externalImport.stepReceive", "接收导入请求"),
      t("common.shared.externalImport.stepFetch", "获取导入包"),
      t("common.shared.externalImport.stepParse", "解析 Codex JSON"),
      t("common.shared.externalImport.stepImport", "导入账号"),
      t("common.shared.externalImport.stepRefresh", "刷新账号列表"),
    ];
    const externalImportPercent = Math.max(
      0,
      Math.min(100, Math.round(externalImportProgress.progress)),
    );
    const handleCopyExternalImportErrors = async () => {
      const content = externalImportProgress.failures
        .map((item) => `${item.index}. ${item.label}: ${item.error}`)
        .join("\n");
      if (!content) return;
      await navigator.clipboard.writeText(content).catch(() => {});
      setMessage({
        text: t("common.shared.externalImport.copied", "已复制"),
        tone: "success",
      });
    };
    const handleViewExternalImportAccounts = () => {
      setActiveTab("overview");
      closeExternalImportProgressModal();
    };

    useEffect(() => {
      if (externalImportRunning) {
        setExternalImportSyncError(null);
      }
    }, [externalImportRunning]);

    const renderApiKeyUsageDetailModal = () => {
      const account = apiKeyUsageDetailAccount;
      if (!account || (hideRelayQuota && !apiKeyUsageMap[account.id]?.summary?.cockpit
        && !shouldShowCodexApiKeyUsagePanel(account, true))) return null;
      const provider = resolveUsageProviderForApiKeyAccount(account);
      const state = isOpenAIOfficialUsageAccount(account, provider?.baseUrl)
        ? currentOpenAIUsageState(provider, account.openai_api_key ?? '', apiKeyUsageMap[account.id]) : apiKeyUsageMap[account.id];
      const summary = state?.summary;
      const usageMode =
        resolveApiKeyUsageMode(summary) ??
        (isOpenAIOfficialUsageAccount(account, provider?.baseUrl) ? "openai_official" : provider?.integrationType === "sub2api" ? "sub2api" : null);
      if (!usageMode) return null;
      const coreDetailKeys =
        usageMode === "new_api"
          ? new Set(["mode", "totalGranted", "totalAvailable", "expiresAt"])
          : usageMode === "sub2api"
            ? new Set(["mode", "remaining", "todayRequests", "todayTokens"])
            : usageMode === "deepseek"
              ? new Set([
                  "mode",
                  "totalBalance",
                  "grantedBalance",
                  "toppedUpBalance",
                ])
              : usageMode === "token_plan"
                ? new Set(["mode", "remaining", "planName", "expiresAt"])
                : new Set<string>();
      const details = (summary?.details ?? []).filter(
        (item) => !coreDetailKeys.has(item.key),
      );
      const visible = visibleApiKeyAccountIds.has(account.id);
      const apiKeyDisplay = resolveApiKeyDisplayText(account, visible);
      const baseUrl =
        resolveAccountUsageBaseUrl(account, provider?.baseUrl) || "-";
      const newApiQuota = resolveNewApiQuotaSnapshot(summary);
      const summaryDetails =
        usageMode === "new_api"
          ? [
              {
                key: "totalGranted",
                label: t(
                  "codex.modelProviders.usage.fields.totalGranted",
                  "授予额度",
                ),
                value: formatApiKeyUsageMoney(newApiQuota.granted, summary?.unit),
              },
              {
                key: "totalAvailable",
                label: t(
                  "codex.modelProviders.usage.fields.totalAvailable",
                  "可用额度",
                ),
                value: formatApiKeyUsageMoney(
                  newApiQuota.available,
                  summary?.unit,
                ),
              },
              {
                key: "expiresAt",
                label: t(
                  "codex.modelProviders.usage.fields.expiresAt",
                  "过期时间",
                ),
                value:
                  newApiQuota.expiresAt != null
                    ? formatApiKeyUsageDetailValue({
                        key: "expiresAt",
                        value: String(newApiQuota.expiresAt),
                      })
                    : "-",
              },
            ]
          : usageMode === "token_plan"
            ? [
                {
                  key: "remaining",
                  label: t(
                    "codex.modelProviders.usage.fields.remaining",
                    "Remaining",
                  ),
                  value: formatApiKeyUsageQuotaValue(
                    summary,
                    summary?.quotaRemaining ?? summary?.remaining,
                  ),
                },
                {
                  key: "planName",
                  label: t("codex.modelProviders.usage.fields.planName", "Plan"),
                  value: summary?.planName || "-",
                },
                {
                  key: "expiresAt",
                  label: t(
                    "codex.modelProviders.usage.fields.expiresAt",
                    "Next Reset",
                  ),
                  value: formatApiKeyUsageDetailByKey(
                    summary,
                    findApiKeyUsageDetail(summary, "intervalExpiresAt")
                      ? "intervalExpiresAt"
                      : findApiKeyUsageDetail(summary, "weeklyExpiresAt")
                        ? "weeklyExpiresAt"
                        : "expiresAt",
                  ),
                },
              ]
            : usageMode === "sub2api"
              ? [
                  {
                    key: "accountBalance",
                    label: t(
                      "codex.modelProviders.usage.accountBalance",
                      "账户余额",
                    ),
                    value: formatApiKeyUsageQuotaValue(
                      summary,
                      summary?.remaining ??
                        summary?.balance ??
                        summary?.quotaRemaining,
                    ),
                  },
                  {
                    key: "todayRequests",
                    label: t(
                      "codex.modelProviders.usage.fields.todayRequests",
                      "今日请求",
                    ),
                    value: summary?.todayRequests != null
                      ? formatCockpitApiInteger(summary.todayRequests)
                      : "—",
                  },
                  {
                    key: "todayTokens",
                    label: t(
                      "codex.modelProviders.usage.fields.todayTokens",
                      "今日 Token",
                    ),
                    value: summary?.todayTotalTokens != null
                      ? formatCockpitApiTokenCount(summary.todayTotalTokens)
                      : "—",
                  },
                ]
              : usageMode === "deepseek"
                ? [
                    {
                      key: "totalBalance",
                      label: t(
                        "codex.modelProviders.usage.fields.totalBalance",
                        "总余额",
                      ),
                      value: formatApiKeyUsageMoney(
                        summary?.balance,
                        summary?.unit,
                      ),
                    },
                    {
                      key: "grantedBalance",
                      label: t(
                        "codex.modelProviders.usage.fields.grantedBalance",
                        "赠金余额",
                      ),
                      value: formatApiKeyUsageDetailByKey(
                        summary,
                        "grantedBalance",
                      ),
                    },
                    {
                      key: "toppedUpBalance",
                      label: t(
                        "codex.modelProviders.usage.fields.toppedUpBalance",
                        "充值余额",
                      ),
                      value: formatApiKeyUsageDetailByKey(
                        summary,
                        "toppedUpBalance",
                      ),
                    },
                  ]
                : [];
      const summaryGridClassName =
        usageMode === "sub2api" ||
        usageMode === "new_api" ||
        usageMode === "token_plan"
          ? "cockpit-api-summary-grid compact"
          : "cockpit-api-summary-grid";
  
      return (
        <div className="modal-overlay">
          <div
            className={summary?.cockpit ? "modal-content codex-remote-key-modal" : "modal-content cockpit-api-panel-modal codex-api-key-usage-detail-modal"}
            onClick={(event) => event.stopPropagation()}
          >
            <div className="modal-header cockpit-api-panel-header">
              <div>
                <h2>{t("codex.modelProviders.usage.detailTitle", "服务面板")}</h2>
                <span className="cockpit-api-panel-subtitle">
                  {maskAccountText(resolvePresentation(account).displayName)}
                  {provider && !summary?.cockpit ? ` · ${provider.name}` : ""}
                </span>
              </div>
              <button
                className="modal-close"
                onClick={() => setApiKeyUsageDetailAccountId(null)}
                aria-label={t("common.close", "关闭")}
              >
                <X />
              </button>
            </div>
            <div className={`cockpit-api-panel-body${summary?.cockpit ? " modal-body" : ""}`}>
              <section className="cockpit-api-connection-card">
                <div className="cockpit-api-connection-row">
                  <span>{t("codex.localAccess.baseUrl", "地址")}</span>
                  <code title={baseUrl}>{baseUrl}</code>
                  <button
                    type="button"
                    className="folder-icon-btn cockpit-api-icon-btn"
                    onClick={() =>
                      void navigator.clipboard.writeText(baseUrl).catch(() => {})
                    }
                    title={t("common.copy", "复制")}
                  >
                    <Copy size={14} />
                  </button>
                </div>
                <div className="cockpit-api-connection-row">
                  <span>{t("codex.localAccess.apiKey", "密钥")}</span>
                  <code title={visible ? account.openai_api_key || "" : ""}>
                    {apiKeyDisplay}
                  </code>
                  <div className="cockpit-api-connection-actions">
                    <button
                      type="button"
                      className="folder-icon-btn cockpit-api-icon-btn"
                      onClick={() => toggleAccountApiKeyVisible(account.id)}
                      title={
                        visible
                          ? t("codex.localAccess.hideKey", "隐藏密钥")
                          : t("codex.localAccess.showKey", "显示密钥")
                      }
                    >
                      {visible ? <EyeOff size={14} /> : <Eye size={14} />}
                    </button>
                    <button
                      type="button"
                      className="folder-icon-btn cockpit-api-icon-btn"
                      onClick={() =>
                        void navigator.clipboard
                          .writeText(account.openai_api_key || "")
                          .catch(() => {})
                      }
                      title={t("common.copy", "复制")}
                      disabled={!account.openai_api_key}
                    >
                      <Copy size={14} />
                    </button>
                  </div>
                </div>
              </section>
              {summary?.cockpit ? (
                <CodexRemoteServiceDetails key={account.id} state={state!} baseUrl={baseUrl} apiKey={account.openai_api_key || ""} t={t} />
              ) : usageMode === "openai_official" ? (
                <OpenAIOfficialUsagePanel provider={provider} apiKey={account.openai_api_key ?? ""} sourceBinding={state?.sourceBinding} onRefresh={() => void refreshApiKeyUsageByAccountId(account.id)} summary={summary} loading={state?.loading} error={state?.error} detailed t={t} />
              ) : <>
                {usageMode === "custom" && <ModelProviderUsagePanel summary={summary} variant="table" />}
                {state?.loading && <p className="codex-daily-usage-note" role="status">{t("common.loading")}</p>}
                {state?.error && <p className="codex-daily-usage-note" role="status">{t("common.shared.quota.queryFailed")}</p>}
              <section className={summaryGridClassName}>
                {summaryDetails.map((item) => (
                  <div
                    className="cockpit-api-stat-card cockpit-api-stat-card-center"
                    key={item.key}
                  >
                    <span className="cockpit-api-card-label">{item.label}</span>
                    <strong>{item.value}</strong>
                  </div>
                ))}
              </section>
              <section className="cockpit-api-panel-section">
                <div className="cockpit-api-section-head">
                  <strong>
                    {t("codex.modelProviders.usage.rawFields", "服务数据")}
                  </strong>
                </div>
                <div className="cockpit-api-usage-card-grid">
                  {details.length > 0 ? (
                    details.map((item) => (
                      <div className="cockpit-api-usage-card" key={item.key}>
                        <span className="cockpit-api-card-label">
                          {formatApiKeyUsageDetailLabel(item.key, item.label)}
                        </span>
                        <strong>
                          {formatApiKeyUsageDetailValue(item, summary?.unit)}
                        </strong>
                        <small>{item.key}</small>
                      </div>
                    ))
                  ) : (
                    <div className="cockpit-api-empty-row">
                      {t("codex.cockpitApi.noStats", "暂无统计")}
                    </div>
                  )}
                </div>
              </section>
              </>}
            </div>
            <div className="modal-footer cockpit-api-panel-footer">
              <button
                className="btn btn-secondary"
                onClick={() => void refreshApiKeyUsageByAccountId(account.id)}
                disabled={state?.loading}
              >
                <RotateCw
                  size={14}
                  className={state?.loading ? "loading-spinner" : ""}
                />
                {t("common.shared.refreshQuota", "刷新配额")}
              </button>
              <button
                className="btn btn-secondary"
                onClick={() => openApiKeyCredentialsModal(account)}
              >
                <Pencil size={14} />
                {t("instances.actions.edit", "编辑")}
              </button>
              <button
                className="btn btn-primary"
                onClick={() => void handleLaunchCodexCli(account)}
                disabled={cliLaunchingAccountId === account.id}
              >
                {cliLaunchingAccountId === account.id ? (
                  <RefreshCw size={14} className="loading-spinner" />
                ) : (
                  <Terminal size={14} />
                )}
                {t("common.cliQuickLaunch", "CLI 快速启动")}
              </button>
            </div>
          </div>
        </div>
      );
    };
  
    const renderCockpitApiServicePanel = () => {
      const account = cockpitApiPanelAccount;
      if (!account) return null;
  
      const usage = getCockpitApiUsageRecord(account);
      const stats = getCockpitApiStatsRecord(account);
      const requests = toCockpitApiRecord(stats?.requests);
      const tokens = toCockpitApiRecord(stats?.tokens);
      const total = toCockpitApiRecord(stats?.total);
      const modelItems = (Array.isArray(stats?.models) ? stats.models : [])
        .map(toCockpitApiRecord)
        .filter((item): item is CockpitApiJsonRecord => Boolean(item))
        .slice(0, 8);
      const dailyItems = (Array.isArray(stats?.daily) ? stats.daily : [])
        .map(toCockpitApiRecord)
        .filter((item): item is CockpitApiJsonRecord => Boolean(item));
      const visible = visibleApiKeyAccountIds.has(account.id);
      const apiKeyDisplay = resolveApiKeyDisplayText(account, visible);
      const baseUrl = (account.api_base_url || "").trim() || COCKPIT_API_BASE_URL;
      const quotaText = readCockpitApiString(usage, "summary_display") || "-";
      const cockpitApiAccountBalanceText =
        resolveCockpitApiAccountBalanceText(account);
      const usedPercent = readCockpitApiNumber(usage, "used_percent");
      const requestCount = readCockpitApiNumber(requests, "total");
      const todayCount = readCockpitApiNumber(requests, "today");
      const last7Count = readCockpitApiNumber(requests, "last_7_days");
      const last30Count = readCockpitApiNumber(requests, "last_30_days");
      const totalTokens = readCockpitApiNumber(tokens, "total");
      const totalQuotaDisplay = readCockpitApiString(total, "quota_display");
      const panelDisplayName = resolvePresentation(account).displayName;
      const hasStats = Boolean(stats);
      const usedPercentText = `${formatCockpitApiInteger(usedPercent)}%`;
      const summaryItems = [
        {
          key: "requests",
          label: t("codex.cockpitApi.requests", "请求"),
          value: formatCockpitApiInteger(requestCount),
          meta: `${t("codex.cockpitApi.today", "今日")} ${formatCockpitApiInteger(todayCount)}`,
        },
        {
          key: "periods",
          label: t("codex.cockpitApi.periods", "周期"),
          value: `7d ${formatCockpitApiInteger(last7Count)}`,
          meta: `30d ${formatCockpitApiInteger(last30Count)}`,
        },
        {
          key: "tokens",
          label: t("codex.cockpitApi.tokens", "Tokens"),
          value: formatCockpitApiTokenCount(totalTokens),
          meta: `${t("codex.cockpitApi.quotaUsed", "消耗")} ${totalQuotaDisplay || "-"}`,
        },
      ];
  
      return (
        <div className="modal-overlay">
          <div
            className="modal-content cockpit-api-panel-modal"
            onClick={(event) => event.stopPropagation()}
          >
            <div className="modal-header cockpit-api-panel-header">
              <div>
                <h2>
                  {t("codex.cockpitApi.panelTitle", "Cockpit Api 服务面板")}
                </h2>
                <span className="cockpit-api-panel-subtitle">
                  {maskAccountText(panelDisplayName)}
                </span>
              </div>
              <button
                className="modal-close"
                onClick={() => setCockpitApiPanelAccountId(null)}
                aria-label={t("common.close", "关闭")}
              >
                <X />
              </button>
            </div>
  
            <div className="cockpit-api-panel-body">
              <section className="cockpit-api-connection-card">
                <div className="cockpit-api-connection-row">
                  <span>{t("codex.localAccess.baseUrl", "地址")}</span>
                  <code title={baseUrl}>{baseUrl}</code>
                  <button
                    type="button"
                    className="folder-icon-btn cockpit-api-icon-btn"
                    onClick={() =>
                      void navigator.clipboard.writeText(baseUrl).catch(() => {})
                    }
                    title={t("common.copy", "复制")}
                  >
                    <Copy size={14} />
                  </button>
                </div>
                <div className="cockpit-api-connection-row">
                  <span>{t("codex.localAccess.apiKey", "密钥")}</span>
                  <code title={visible ? account.openai_api_key || "" : ""}>
                    {apiKeyDisplay}
                  </code>
                  <div className="cockpit-api-connection-actions">
                    <button
                      type="button"
                      className="folder-icon-btn cockpit-api-icon-btn"
                      onClick={() => toggleAccountApiKeyVisible(account.id)}
                      title={
                        visible
                          ? t("codex.localAccess.hideKey", "隐藏密钥")
                          : t("codex.localAccess.showKey", "显示密钥")
                      }
                    >
                      {visible ? <EyeOff size={14} /> : <Eye size={14} />}
                    </button>
                    <button
                      type="button"
                      className="folder-icon-btn cockpit-api-icon-btn"
                      onClick={() =>
                        void navigator.clipboard
                          .writeText(account.openai_api_key || "")
                          .catch(() => {})
                      }
                      title={t("common.copy", "复制")}
                      disabled={!account.openai_api_key}
                    >
                      <Copy size={14} />
                    </button>
                  </div>
                </div>
              </section>
  
              <section className="cockpit-api-summary-grid">
                <div className="cockpit-api-balance-card">
                  <span className="cockpit-api-card-label">
                    {t("codex.cockpitApi.balance", "额度")}
                  </span>
                  <strong>{quotaText}</strong>
                  {cockpitApiAccountBalanceText && (
                    <small className="cockpit-api-balance-meta">
                      {t("codex.modelProviders.usage.accountBalance", "账户余额")}
                      ：{cockpitApiAccountBalanceText}
                    </small>
                  )}
                  <div className="cockpit-api-progress-row">
                    <div className="cockpit-api-progress-track">
                      <div
                        className="cockpit-api-progress-bar"
                        style={{ width: usedPercentText }}
                      />
                    </div>
                    <span>{usedPercentText}</span>
                  </div>
                </div>
                {summaryItems.map((item) => (
                  <div className="cockpit-api-stat-card" key={item.key}>
                    <span className="cockpit-api-card-label">{item.label}</span>
                    <strong>{item.value}</strong>
                    <small>{item.meta}</small>
                  </div>
                ))}
              </section>
  
              {hasStats ? (
                <div className="cockpit-api-stats-grid">
                  <section className="cockpit-api-panel-section">
                    <div className="cockpit-api-section-head">
                      <strong>
                        {t("codex.cockpitApi.modelStats", "模型统计")}
                      </strong>
                    </div>
                    <div className="cockpit-api-usage-list">
                      {modelItems.length > 0 ? (
                        modelItems.map((item) => {
                          const modelName =
                            readCockpitApiString(item, "model_name") || "-";
                          const count = readCockpitApiNumber(
                            item,
                            "request_count",
                          );
                          const modelTokens = readCockpitApiNumber(
                            item,
                            "total_tokens",
                          );
                          const quotaDisplay = readCockpitApiString(
                            item,
                            "quota_display",
                          );
                          return (
                            <div
                              className="cockpit-api-usage-row"
                              key={modelName}
                            >
                              <div>
                                <span className="cockpit-api-usage-name">
                                  {modelName}
                                </span>
                                <small>
                                  {t("codex.cockpitApi.requests", "请求")}{" "}
                                  {formatCockpitApiInteger(count)}
                                </small>
                              </div>
                              <div className="cockpit-api-usage-values">
                                <span>
                                  {t("codex.cockpitApi.tokens", "Tokens")}{" "}
                                  {formatCockpitApiTokenCount(modelTokens)}
                                </span>
                                <strong>{quotaDisplay || "-"}</strong>
                              </div>
                            </div>
                          );
                        })
                      ) : (
                        <div className="cockpit-api-empty-row">
                          {t("codex.cockpitApi.noStats", "暂无统计")}
                        </div>
                      )}
                    </div>
                  </section>
  
                  <section className="cockpit-api-panel-section">
                    <div className="cockpit-api-section-head">
                      <strong>
                        {t("codex.cockpitApi.dailyStats", "每日统计")}
                      </strong>
                    </div>
                    <div className="cockpit-api-usage-list">
                      {dailyItems.length > 0 ? (
                        dailyItems.map((item) => {
                          const date = readCockpitApiString(item, "date") || "-";
                          const count = readCockpitApiNumber(
                            item,
                            "request_count",
                          );
                          const dayTokens = readCockpitApiNumber(
                            item,
                            "total_tokens",
                          );
                          const quotaDisplay = readCockpitApiString(
                            item,
                            "quota_display",
                          );
                          return (
                            <div className="cockpit-api-usage-row" key={date}>
                              <div>
                                <span className="cockpit-api-usage-name">
                                  {date}
                                </span>
                                <small>
                                  {t("codex.cockpitApi.requests", "请求")}{" "}
                                  {formatCockpitApiInteger(count)}
                                </small>
                              </div>
                              <div className="cockpit-api-usage-values">
                                <span>
                                  {t("codex.cockpitApi.tokens", "Tokens")}{" "}
                                  {formatCockpitApiTokenCount(dayTokens)}
                                </span>
                                <strong>{quotaDisplay || "-"}</strong>
                              </div>
                            </div>
                          );
                        })
                      ) : (
                        <div className="cockpit-api-empty-row">
                          {t("codex.cockpitApi.noStats", "暂无统计")}
                        </div>
                      )}
                    </div>
                  </section>
                </div>
              ) : (
                <div className="cockpit-api-empty-state">
                  {t(
                    "codex.cockpitApi.refreshHint",
                    "点击刷新后会同步当前 API key 的统计。",
                  )}
                </div>
              )}
            </div>
  
            <div className="modal-footer cockpit-api-panel-footer">
              <button
                className="btn btn-secondary"
                onClick={() => void handleRefresh(account.id)}
                disabled={refreshing === account.id}
              >
                <RotateCw
                  size={14}
                  className={refreshing === account.id ? "loading-spinner" : ""}
                />
                {t("common.shared.refreshQuota", "刷新配额")}
              </button>
              <button
                className="btn btn-primary"
                onClick={() => void handleLaunchCodexCli(account)}
                disabled={cliLaunchingAccountId === account.id}
              >
                {cliLaunchingAccountId === account.id ? (
                  <RefreshCw size={14} className="loading-spinner" />
                ) : (
                  <Terminal size={14} />
                )}
                {t("common.cliQuickLaunch", "CLI 快速启动")}
              </button>
            </div>
          </div>
        </div>
      );
    };
  return {
    externalImportPercent,
    externalImportRunning,
    externalImportStepIndex,
    externalImportSteps,
    handleCopyExternalImportErrors,
    handleViewExternalImportAccounts,
    renderApiKeyUsageDetailModal,
    renderCockpitApiServicePanel,
    renderAccountExtraDetails,
    renderCompactRows,
    renderGridCards,
    renderTableRows,
  };
}
