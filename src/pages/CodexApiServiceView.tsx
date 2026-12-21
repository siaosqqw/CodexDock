import { serviceSuccessRate } from "../utils/codexRequestOutcome";
import { CodexKeyMonthlyTokenAlert } from '../components/codex/CodexKeyMonthlyTokenAlert';
import { CodexClaudeCodeSettings } from "../components/codex/CodexClaudeCodeSettings";
import { CodexOfficialAccess } from "../components/codex/CodexOfficialAccess";
import { CodexApiModelRefreshButton } from "../components/codex/CodexApiModelRefreshButton";
import { appendClaudeCodeModelAliases } from "../utils/codexServiceModelAliases";
import { ModalErrorMessage } from "../components/ModalErrorMessage";
import { CodexKeyBudgetEditor, CodexKeyBudgetSummary } from '../components/codex/CodexKeyBudgetEditor';
import { requestApiLaunchPreview } from "../components/codex/apiLaunchPreviewRequest";
import { usePlatformRuntimeSupport } from "../hooks/usePlatformRuntimeSupport";
import { CodexApiServiceAccountLabel, CodexApiServiceKey } from "../components/codex/CodexApiServiceFields";
import { OverloadSettings, PoolCapacity, useOverloadPool } from "../components/codex/CodexOverloadPool";
import { defaultPoolGroups, poolAttention, poolAuthorizationHint } from "../components/codex/codexOverloadPoolModel";
import { countCodexServiceSourceAccounts } from "../utils/codexServiceMemberView";
import { aggregateCodexServiceAccountStats, codexServiceAccountSources } from "../utils/codexServiceAccountStats";
import { defaultPoolCapacity } from "../components/codex/codexPoolCapacity";
import { CodexLongContextRateInputs } from "../components/codex/CodexLongContextRateInputs";
import { AcpRuntimeHelp } from "../components/codex/AcpRuntimeHelp";
import { acpRuntimeMembers } from "../utils/acpRuntime";
import { CodexApiRequestLogs } from "./CodexApiRequestLogs";
import { SwitchNoticeSelect } from "../components/codex/SwitchNoticeSelect";
import { CodexKeyReasoningLimitEditor } from "../components/codex/CodexKeyReasoningLimitEditor";
import { CodexKeyModelAllowlistEditor } from "../components/codex/CodexKeyModelAllowlistEditor";
import { useEffect, useMemo, useState } from "react";
import { openServiceAccounts, useServiceLogTarget } from "../desk/accountNavigation";
import { CodexRoutingMemberSettings } from "../components/codex/CodexRoutingMemberSettings";
import { CodexCustomRoutingDialog } from "../components/CodexCustomRoutingDialog";
import { CodexReceiveTimeoutField } from "../components/codex/CodexReceiveTimeoutField";
import { CodexOverloadHistory, useCodexOverloadCounts } from "./CodexOverloadHistory";
import { isCodexApiKeyAccount, isCodexChatgptPlanAccount } from "../types/codex";
import { formatCodexGatewayModeError } from "../utils/codexGatewayError";
import { CodexSessionIdentityMappingControl } from "../components/codex/CodexSessionIdentityMappingControl";
import { CodexSpeedControl } from "../components/codex/CodexSpeedControl";
import { Activity, BadgeDollarSign, ChevronRight, CircleHelp, Clock3, Code2, KeyRound, Server, Users, ChevronDown, Check, CircleAlert, Copy, Gauge, Image, Pin, PinOff, Play, Plus, Power, RefreshCw, RotateCw, Route, ShieldCheck, SlidersHorizontal, Trash2, Undo2, Wrench, X } from "lucide-react";
import { CodexIcon } from "../components/icons/CodexIcon";
import { isCodexApiKeyScopeAccountActive, selectCodexApiKeyScopeAccounts } from "../utils/codexApiKeyAccountScope";
import * as codexLocalAccessService from "../services/codexLocalAccessService";
import { buildCodexAccountPresentation } from "../presentation/platformAccountPresentation";
import { formatCodexQuotaPoolPlanLabel, formatCodexQuotaPoolPercent, formatCodexQuotaPoolWindowLabel } from "../utils/codexQuotaPool";
import { CodexServiceProviderQuotaRows } from "../components/codex/CodexServiceProviderQuotaRows";
import { CodexAcpPoolQuota } from "../components/codex/CodexAcpPoolQuota";
import { CODEX_LOCAL_ACCESS_STATUS_KEYS, resolveCodexLocalAccessRuntimeStatus } from "../utils/codexLocalAccessStatus";
import { SingleSelectDropdown } from "../components/SingleSelectDropdown";
import { CodexApiServiceTestDialog } from "../components/codex/CodexApiServiceTestDialog";
import { CodexImageForwardConfig } from "../components/CodexImageForwardConfig";
import { CodexImageModelSelect } from "../components/CodexImageModelConfig";
import { CodexAccountPoolHealthModal } from "../components/CodexAccountPoolHealthModal";
import { CodexOverloadHistory as PoolHistory } from "../components/codex/CodexOverloadHistory";
import { CodexPoolInsights } from "../components/codex/CodexPoolInsights";
import { CodexNamedAccountPools } from "../components/codex/CodexNamedAccountPools";
import { CodexStatsRangePicker } from "../components/CodexStatsRangePicker";
import { CodexServiceOverview } from "../components/codex/CodexServiceOverview";
import { CodexRoutePreviewPanel } from "../components/codex/CodexRoutePreview";
import { CodexLiveRequests, LiveCount } from "../components/codex/CodexLiveRequests";
import { CodexRequestInsights } from "../components/codex/CodexRequestInsights";
import { CodexRequestPerformance } from "../components/codex/CodexRequestPerformance";
import { CodexUsageTrend } from "../components/codex/CodexUsageTrend";
import { requestCodexOpenAddAccount } from "../utils/codexAddAccountRequest";
import { codexApiKeyInspectionCardId } from "../hooks/useCodexApiKeyInspection";
import { isCodexGatewayKeyRecoveryError } from "../utils/codexGatewayKeyRecovery";
import type {
  CodexLocalAccessUsageStats,
} from "../types/codexLocalAccess";
import "./CodexApiServicePage.css";
import "./CodexApiWorkspace.css";
import type {
  CopyField,
  useCodexApiServicePageController,
} from "./CodexApiServicePage";

const imageStatusLabels = { available: "可用", unavailable: "不可用", disabled: "已停用", unknown: "未检测" };

export type CodexApiServiceViewProps = ReturnType<typeof useCodexApiServicePageController> & { active: boolean };

/** 渲染 CodexApiServicePage 的界面；业务状态与动作统一由 Controller 提供。 */
export function CodexApiServiceView(props: CodexApiServiceViewProps) {
  const {
    accessScope,
    inspectionNoticeKey,
    dismissInspectionNotice,
    accessScopeOptions,
    accountConcurrencyWaitDraft,
    accountModelMappingDrafts,
    accountModelMappingError,
    accountModelMappingsOpen,
    accountModelRuleAllSelected,
    accountModelRuleBulkText,
    accountModelRuleCount,
    accountModelRuleDrafts,
    accountModelRuleSelected,
    accountModelRulesOpen,
    accountModelRuleError,
    accounts,
    accountsLoaded,
    healthAccounts,
    unconfirmedAccountIds,
    activating,
    activeTab,
    addAccountModelMappingRow,
    apiKeyDrafts,
    apiKeyHasFixedAccountScope,
    apiKeyInheritsAccountPool,
    apiKeyPolicyDraftFromValue,
    apiKeyPolicyDraftIsDirty,
    apiKeyPolicyDrafts,
    apiKeyStatsById,
    apiServiceIsCurrent,
    applyTimeoutPreset,
    baseUrl,
    busy: controllerBusy,
    clearTestChat,
    clientBaseUrlHost,
    clientBaseUrlHostOptions,
    collection,
    compatibilityExamples,
    cooldownCount,
    copiedField,
    disableCoolingDraft,
    displayBaseUrl,
    error,
    excludedModelsText,
    expandedApiKeyPolicyIds,
    fillDeepSeekAccountModelMappings,
    formatAccountTokenUsage,
    formatInputTextCoverage,
    formatCompactNumber,
    formatDateTime,
    formatLatencyMs,
    formatRequestResultDetail,
    formatUsdCost,
    handleActivateService,
    handleApplyAccountModelRuleBulk,
    handleClearStats,
    handleRefreshStatsDetails,
    handleCloseAccountModelMappings,
    handleCloseAccountModelRules,
    handleCloseTestDialog,
    handleCopy,
    handleCreateApiKey,
    handleSaveAccountPool,
    handleDeleteAccountPool,
    handleDetachApiKeyAccountPool,
    handleCreateTimeoutPreset,
    handleCustomStatsRangeApply,
    handleDeleteApiKey,
    handleDeleteTimeoutPreset,
    openPortRecovery,
    handleOpenAccountModelMappings,
    handleOpenAccountModelRules,
    handleOpenPricingModal,
    handleOpenTestDialog,
    handleRecoverAccounts,
    handleRepriceRequestLogs,
    handleResetApiKeyPolicy,
    handleResetTimeoutDrafts,
    handleRestartSidecar,
    handleRotateApiKey,
    handleSaveAccountModelMappings,
    handleSaveAccountModelRules,
    handleSaveApiKeyLabel,
    handleSaveApiKeyPolicy,
    handleSaveModelPricings,
    handleSaveModelRules,
    handleSavePort,
    handleSaveProxy,
    handleSaveRoutingOptions,
    handleSaveTimeouts,
    handleSendTestChatMessage,
    handleSetApiKeyAccountPriority,
    handleStatsPresetChange,
    handleToggleApiKey,
    handleToggleEnabled,
    handleUpdateAccessScope,
    handleUpdateClientBaseUrlHost,
    handleUpdateRouting,
    handleUpdateTimeoutPreset,
    healthByAccountId,
    healthModalOpen,
    imageUnavailableCount,
    immediateSseResponseDraft,
    localAccessAccounts,
    mappingDraftsFromAccount,
    mappingMemberAccounts,
    maskAccountText,
    maxAccountConcurrencyDraft,
    maxConcurrentImageRequestsDraft,
    maxRetryCredentialsDraft,
    maxRetryIntervalDraft,
    memberAccountIds,
    memberAccounts,
    memberIds,
    modelAliasesText,
    modelIds,
    notice,
    portInput,
    portKilling,
    pricingDrafts,
    pricingError,
    pricingModalOpen,
    pricingRepriceActive,
    manualRepriceRunning,
    pricingRepricePercent,
    pricingRepriceProgress,
    pricingRepriceStatusText,
    proxyInput,
    quotaPoolSummary,
    reloadState,
    removeAccountModelMappingRow,
    statsDetailsRefreshing,
    resetPricingDraft,
    responsesWebsocketsEnabledDraft,
    routingOptions,
    routingSaving,
    routingStrategy,
    selectedModelId,
    selectedStatsRangeTitle,
    selectedStatsWindow,
    selectedTimeoutPresetId,
    selectedTimeoutPresetIsCustom,
    serviceTabs,
    configTabs,
    planOverview: planGrants,
    sessionIdentityMappingEnabledDraft,
    sessionAffinityDraft,
    sessionAffinityTtlDraft,
    setAccountModelRuleBulkText,
    setAccountModelRuleDrafts,
    setAccountModelRuleSelected,
    setActiveTab,
    setApiKeyDrafts,
    setApiKeyPolicyDrafts,
    setAccountConcurrencyWaitDraft,
    setDisableCoolingDraft,
    setError,
    setExcludedModelsText,
    setHealthModalOpen,
    setImmediateSseResponseDraft,
    setMaxAccountConcurrencyDraft,
    setMaxConcurrentImageRequestsDraft,
    setSwitchNoticeModeDraft, switchNoticeModeDraft,
    setMaxRetryCredentialsDraft,
    setMaxRetryIntervalDraft,
    setModelAliasesText,
    setNotice,
    setPortInput,
    setPricingModalOpen,
    setProxyInput,
    setResponsesWebsocketsEnabledDraft,
    setSelectedModelId,
    setSessionIdentityMappingEnabledDraft,
    setSessionAffinityDraft,
    setSessionAffinityTtlDraft,
    setState,
    setStatsLogTab,
    setTestChatInput,
    setTimeoutPresetNameDraft,
    setTimeoutsError,
    setTimeoutsModalOpen,
    sidecarRestarting,
    state,
    stats,
    statsLogTab,
    statsLogTabs,
    statsRange,
    statsRangeError,
    statsTimeRange,
    summaryCards,
    t,
    testChatInput,
    testChatMessages,
    testChatScrollRef,
    testDialogError,
    testDialogOpen,
    testDialogRunning,
    testCatalog,
    timeoutDrafts,
    receiveTimeoutError,
    timeoutPresetNameDraft,
    timeoutPresetOptions,
    timeoutsError,
    timeoutsModalOpen,
    openTimeoutSettings,
    timeoutFocusField,
    timeoutFieldRef,
    toggleApiKeyPolicyExpanded,
    toggleStringSelection,
    updateAccountModelMappingDraft,
    updatePricingDraft,
    updateTimeoutDraft,
  } = props;
  const selectedClientKey = collection?.apiKeys.find(item => item.key === collection.apiKey && item.enabled);
  const configuring = configTabs.some(tab => tab.key === activeTab);
  const [showAnalysis, setShowAnalysis] = useState(false);
  const [editingWeights, setEditingWeights] = useState(false);
  const logTarget = useServiceLogTarget();
  const { overloadAccount, setOverloadAccount, setOverviewRange } = props;
  useEffect(() => {
    if (!logTarget) return;
    setOverviewRange(null);
    setOverloadAccount({ id: logTarget.id, name: logTarget.name });
    setStatsLogTab("logs");
    setActiveTab("logs");
    setShowAnalysis(false);
  }, [logTarget, setActiveTab, setStatsLogTab, setOverviewRange, setOverloadAccount]);
  const [expandLive, setExpandLive] = useState(false);
  const openLogs = (live = false) => {
    setExpandLive(live);
    setOverloadAccount(null);
    setStatsLogTab("logs");
    setActiveTab("logs");
  };
  const pool = useOverloadPool(memberAccounts, accounts, healthAccounts, collection, state, healthByAccountId, props.displaying &&
    (activeTab === "overview" || (activeTab === "logs" && statsLogTab === "accounts")));
  const defaultPool = useMemo(() => activeTab === "overview" && accountsLoaded && state
    ? defaultPoolGroups(pool.cards, pool.defaultIds) : null, [activeTab, accountsLoaded, state, pool.cards, pool.defaultIds]);
  const attention = defaultPool && pool.cards.find(card => pool.defaultIds.has(card.account.id) && poolAttention(card));
  const reauthorizePoolAccount = (targetAccountId: string) => {
    const account = accounts.find(item => item.id === targetAccountId);
    const hint = account ? poolAuthorizationHint(account, Boolean(collection?.officialAccountBindings?.[targetAccountId]))
      : "找不到原账号，请刷新后重试。";
    if (hint) return setError(hint);
    requestCodexOpenAddAccount({ targetAccountId, tab: "oauth" });
  };
  const overload = useCodexOverloadCounts(statsTimeRange.startAt, statsTimeRange.endAt, props.displaying &&
    activeTab === "logs" && statsLogTab === "accounts");
  const showOverloadHistory = (id: string, name: string) => {
    setOverloadAccount({ id, name });
    setStatsLogTab("logs");
    setActiveTab("logs");
  };
  const renderOverloadRecords = (row: (typeof pool.rows)[number], name: string) => row.accountIds.map(id => (
    <button key={id} type="button" className="btn btn-secondary btn-sm"
      title={t("codex.overload.countHint")} onClick={() => showOverloadHistory(id, name)}>
      {row.accountIds.length > 1 && (collection?.officialAccountBindings?.[id] ||
        accounts.some(endpoint => endpoint.id === id && isCodexChatgptPlanAccount(endpoint)) ? "官方 · " : "Codex · ")}
      {overload.counts && !overload.error &&
        t("codex.overload.count", { count: overload.counts[id] ?? 0 }) + " · "}
      查看记录
    </button>
  ));
  const accountStats = useMemo(() => aggregateCodexServiceAccountStats(selectedStatsWindow?.accounts ?? [], accounts,
    planGrants.accounts, planGrants.displaySourceIds), [selectedStatsWindow?.accounts, accounts, planGrants.accounts, planGrants.displaySourceIds]);
  const accountSources = useMemo(() => codexServiceAccountSources(accounts, planGrants.accounts, planGrants.displaySourceIds),
    [accounts, planGrants.accounts, planGrants.displaySourceIds]);
  const lastSeen = useMemo(() => {
    const times = new Map<string, number>();
    if (activeTab !== "logs" || statsLogTab !== "accounts") return times;
    for (const item of stats?.accounts ?? []) {
      const id = accountSources.get(item.accountId) ?? item.accountId;
      times.set(id, Math.max(times.get(id) ?? 0, item.updatedAt));
    }
    for (const [endpoint, source] of accountSources) {
      const at = times.get(source);
      if (at != null) times.set(endpoint, at);
    }
    return times;
  }, [stats?.accounts, accountSources, activeTab, statsLogTab]);
  const showHighTokenRequests = (account?: { id: string; name: string }) => {
    setOverloadAccount(null);
    if (!account) {
      props.openHighTokenRequests();
      return;
    }
    const source = accountSources.get(account.id) ?? account.id;
    const ids = [source, ...Array.from(accountSources).flatMap(([endpoint, owner]) => owner === source ? [endpoint] : [])];
    props.openHighTokenRequests({ ids: [...new Set(ids)], name: account.name });
  };
  const renderInputTextUsage = (usage?: CodexLocalAccessUsageStats) => {
    if (!usage?.inputText) return null;
    return <span title={formatInputTextCoverage(usage)}>
      {t("codex.apiService.logs.inputTextCharacters")} {usage.inputText.characters.toLocaleString()}
      {" · "}{formatInputTextCoverage(usage)}
    </span>;
  };
  const capacity = useMemo(() => state && accountsLoaded && activeTab === "overview"
    ? defaultPoolCapacity(state, healthAccounts, Date.now()) : null, [state, accountsLoaded, activeTab, healthAccounts, pool.rows]);
  const [savingOfficialAccess, setSavingOfficialAccess] = useState(false);
  const busy = controllerBusy || savingOfficialAccess;
  const activationDisabled = !collection || busy || activating || sidecarRestarting || state?.preparing || testDialogRunning;
  const claudeCodeAliasDraft = activeTab === "models" && collection?.accountIds.length
    ? appendClaudeCodeModelAliases(modelAliasesText, modelIds)
    : modelAliasesText;
  const lanBaseUrl = state?.lanBaseUrl;
  const localAccessStatus = resolveCodexLocalAccessRuntimeStatus(collection, state);
  const isMacOS = usePlatformRuntimeSupport("macos-only");
  const keyRecoveryRequired = isCodexGatewayKeyRecoveryError(state?.lastError);
  return (
    <div className="codex-api-service-page dock-api" data-tab={activeTab}>
      <nav className="desk-section-tabs dock-api-nav" aria-label="API 服务">
        {serviceTabs.map(tab => (
          <button key={tab.key} type="button" aria-pressed={activeTab === tab.key}
            onClick={() => tab.key === "logs" ? openLogs() : setActiveTab(tab.key)}>
            {tab.label}
          </button>
        ))}
        <button type="button" aria-pressed={configuring} onClick={() => setActiveTab("keys")}>
          <SlidersHorizontal size={15} />配置
        </button>
      </nav>

      <main className="codex-api-service-content">
        <section className="dock-api-toolbar" aria-label={t("codex.apiService.title", "Codex API 服务")}>
          <div className="dock-api-runtime" role="status">
            <span
              className={`codex-api-service-status ${localAccessStatus}`}
            >
              {!state ? (error ? "状态未知" : "正在读取服务状态…")
                : !state.running && collection?.enabled && (state.preparing || state.recovering)
                ? t("instances.status.starting", "启动中")
                : t(CODEX_LOCAL_ACCESS_STATUS_KEYS[localAccessStatus])}
            </span>
            {state?.preparing && state.preparationTotal > 0 && (
              <span className="codex-api-service-current-tag">
                {t("common.loading", "加载中...")} {state.preparationCompleted}/
                {state.preparationTotal}
              </span>
            )}
            {state?.refreshingAccounts && state.accountRefreshTotal > 0 && (
              <span className="codex-api-service-current-tag">
                {t("common.loading", "加载中...")} {state.accountRefreshCompleted}/
                {state.accountRefreshTotal}
              </span>
            )}
            {collection && <span className="dock-api-port">端口 {collection.port}</span>}
          </div>
          <div className="dock-api-operations">
            {activeTab === "overview" && props.displaying && state?.running && collection?.gatewayMode === "native" &&
              <div className="dock-api-live-count"><LiveCount openLogs={() => openLogs(true)} /></div>}
            {!state && error && (
              <button type="button" className="btn btn-secondary" onClick={() => {
                setError("");
                void reloadState().catch(reason => setError(String(reason).replace(/^Error:\s*/, "")));
              }}>
                <RefreshCw size={14} />重新读取
              </button>
            )}
            {state && <button
              type="button"
              className={`btn ${collection?.enabled ? "btn-secondary dock-api-stop" : "btn-primary"}`}
              onClick={() => void handleToggleEnabled()}
              disabled={!collection || busy || activating || sidecarRestarting || (!collection.enabled && testDialogRunning)}
            >
              <Power size={14} />
              {collection?.enabled
                ? t("codex.localAccess.disableService", "停用服务")
                : t("codex.localAccess.enableService", "启用服务")}
            </button>}
          </div>
        </section>

        {configuring && (
          <div className="codex-api-config-navigation">
            <div className="codex-api-config-context">
              <SlidersHorizontal size={15} aria-hidden="true" />
              <span>{t("codex.apiService.configLabel", "服务配置")}</span>
              <small>{t("codex.apiService.configHint", "选择要调整的服务范围")}</small>
            </div>
            <nav className="codex-api-service-subtabs dock-api-config-tabs" aria-label={t("codex.apiService.configLabel", "服务配置")}>
              {configTabs.map(tab => (
                <button key={tab.key} type="button" aria-pressed={activeTab === tab.key}
                  aria-current={activeTab === tab.key ? "page" : undefined}
                  className={activeTab === tab.key ? "active" : ""} onClick={() => setActiveTab(tab.key)}>
                  {tab.label}
                </button>
              ))}
            </nav>
          </div>
        )}
        {activeTab !== "logs" && props.needsRangeStats && statsRangeError && (
          <div className="codex-api-service-message error" role="alert">
            <CircleAlert size={15} />
            <span>统计刷新失败，{statsRangeError}</span>
          </div>
        )}
        {props.active && collection && acpRuntimeMembers(
          collection.accountIds, collection.pausedAccountIds,
        ).map(platform => <AcpRuntimeHelp key={platform} platform={platform} />)}
        {(error || notice || inspectionNoticeKey || state?.lastError || state?.statsSnapshotPending || state?.recovering || pricingRepriceActive) && (
          <div className="codex-api-service-message-stack">
            {state?.statsSnapshotPending && (
              <div className="codex-api-service-message warning" role="status">
                <CircleAlert size={15} />
                <span>{t("codex.apiService.statsPending")}</span>
              </div>
            )}
            {inspectionNoticeKey && (
              <div className="codex-api-service-message warning" role="status">
                <CircleAlert size={15} />
                <span>{t(inspectionNoticeKey)}</span>
                <button type="button" className="codex-api-service-message-dismiss"
                  onClick={dismissInspectionNotice} aria-label={t("common.close")}>
                  <X size={14} />
                </button>
              </div>
            )}
            {state?.recovering && (
              <div className="codex-api-service-message info" role="status">
                <RefreshCw size={15} className="loading-spinner" />
                <span>{t("codex.apiService.recovery.progress", {
                  attempt: state.recoveryAttempt ?? 0,
                  total: state.recoveryTotal ?? 5,
                })}</span>
              </div>
            )}
            {error && error !== state?.lastError && (
              <div className="codex-api-service-message error">
                <CircleAlert size={15} />
                <span>{formatCodexGatewayModeError(t, error)}</span>
                {state && <button
                  type="button"
                  className="codex-api-service-message-dismiss"
                  onClick={() => setError("")}
                  aria-label={t("common.close", "关闭")}
                  title={t("common.close", "关闭")}
                >
                  <X size={14} />
                </button>}
              </div>
            )}
            {state?.lastError && (
              <div className={`codex-api-service-message ${keyRecoveryRequired ? "warning" : "error"}`}>
                <CircleAlert size={15} />
                <span>{keyRecoveryRequired
                  ? t(state.running ? "codex.apiService.recovery.partialUnavailable" : "codex.apiService.recovery.unavailable")
                  : formatCodexGatewayModeError(t, state.lastError)}</span>
                <button type="button" className="btn btn-secondary btn-sm"
                  onClick={() => void handleRestartSidecar()}
                  disabled={busy || sidecarRestarting || state.preparing}>
                  <RefreshCw size={13} />
                  {t("common.retry")}
                </button>
                {!keyRecoveryRequired && <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  onClick={openPortRecovery}
                  disabled={portKilling || busy || activating}
                >
                  <Wrench size={13} />
                  {t("codex.localAccess.portRecoveryTitle")}
                </button>}
              </div>
            )}
            {notice && (
              <div className="codex-api-service-message success">
                <Check size={15} />
                <span>{notice}</span>
                <button
                  type="button"
                  className="codex-api-service-message-dismiss"
                  onClick={() => setNotice("")}
                  aria-label={t("common.close", "关闭")}
                  title={t("common.close", "关闭")}
                >
                  <X size={14} />
                </button>
              </div>
            )}
            {pricingRepriceActive && (
              <div className="codex-api-service-message codex-api-service-reprice-message">
                <RefreshCw size={15} className={manualRepriceRunning ? "loading-spinner" : ""} />
                <div className="codex-api-service-reprice-status">
                  <span>{manualRepriceRunning ? t("codex.apiService.models.pricingReprice") : pricingRepriceStatusText}</span>
                  {!manualRepriceRunning && (
                    <div className="codex-api-service-reprice-track">
                      <div
                        className="codex-api-service-reprice-fill"
                        style={{ width: `${pricingRepricePercent}%` }}
                      />
                    </div>
                  )}
                </div>
              </div>
            )}
          </div>
        )}

        {activeTab === "logs" && (
          <>
            {statsLogTab === "logs" && !overloadAccount && props.displaying && <CodexLiveRequests initiallyExpanded={expandLive} />}
            <div className="dock-api-log-range">
              <section className="codex-api-service-usage-toolbar">
                <div className="codex-api-service-usage-context">
                  <Activity size={16} />
                  <div>
                    <strong>
                      {t("codex.apiService.usage.title", "Usage Stats")}
                    </strong>
                    <span>
                      {selectedStatsRangeTitle}
                      {stats?.updatedAt
                        ? ` · ${t("codex.apiService.usage.lastRecorded", "Last recorded")} ${formatDateTime(stats.updatedAt)}`
                        : ""}
                    </span>
                  </div>
                </div>
                <CodexStatsRangePicker
                  value={statsRange}
                  range={statsTimeRange}
                  onPresetChange={handleStatsPresetChange}
                  onCustomApply={handleCustomStatsRangeApply}
                  disabled={busy}
                  error={statsRangeError}
                  compact
                />
              </section>
              <details className="dock-api-fold codex-api-service-panel dock-api-analysis"
                open={showAnalysis} onToggle={event => setShowAnalysis(event.currentTarget.open)}>
                <summary><Activity size={15} />统计与分析<small>请求性能 · 慢请求分析 · 用量趋势</small><ChevronDown size={15} /></summary>
                {showAnalysis && <div className="dock-api-analysis-body">
                  {statsLogTab === "logs" && !overloadAccount && (
                    <>
                      <CodexRequestPerformance {...props} />
                      <CodexRequestInsights {...props} />
                    </>
                  )}
                  <section className="codex-api-service-summary-grid">
                    {summaryCards.map((item) => (
                      <div key={item.key} className="codex-api-service-summary-card">
                        <span>{item.label}</span>
                        <strong title={item.key === "inputText" ? item.value : undefined}>{item.value}</strong>
                        <small>{item.detail}</small>
                      </div>
                    ))}
                  </section>

                  <CodexUsageTrend statsWindow={selectedStatsWindow} />
                </div>}
              </details>
            </div>
          </>
        )}

        {activeTab === "overview" && (
          <div className="codex-api-service-grid dock-api-overview">
            <section className="codex-api-service-panel dock-api-health" aria-label={t("codex.apiService.healthTitle", "服务健康")}>
              <div className="dock-api-pool-heading">
                {capacity && state?.collection
                  ? <PoolCapacity capacity={capacity} running={state.running} />
                  : <h2>默认池</h2>}
                <button type="button" onClick={() => openServiceAccounts(memberIds.length ? "all" : null)}>
                  {memberIds.length ? "查看全部账号" : "前往账号管理"}<ChevronRight size={14} />
                </button>
              </div>
              <div className="codex-api-service-health-grid">
                <button type="button" className="codex-api-service-health-action" data-health="ready" title="查看默认池的可用账号" onClick={() => openServiceAccounts("ready")}>
                  <Users size={18} /><span>可用账号</span>
                  <strong>{capacity ? <>{capacity.ready}<small>/{capacity.total}</small></> : "—"}</strong>
                  <ChevronRight size={15} />
                </button>
                <button type="button" className="codex-api-service-health-action" data-health="cooling" title="查看默认池的满载账号" onClick={() => openServiceAccounts("cooling")}>
                  <Clock3 size={18} /><span>满载</span><strong>{capacity?.cooling ?? "—"}</strong><ChevronRight size={15} />
                </button>
                <button type="button" className="codex-api-service-health-action" data-health="pending" title="冷却已结束，真实请求验证成功后自动恢复。系统不会在后台探测。" onClick={() => openServiceAccounts("pending")}>
                  <ShieldCheck size={18} /><span>待验证</span><strong>{capacity?.pending ?? "—"}</strong><ChevronRight size={15} />
                </button>
                <button type="button" className="codex-api-service-health-action" data-health="attention" title="查看需要人工处理的授权、来源或额度查询异常" onClick={() => openServiceAccounts("attention")}
                  data-attention={Boolean(attention)}>
                  <CircleAlert size={18} /><span>需处理</span><strong>{defaultPool?.counts.attention ?? "—"}</strong><ChevronRight size={15} />
                </button>
              </div>
              {attention && <button type="button" className="dock-api-attention" onClick={() => openServiceAccounts("attention", attention.account.id)}>
                <span>{maskAccountText(props.accountDisplayNames.get(attention.account.id) ?? attention.account.email)}</span>
                <strong>{poolAttention(attention)}</strong><ChevronRight size={14} />
              </button>}
              {state?.overloadPool.persistenceError && <p role="alert">{state.overloadPool.persistenceError}</p>}
              {collection && memberIds.length === 0 && (
                <p className="codex-api-service-panel-desc">默认池为空。在账号管理中选择本机账号，点击「加入默认池」。</p>
              )}
              <details className="dock-api-fold dock-api-more-health">
                <summary>服务详情<small>额度合计 · 故障诊断 · 测试与重启</small><ChevronDown size={15} /></summary>
                <div className="codex-api-service-head-actions">
                  <button type="button" className="btn btn-secondary" onClick={() => setHealthModalOpen(true)}>
                    <Users size={14} />服务故障诊断
                  </button>
                  <button
                    type="button"
                    className="btn btn-secondary"
                    onClick={() => void handleRestartSidecar()}
                    disabled={!collection || busy || activating || sidecarRestarting}
                    title={t("codex.localAccess.restartAction")}
                  >
                    <RotateCw
                      size={14}
                      className={sidecarRestarting ? "loading-spinner" : ""}
                    />
                    {t("codex.localAccess.restartAction")}
                  </button>
                  <button
                    type="button"
                    className="btn btn-secondary"
                    onClick={handleOpenTestDialog}
                    disabled={
                      !collection ||
                      busy ||
                      activating ||
                      state?.preparing ||
                      testDialogRunning
                    }
                  >
                    <ShieldCheck
                      size={14}
                      className={testDialogRunning ? "loading-spinner" : ""}
                    />
                    {t("codex.localAccess.testAction", "测试")}
                  </button>
                </div>
                {state && <p className="codex-api-service-panel-desc">冷却项 {cooldownCount} · 图片不可用 {imageUnavailableCount}</p>}
              <div className="codex-api-service-quota-strip">
                {quotaPoolSummary.visiblePlans.length > 0 && <strong>剩余额度合计</strong>}
                {quotaPoolSummary.visiblePlans.map((item) => (
                    <span key={item.key}>
                      {formatCodexQuotaPoolPlanLabel(item, t('chatgptPlan.officialFlow.badge'), { pending: t('chatgptPlan.officialFlow.bindingChecking'), invalid: t('chatgptPlan.officialFlow.bindingInvalid') })} ({item.count})
                      {item.windows.length > 0
                        ? ` · ${item.windows
                            .map(
                              (window) =>
                                `${formatCodexQuotaPoolWindowLabel(
                                  window.label,
                                  t("codex.localAccess.quotaPool.weeklyShort", "周"),
                                )} ${formatCodexQuotaPoolPercent(window.percentage)}`,
                            )
                            .join(" · ")}`
                        : ""}
                    </span>
                  ))}
                {quotaPoolSummary.platforms.map(pool => (
                  <CodexAcpPoolQuota key={pool.platform} pool={pool} compact="service" />
                ))}
                <CodexServiceProviderQuotaRows accounts={quotaPoolSummary.codexMembers} t={t} maskAccountText={maskAccountText} />
              </div>
              </details>
            </section>
            <div className="dock-api-access">
              {isMacOS && props.active && (
                <CodexOfficialAccess key={props.launchRevision}
                  running={state ? localAccessStatus === "running" : undefined}
                  port={collection?.port}
                  websocketEnabled={collection?.responsesWebsocketsEnabled ?? false}
                  selectedKeyId={selectedClientKey?.id}
                  keyUpdatedAt={selectedClientKey?.updatedAt}
                  connectDisabled={activationDisabled}
                  switching={activating}
                  saving={savingOfficialAccess}
                  setSaving={setSavingOfficialAccess}
                  onRestored={props.handleOfficialAccessRestored}
                />
              )}
              <details className="codex-api-service-hero codex-api-service-panel dock-api-fold">
                <summary><CodexIcon size={16} />切换并启动 Codex
                  {apiServiceIsCurrent && (
                    <span className="codex-api-service-current-tag">
                      {t("codex.apiService.defaultBound")}
                    </span>
                  )}
                  <small>默认实例或指定多开</small><ChevronDown size={15} />
                </summary>
                <p className="codex-api-service-panel-desc">{t("codex.apiService.defaultSwitchHint")}</p>
                <div className="codex-api-service-hero-actions">
                  <button
                    type="button"
                    className="btn btn-secondary"
                    onClick={() => void handleActivateService(false)}
                    disabled={activationDisabled}
                    title={t("codex.apiService.switchOnlyHint")}
                  >
                    {t("codex.launchPreview.switchOnly")}
                  </button>
                  <button
                    type="button"
                    className="btn btn-primary"
                    onClick={() => void handleActivateService(true)}
                    disabled={activationDisabled}
                    title={t("codex.apiService.useInCodexHint")}
                  >
                    {activating ? (
                      <RefreshCw size={14} className="loading-spinner" />
                    ) : (
                      <Play size={14} />
                    )}
                    {t("codex.apiService.useInCodex")}
                  </button>
                  <button type="button" className="btn btn-secondary" disabled={!state || activationDisabled}
                    onClick={() => { if (state) requestApiLaunchPreview(state); }}>
                    <Route size={14} />{t("codex.localAccess.selectInstanceLaunch", "选择实例启动")}
                  </button>
                </div>
              </details>
            </div>
            {collection && state && accountsLoaded && <CodexServiceOverview
              collection={collection} rows={pool.rows} modelIds={state.modelIds} running={state.running && collection.gatewayMode === "native"}
              busy={busy} displaying={props.displaying} openOverviewLogs={props.openOverviewLogs}
              apiKeyInheritsAccountPool={apiKeyInheritsAccountPool} accountDisplayNames={props.accountDisplayNames}
              maskAccountText={maskAccountText} formatLatencyMs={formatLatencyMs} />}
          </div>
        )}

        {activeTab === "gateway" && (
          <div className="codex-api-service-grid dock-api-gateway">
            <section className="codex-api-service-panel dock-api-config">
              <div className="codex-api-service-panel-head">
                <h2><Server size={16} />{t("codex.localAccess.configTitle", "服务配置")}</h2>
              </div>
              <div className="codex-api-service-config-list">
                <label>
                  <span>Base URL</span>
                  <div className="codex-api-service-copy-row">
                    <code>{baseUrl}</code>
                    <button
                      type="button"
                      className="folder-icon-btn"
                      aria-label={t("common.copy") + " Base URL"}
                      onClick={() => void handleCopy("baseUrl", baseUrl)}
                      disabled={!baseUrl}
                    >
                      {copiedField === "baseUrl" ? (
                        <Check size={14} />
                      ) : (
                        <Copy size={14} />
                      )}
                    </button>
                  </div>
                </label>
                <div className="codex-api-service-secret-row" role="group" aria-labelledby="codex-api-service-secret-label">
                  <span id="codex-api-service-secret-label">{t("codex.localAccess.apiKey", "密钥")}</span>
                  <div className="codex-api-service-copy-row">
                    <CodexApiServiceKey value={collection?.apiKey} active={props.active} />
                    <button
                      type="button"
                      className="folder-icon-btn"
                      title={t("common.copy")}
                      aria-label={t("common.copy")}
                      onClick={() =>
                        void handleCopy("apiKey", collection?.apiKey || "")
                      }
                      disabled={!collection}
                    >
                      {copiedField === "apiKey" ? (
                        <Check size={14} />
                      ) : (
                        <Copy size={14} />
                      )}
                    </button>
                  </div>
                </div>
                <label>
                  <span>{t("codex.localAccess.accessScopeLabel", "访问范围")}</span>
                  <SingleSelectDropdown
                    value={accessScope}
                    options={accessScopeOptions}
                    onChange={(value) => void handleUpdateAccessScope(value)}
                    disabled={busy || !collection}
                    ariaLabel={t("codex.localAccess.accessScopeLabel", "访问范围")}
                  />
                </label>
                {lanBaseUrl && (
                  <label>
                    <span>{t("codex.localAccess.addressLan", "局域网")} Base URL</span>
                    <div className="codex-api-service-copy-row">
                      <code>{lanBaseUrl}</code>
                      <button
                        type="button"
                        className="folder-icon-btn"
                        aria-label={`${t("common.copy", "复制")} ${t("codex.localAccess.addressLan", "局域网")} Base URL`}
                        onClick={() => void handleCopy("lanBaseUrl", lanBaseUrl)}
                      >
                        {copiedField === "lanBaseUrl" ? (
                          <Check size={14} />
                        ) : (
                          <Copy size={14} />
                        )}
                      </button>
                    </div>
                  </label>
                )}
                <label>
                  <span>
                    {t(
                      "codex.localAccess.clientBaseUrlHostLabel",
                      "客户端地址",
                    )}
                  </span>
                  <div className="codex-api-service-input-row codex-api-service-stacked-control">
                    <SingleSelectDropdown
                      value={clientBaseUrlHost}
                      options={clientBaseUrlHostOptions}
                      onChange={(value) =>
                        void handleUpdateClientBaseUrlHost(value)
                      }
                      className="codex-api-service-client-host-select"
                      menuClassName="codex-api-service-client-host-menu"
                      disabled={busy || !collection}
                      ariaLabel={t(
                        "codex.localAccess.clientBaseUrlHostLabel",
                        "客户端地址",
                      )}
                    />
                    <small className="codex-api-service-field-hint">
                      {t(
                        "codex.localAccess.clientBaseUrlHostDesc",
                        "仅影响写入 Codex Provider 和复制给客户端的 Base URL，不改变服务监听地址。",
                      )}
                    </small>
                  </div>
                </label>
              </div>
              <details className="dock-api-fold dock-api-network">
                <summary><SlidersHorizontal size={15} />端口、代理与重试<ChevronDown size={15} /></summary>
                <div className="codex-api-service-config-list">
                  <label>
                    <span>{t("codex.localAccess.portLabel", "服务端口")}</span>
                    <div className="codex-api-service-input-row">
                      <input
                        type="number"
                        min={1}
                        max={65535}
                        value={portInput}
                        onChange={(event) => setPortInput(event.target.value)}
                        disabled={busy}
                      />
                      <button
                        type="button"
                        className="btn btn-secondary btn-sm"
                        onClick={() => void handleSavePort()}
                        disabled={busy}
                      >
                        {t("codex.localAccess.portSave", "保存端口")}
                      </button>
                    </div>
                  </label>
                  <label>
                    <span id="codex-api-service-proxy-label">
                      {t("codex.localAccess.upstreamProxyLabel", "API 代理地址")}
                    </span>
                    <div className="codex-api-service-input-row codex-api-service-stacked-control">
                      <div className="codex-api-service-input-row codex-api-service-proxy-input-row">
                        <input
                          type="text"
                          value={proxyInput}
                          onChange={(event) => setProxyInput(event.target.value)}
                          placeholder={t(
                            "codex.localAccess.upstreamProxyUrlPlaceholderSidecar",
                            "留空用全局代理",
                          )}
                          aria-labelledby="codex-api-service-proxy-label"
                          aria-describedby="codex-api-service-proxy-hint"
                          disabled={busy}
                        />
                        <button
                          type="button"
                          className="btn btn-secondary btn-sm"
                          onClick={() => void handleSaveProxy()}
                          disabled={busy}
                        >
                          {t("codex.localAccess.upstreamProxySaveAction", "保存代理")}
                        </button>
                      </div>
                      <small id="codex-api-service-proxy-hint" className="codex-api-service-field-hint">
                        {t("settings.network.proxyUrlDesc")}
                      </small>
                    </div>
                  </label>
                  <label>
                    <span>
                      {t("codex.apiService.timeouts.entryLabel", "高级参数")}
                    </span>
                    <div className="codex-api-service-input-row">
                      <button
                        type="button"
                        className="btn btn-secondary btn-sm"
                        onClick={() => openTimeoutSettings()}
                        disabled={!collection}
                      >
                        <SlidersHorizontal size={14} />
                        {t("codex.apiService.timeouts.openAction", "超时与重试")}
                      </button>
                    </div>
                  </label>
                </div>
              </details>
            </section>
            <details className="codex-api-service-panel codex-api-service-compat-panel dock-api-fold">
              <summary>
                <Code2 size={16} />{t("codex.apiService.compat.title", "协议兼容")}与调用示例
                <small>Chat · Responses · Anthropic · Gemini · Ollama</small>
                <ChevronDown size={16} />
              </summary>
              <p className="codex-api-service-panel-desc">
                {t("codex.apiService.compat.desc")}
                {collection?.apiKey && <strong> 预览已隐藏密钥，复制示例会包含完整密钥。</strong>}
              </p>
              <div className="codex-api-service-compat-grid">
                {compatibilityExamples.map((item) => {
                  const copyField: CopyField = `compat:${item.id}`;
                  return (
                    <div key={item.id} className="codex-api-service-compat-item">
                      <div className="codex-api-service-compat-item-head">
                        <div>
                          <strong>{item.title}</strong>
                          <span>{item.endpoint}</span>
                        </div>
                        <button
                          type="button"
                          className="folder-icon-btn"
                          aria-label={`复制 ${item.title} 示例${collection?.apiKey ? "（含密钥）" : ""}`}
                          onClick={() => void handleCopy(copyField, item.value)}
                          disabled={!displayBaseUrl}
                          title={t("common.copy", "复制")}
                        >
                          {copiedField === copyField ? (
                            <Check size={14} />
                          ) : (
                            <Copy size={14} />
                          )}
                        </button>
                      </div>
                      <code>{item.preview}</code>
                      <small>{item.note}</small>
                      {item.id === "anthropic" && <CodexClaudeCodeSettings collection={collection} />}
                    </div>
                  );
                })}
              </div>
              <div className="codex-api-service-compat-models">
                <span>
                  {t(
                    "codex.apiService.compat.modelCatalogLabel",
                    "模型目录",
                  )}
                </span>
                <code>/v1/models · /v1beta/models · /api/tags</code>
              </div>
            </details>
          </div>
        )}

        {activeTab === "keys" && (
          <section className="codex-api-service-panel">
            <div className="codex-api-service-panel-head">
              <h2><KeyRound size={16} />{t("codex.localAccess.apiKeysTitle", "客户端 Key")}
                {collection && <small>{collection.apiKeys.filter(key => key.enabled).length} / {collection.apiKeys.length} 已启用</small>}
              </h2>
            </div>
            <CodexNamedAccountPools
              collection={collection} modelIds={modelIds}
              pools={collection?.accountPools ?? []}
              accounts={localAccessAccounts}
              busy={busy || !collection}
              maskAccountText={maskAccountText}
              onCreateKey={handleCreateApiKey}
              onSave={handleSaveAccountPool}
              onRemove={handleDeleteAccountPool}
            />
            <div className="codex-api-service-table">
              {(collection?.apiKeys ?? []).map((apiKey) => {
                const managedRotationNotice = apiKey.workbuddyDelegate ? t(
                  "codex.acpLaunch.managedKeyRotation",
                  "Codex manages this connection key. It cannot be rotated separately.",
                ) : undefined;
                const rotationNoticeId = `${codexApiKeyInspectionCardId(apiKey.id)}-rotation-policy`;
                const labelDraft = apiKeyDrafts[apiKey.id] ?? apiKey.label;
                const unsavedPolicy =
                  apiKeyPolicyDrafts[apiKey.id] ??
                  apiKeyPolicyDraftFromValue(apiKey);
                const namedPoolLinked = Boolean(apiKey.accountPoolId);
                const namedPool = collection?.accountPools?.find((pool) => pool.id === apiKey.accountPoolId);
                const persistedInheritAccountPool =
                  apiKeyInheritsAccountPool(apiKey);
                const persistedAccountIds = apiKey.accountIds ?? [];
                const policyDraft = namedPoolLinked ? {
                  ...unsavedPolicy, inheritAccountPool: false, accountIds: persistedAccountIds,
                } : unsavedPolicy;
                const accountScopeLocked = apiKeyHasFixedAccountScope(
                  apiKey,
                  collection,
                );
                const keySelectableAccounts = selectCodexApiKeyScopeAccounts({
                  accounts: localAccessAccounts,
                  scopedAccountIds: apiKey.accountIds ?? [],
                }).filter((account) => !namedPoolLinked || persistedAccountIds.includes(account.id));
                const keySelectableAccountIds = keySelectableAccounts.map(
                  (account) => account.id,
                );
                const keySelectableAccountIdSet = new Set(
                  keySelectableAccounts.map((account) => account.id),
                );
                const policyDirty = apiKeyPolicyDraftIsDirty(
                  apiKey,
                  policyDraft,
                );
                const customScopeInvalid =
                  !namedPoolLinked && !policyDraft.inheritAccountPool &&
                  policyDraft.accountIds.length === 0;
                const keyStats = apiKeyStatsById.get(apiKey.id);
                const keyUsage = keyStats?.usage;
                const tokenLimit = apiKey.tokenLimit ?? 0;
                const tokenUsed = apiKey.tokenUsed ?? 0;
                const tokenLimitReached =
                  tokenLimit > 0 && tokenUsed >= tokenLimit;
                const tokenLimitProgress =
                  tokenLimit > 0
                    ? Math.min(100, Math.max(0, (tokenUsed / tokenLimit) * 100))
                    : 0;
                const keySuccessRate = serviceSuccessRate(keyUsage);
                const policyExpanded = expandedApiKeyPolicyIds.has(apiKey.id);
                return (
                  <div key={apiKey.id} className="codex-api-service-key-card"
                    id={codexApiKeyInspectionCardId(apiKey.id)} tabIndex={-1}>
                    <div className="codex-api-service-key-main">
                      <input
                        value={labelDraft}
                        onChange={(event) =>
                          setApiKeyDrafts((drafts) => ({
                            ...drafts,
                            [apiKey.id]: event.target.value,
                          }))
                        }
                        onBlur={() =>
                          void handleSaveApiKeyLabel(apiKey.id, apiKey.label)
                        }
                        disabled={busy}
                        aria-label={t(
                          "codex.localAccess.apiKeyLabel",
                          "Key 名称",
                        )}
                      />
                      <div className="codex-api-service-copy-row">
                        <CodexApiServiceKey value={apiKey.key} active={props.active} />
                      </div>
                      <span
                        className={`codex-api-service-pill ${apiKey.enabled ? "success" : "muted"}`}
                      >
                        {apiKey.enabled
                          ? t("common.enabled", "Enabled")
                          : t("common.disabled", "Disabled")}
                      </span>
                      <span className="codex-api-service-key-last-used">
                        <small>
                          {t("codex.apiService.keys.lastUsed", "Last used")}
                        </small>
                        <strong>{formatDateTime(apiKey.lastUsedAt)}</strong>
                      </span>
                      <div className="codex-api-service-row-actions">
                        <button
                          type="button"
                          className="folder-icon-btn"
                          onClick={() =>
                            void handleCopy(`apiKey:${apiKey.id}`, apiKey.key)
                          }
                          title={t("common.copy", "Copy")}
                        >
                          {copiedField === `apiKey:${apiKey.id}` ? (
                            <Check size={14} />
                          ) : (
                            <Copy size={14} />
                          )}
                        </button>
                        <button
                          type="button"
                          className="folder-icon-btn"
                          onClick={() =>
                            void handleToggleApiKey(apiKey.id, !apiKey.enabled)
                          }
                          disabled={busy}
                          title={
                            apiKey.enabled
                              ? t("common.disable", "Disable")
                              : t("common.enable", "Enable")
                          }
                        >
                          <Power size={14} />
                        </button>
                        <button
                          type="button"
                          className="folder-icon-btn"
                          onClick={() => void handleRotateApiKey(apiKey.id)}
                          disabled={busy || Boolean(apiKey.workbuddyDelegate)}
                          title={managedRotationNotice ?? t("codex.localAccess.rotateKey")}
                          aria-label={managedRotationNotice ?? t("codex.localAccess.rotateKey")}
                          aria-describedby={managedRotationNotice ? rotationNoticeId : undefined}
                        >
                          <RefreshCw size={14} />
                        </button>
                        <button
                          type="button"
                          className="folder-icon-btn"
                          onClick={() => void handleDeleteApiKey(apiKey.id)}
                          disabled={
                            busy || (collection?.apiKeys.length ?? 0) <= 1
                          }
                          title={t("common.delete", "Delete")}
                        >
                          <Trash2 size={14} />
                        </button>
                      </div>
                    </div>
                    {managedRotationNotice && (
                      <p id={rotationNoticeId} className="codex-api-service-field-hint">
                        {managedRotationNotice}
                      </p>
                    )}
                    <div className="api-key-details-row">
                      <div
                        className={`api-key-routing-summary ${
                          !persistedInheritAccountPool &&
                          persistedAccountIds.length === 0
                            ? "warning"
                            : ""
                        }`}
                      >
                        <Route size={16} />
                        <div>
                          <span>
                            {t("codex.apiService.keys.routingAccounts", "Routing Accounts")}
                          </span>
                          <strong>
                            {persistedInheritAccountPool
                              ? t(
                                  "codex.apiService.keys.accountScopeInheritedCount",
                                  "Account pool: inheriting {{count}}",
                                  { count: countCodexServiceSourceAccounts(memberIds, localAccessAccounts) },
                                )
                              : persistedAccountIds.length === 0
                                ? t(
                                    "codex.apiService.keys.accountScopeUnavailable",
                                    "Account pool: no available accounts",
                                  )
                                : t(
                                    "codex.apiService.keys.accountScopeCount",
                                    "Account pool: {{selected}}/{{total}}",
                                    {
                                      selected: countCodexServiceSourceAccounts(persistedAccountIds, localAccessAccounts),
                                      total: countCodexServiceSourceAccounts(keySelectableAccountIds, localAccessAccounts),
                                    },
                                  )}
                          </strong>
                        </div>
                      </div>
                      <div
                        className={`api-key-token-limit-summary${
                          tokenLimitReached ? " limit-reached" : ""
                        }`}
                      >
                        <Gauge size={16} />
                        <div>
                          <span>
                            {t(
                              "codex.apiService.keys.tokenLimitUsage",
                              "Token limit",
                            )}
                          </span>
                          <strong>
                            {tokenLimit > 0
                              ? `${formatCompactNumber(tokenUsed)} / ${formatCompactNumber(tokenLimit)}`
                              : t(
                                  "codex.apiService.keys.tokenLimitUnlimited",
                                  "Unlimited",
                                )}
                          </strong>
                          {tokenLimit > 0 && (
                            <span
                              className="api-key-token-limit-progress"
                              aria-label={`${Math.round(tokenLimitProgress)}%`}
                            >
                              <span
                                style={{ width: `${tokenLimitProgress}%` }}
                              />
                            </span>
                          )}
                        </div>
                      </div>
                      <div
                        key={`${statsRange}:${statsTimeRange.startAt}:${statsTimeRange.endAt}`}
                        className="api-key-usage-grid"
                        aria-live="polite"
                        aria-label={`${selectedStatsRangeTitle} Key Usage`}
                      >
                        <div className="api-key-usage-grid-head">
                          <Activity size={14} />
                          <span>{selectedStatsRangeTitle}</span>
                        </div>
                        <div>
                          <span>
                            {t("codex.localAccess.stats.requests", "Requests")}
                          </span>
                          <strong>
                            {selectedStatsWindow ? formatCompactNumber(keyUsage?.requestCount ?? 0) : "—"}
                          </strong>
                        </div>
                        <div>
                          <span>Token</span>
                          <strong>{selectedStatsWindow ? formatAccountTokenUsage(keyUsage) : "—"}</strong>
                        </div>
                        <div>
                          <span>
                            {t("codex.localAccess.stats.successRateLabel", "Success Rate")}
                          </span>
                          <strong>{keySuccessRate != null ? `${keySuccessRate}%` : "—"}</strong>
                        </div>
                        <div>
                          <span>
                            {t("codex.localAccess.stats.estimatedCost", "Estimated Cost")}
                          </span>
                          <strong>
                            {selectedStatsWindow ? formatUsdCost(keyUsage?.estimatedCostUsd ?? 0) : "—"}
                          </strong>
                        </div>
                      </div>
                    </div>
                    <CodexKeyBudgetSummary apiKey={apiKey} />
                    <button
                      type="button"
                      className="codex-api-service-key-advanced-toggle"
                      aria-expanded={policyExpanded}
                      onClick={() => toggleApiKeyPolicyExpanded(apiKey.id)}
                    >
                      <span className="codex-api-service-section-title">
                        <SlidersHorizontal size={14} />
                        <span>
                          {t(
                            "codex.apiService.keys.advancedPolicyTitle",
                            "账号池与模型策略",
                          )}
                        </span>
                      </span>
                      <span className="codex-api-service-key-advanced-state">
                        {policyDirty && (
                          <span className="api-key-policy-dirty">
                            {t(
                              "codex.apiService.keys.unsaved",
                              "未保存",
                            )}
                          </span>
                        )}
                        {policyExpanded
                          ? t("common.collapse", "收起")
                          : t("common.expand", "展开")}
                        <ChevronDown size={14} />
                      </span>
                    </button>
                    {policyExpanded && (
                      <div className="codex-api-service-key-policy">
                        <CodexKeyBudgetEditor value={policyDraft.budget} disabled={busy}
                          onChange={budget => setApiKeyPolicyDrafts(drafts => ({ ...drafts, [apiKey.id]: { ...(drafts[apiKey.id] ?? policyDraft), budget } }))} />
                        <div className="api-key-token-limit-editor">
                          <label>
                            <span>
                              {t(
                                "codex.apiService.keys.tokenLimit",
                                "Total token limit",
                              )}
                            </span>
                            <input
                              type="text"
                              inputMode="decimal"
                              value={policyDraft.tokenLimit}
                              onChange={(event) =>
                                setApiKeyPolicyDrafts((drafts) => ({
                                  ...drafts,
                                  [apiKey.id]: {
                                    ...(drafts[apiKey.id] ?? policyDraft),
                                    tokenLimit: event.target.value,
                                  },
                                }))
                              }
                              placeholder={t(
                                "codex.apiService.keys.tokenLimitPlaceholder",
                                "Example: 10m",
                              )}
                              disabled={busy}
                            />
                          </label>
                          <div>
                            <strong>
                              {t(
                                "codex.apiService.keys.tokenLimitCurrentUsage",
                                "Used: {{used}} tokens",
                                { used: formatCompactNumber(tokenUsed) },
                              )}
                            </strong>
                            <small>
                              {t(
                                "codex.apiService.keys.tokenLimitHint",
                                "Leave blank for unlimited. Input and output tokens are combined across all models.",
                              )}
                            </small>
                          </div>
                        </div>
                        <CodexKeyMonthlyTokenAlert keyId={apiKey.id} disabled={busy} />
                        <div className="api-key-account-scope">
                          <div className="api-key-account-scope-header">
                            <span>
                              {t(
                                "codex.apiService.keys.accountScope",
                                "账号轮转范围",
                              )}
                            </span>
                            <span className="api-key-account-scope-hint">
                              {accountScopeLocked
                                ? t(
                                    "codex.apiService.keys.accountScopeFixed",
                                    "此 Key 已固定绑定账号，不能继承服务池或清空账号范围",
                                  )
                                : policyDraft.inheritAccountPool
                                  ? t(
                                      "codex.apiService.keys.accountScopeInherit",
                                      "随服务账号池自动更新",
                                    )
                                  : customScopeInvalid
                                    ? t(
                                        "codex.apiService.keys.accountScopeRequired",
                                        "自定义账号池至少需要选择 1 个账号",
                                      )
                                    : t(
                                        "codex.apiService.keys.accountScopeSelected",
                                        "已选择 {{count}} 个账号",
                                        { count: policyDraft.accountIds.length },
                                      )}
                            </span>
                          </div>
                          {namedPoolLinked ? (
                            <div className="codex-named-pools-actions">
                              <strong>{namedPool?.label ?? t("common.none")}</strong>
                              <button type="button" className="btn btn-secondary btn-sm" disabled={busy}
                                onClick={() => void handleDetachApiKeyAccountPool(apiKey.id)}>
                                {t("codex.apiService.accountPools.detach")}
                              </button>
                            </div>
                          ) : <div
                            className="api-key-account-scope-mode"
                            role="group"
                            aria-label={t(
                              "codex.apiService.keys.accountScope",
                              "账号轮转范围",
                            )}
                          >
                            <button
                              type="button"
                              className={
                                policyDraft.inheritAccountPool ? "active" : ""
                              }
                              aria-pressed={policyDraft.inheritAccountPool}
                              onClick={() =>
                                setApiKeyPolicyDrafts((drafts) => ({
                                  ...drafts,
                                  [apiKey.id]: {
                                    ...(drafts[apiKey.id] ?? policyDraft),
                                    inheritAccountPool: true,
                                  },
                                }))
                              }
                              disabled={busy || accountScopeLocked}
                              title={
                                accountScopeLocked
                                  ? t(
                                      "codex.apiService.keys.accountScopeFixed",
                                      "此 Key 已固定绑定账号，不能继承服务池或清空账号范围",
                                    )
                                  : undefined
                              }
                            >
                              {t(
                                "codex.apiService.keys.accountScopeModeInherit",
                                "继承服务池",
                              )}
                            </button>
                            <button
                              type="button"
                              className={
                                policyDraft.inheritAccountPool ? "" : "active"
                              }
                              aria-pressed={!policyDraft.inheritAccountPool}
                              onClick={() =>
                                setApiKeyPolicyDrafts((drafts) => {
                                  const currentDraft =
                                    drafts[apiKey.id] ?? policyDraft;
                                  const reusableAccountIds =
                                    currentDraft.accountIds.filter((accountId) =>
                                      keySelectableAccountIdSet.has(accountId),
                                    );
                                  return {
                                    ...drafts,
                                    [apiKey.id]: {
                                      ...currentDraft,
                                      inheritAccountPool: false,
                                      accountIds:
                                        reusableAccountIds.length > 0
                                          ? reusableAccountIds
                                          : memberAccountIds,
                                    },
                                  };
                                })
                              }
                              disabled={
                                busy ||
                                accountScopeLocked ||
                                keySelectableAccounts.length === 0
                              }
                            >
                              {t(
                                "codex.apiService.keys.accountScopeModeCustom",
                                "自定义账号池",
                              )}
                            </button>
                          </div>}
                          {keySelectableAccounts.length === 0 ? (
                            <div className="codex-api-service-empty">
                              {t(
                                "codex.localAccess.emptyMembers",
                                "当前集合暂无账号",
                              )}
                            </div>
                          ) : (
                            <div className="api-key-account-scope-grid">
                              {keySelectableAccounts.map((account) => {
                                const presentation =
                                  buildCodexAccountPresentation(account, t);
                                const accountSelected =
                                  isCodexApiKeyScopeAccountActive({
                                    accountId: account.id,
                                    inheritAccountPool:
                                      policyDraft.inheritAccountPool,
                                    accountIds: policyDraft.accountIds,
                                    inheritedAccountIds: memberAccountIds,
                                  });
                                const canPinAccount =
                                  !policyDraft.inheritAccountPool &&
                                  !accountScopeLocked &&
                                  !policyDirty &&
                                  apiKey.accountIds?.includes(account.id);
                                const priorityRank = (
                                  apiKey.priorityAccountIds ?? []
                                ).indexOf(account.id);
                                const isPrioritizedAccount = priorityRank >= 0;
                                const isTopPriorityAccount = priorityRank === 0;
                                return (
                                  <div
                                    key={account.id}
                                    className={`api-key-account-scope-item${
                                      isPrioritizedAccount ? " is-preferred" : ""
                                    }`}
                                  >
                                    <label className="api-key-account-scope-selection">
                                      <input
                                        type="checkbox"
                                        checked={accountSelected}
                                        onChange={() =>
                                          setApiKeyPolicyDrafts((drafts) => {
                                            const currentDraft =
                                              drafts[apiKey.id] ?? policyDraft;
                                            const accountIds = toggleStringSelection(
                                              currentDraft.accountIds,
                                              account.id,
                                            );
                                            return {
                                              ...drafts,
                                              [apiKey.id]: {
                                                ...currentDraft,
                                                accountIds,
                                              },
                                            };
                                          })
                                        }
                                        disabled={
                                          busy ||
                                          policyDraft.inheritAccountPool ||
                                          accountScopeLocked || namedPoolLinked
                                        }
                                      />
                                      <CodexApiServiceAccountLabel presentation={presentation} mask={maskAccountText} />
                                    </label>
                                    <button
                                      type="button"
                                      className="api-key-account-priority-btn"
                                      data-priority-rank={
                                        isPrioritizedAccount
                                          ? priorityRank + 1
                                          : undefined
                                      }
                                      aria-label={
                                        isTopPriorityAccount
                                          ? t(
                                              "codex.apiService.keys.accountPriorityClear",
                                              "取消置顶账号",
                                            )
                                          : isPrioritizedAccount
                                            ? t(
                                                "codex.apiService.keys.accountPriorityPromote",
                                                "提升为最高优先级",
                                              )
                                          : t(
                                              "codex.apiService.keys.accountPrioritySet",
                                              "置顶账号优先调用",
                                            )
                                      }
                                      aria-pressed={isPrioritizedAccount}
                                      title={
                                        isTopPriorityAccount
                                          ? t(
                                              "codex.apiService.keys.accountPriorityClear",
                                              "取消置顶账号",
                                            )
                                          : isPrioritizedAccount
                                            ? t(
                                                "codex.apiService.keys.accountPriorityPromote",
                                                "提升为最高优先级",
                                              )
                                          : t(
                                              "codex.apiService.keys.accountPrioritySet",
                                              "置顶账号优先调用",
                                            )
                                      }
                                      onClick={() =>
                                        void handleSetApiKeyAccountPriority(
                                          apiKey,
                                          policyDraft,
                                          account.id,
                                        )
                                      }
                                      disabled={busy || !canPinAccount}
                                    >
                                      {isTopPriorityAccount ? (
                                        <PinOff size={14} />
                                      ) : (
                                        <Pin size={14} />
                                      )}
                                    </button>
                                  </div>
                                );
                              })}
                            </div>
                          )}
                        </div>
                        <div className="codex-api-service-policy-grid">
                          <label>
                            <span>
                              {t(
                                "codex.apiService.keys.modelPrefix",
                                "模型前缀",
                              )}
                            </span>
                            <input
                              value={policyDraft.modelPrefix}
                              onChange={(event) =>
                                setApiKeyPolicyDrafts((drafts) => ({
                                  ...drafts,
                                  [apiKey.id]: {
                                    ...(drafts[apiKey.id] ?? policyDraft),
                                    modelPrefix: event.target.value,
                                  },
                                }))
                              }
                              placeholder={t(
                                "codex.apiService.keys.modelPrefixPlaceholder",
                                "例如 codex",
                              )}
                              disabled={busy}
                            />
                          </label>
                          <SwitchNoticeSelect
                            value={policyDraft.switchNoticeMode}
                            defaultMode={collection?.switchNoticeMode ?? "simple"}
                            disabled={busy}
                            onChange={(switchNoticeMode: typeof policyDraft.switchNoticeMode) => setApiKeyPolicyDrafts(drafts => ({
                              ...drafts, [apiKey.id]: { ...(drafts[apiKey.id] ?? policyDraft), switchNoticeMode },
                            }))}
                          />
                          <CodexKeyReasoningLimitEditor
                            value={policyDraft.maxReasoningEffort}
                            disabled={busy}
                            onChange={(maxReasoningEffort) => setApiKeyPolicyDrafts((drafts) => ({
                              ...drafts,
                              [apiKey.id]: { ...(drafts[apiKey.id] ?? policyDraft), maxReasoningEffort },
                            }))}
                            t={t}
                          />
                          <CodexKeyModelAllowlistEditor
                            value={policyDraft.allowedModels}
                            modelIds={modelIds}
                            onChange={(allowedModels) => setApiKeyPolicyDrafts((drafts) => ({
                              ...drafts,
                              [apiKey.id]: { ...(drafts[apiKey.id] ?? policyDraft), allowedModels },
                            }))}
                            disabled={busy}
                            t={t}
                          />
                          <label>
                            <span>
                              {t(
                                "codex.apiService.keys.excludedModels",
                                "排除模型",
                              )}
                            </span>
                            <textarea
                              value={policyDraft.excludedModels}
                              onChange={(event) =>
                                setApiKeyPolicyDrafts((drafts) => ({
                                  ...drafts,
                                  [apiKey.id]: {
                                    ...(drafts[apiKey.id] ?? policyDraft),
                                    excludedModels: event.target.value,
                                  },
                                }))
                              }
                              placeholder={t(
                                "codex.apiService.keys.excludedModelsPlaceholder",
                                "每行一个模型或通配符",
                              )}
                              disabled={busy}
                            />
                          </label>
                          <div className="codex-api-service-policy-actions">
                            <button
                              type="button"
                              className="btn btn-ghost btn-sm"
                              onClick={() => handleResetApiKeyPolicy(apiKey)}
                              disabled={busy || !policyDirty}
                            >
                              <Undo2 size={14} />
                              {t(
                                "codex.apiService.keys.resetPolicy",
                                "撤销修改",
                              )}
                            </button>
                            <button
                              type="button"
                              className="btn btn-secondary btn-sm"
                              onClick={() =>
                                void handleSaveApiKeyPolicy(apiKey.id)
                              }
                              disabled={
                                busy || !policyDirty || customScopeInvalid
                              }
                            >
                              <Check size={14} />
                              {t(
                                "codex.apiService.keys.savePolicy",
                                "保存策略",
                              )}
                            </button>
                          </div>
                        </div>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          </section>
        )}

        {activeTab === "routing" && (
          <div className="codex-api-service-grid dock-api-routing">
            <section className="codex-api-service-panel">
              <h2><Route size={15} />调度与满载</h2>
              {state?.overloadPool && <OverloadSettings key={String(state.overloadPool.autoEnabled) + "/" + state.overloadPool.cooldownMinutes}
                pool={state.overloadPool} busy={busy || !collection} onSave={props.handleOverloadSettings} />}
              <div className="dock-api-speed">
                <Gauge size={15} aria-hidden="true" />请求速度
                <CodexSpeedControl scope="api" disabled={busy || activating || sidecarRestarting}
                  onError={(message) => props.setError(message ?? "")} />
                <span className="dock-api-hint" tabIndex={0} aria-label={t("codex.speed.apiHint")}>
                  <CircleHelp size={14} aria-hidden="true" />
                  <span role="tooltip">{t("codex.speed.apiHint")}</span>
                </span>
              </div>
              {state?.overloadPool && collection && <CodexRoutePreviewPanel
                collection={collection} modelIds={state.modelIds} running={state.running}
                speedDispatch={state.overloadPool.speedDispatch} busy={busy || routingSaving}
                onSpeedChange={props.handleSpeedDispatch} accountDisplayNames={props.accountDisplayNames}
                maskAccountText={maskAccountText} formatLatencyMs={formatLatencyMs}
              />}
              <div className="codex-api-service-config-list codex-api-service-routing-form">
                <label>
                  <span>{t("codex.localAccess.routingLabel", "调度策略")}</span>
                  <SingleSelectDropdown
                    value={routingStrategy}
                    options={routingOptions}
                    onChange={value => value === "custom" ? setEditingWeights(true) : void handleUpdateRouting(value)}
                    disabled={busy || !collection || !accountsLoaded}
                    ariaLabel={t("codex.localAccess.routingLabel", "调度策略")}
                  />
                </label>
                {routingStrategy === "custom" && <button type="button" className="btn btn-secondary btn-sm"
                  disabled={busy || !collection || !accountsLoaded} onClick={() => setEditingWeights(true)}>
                  编辑优先级与权重
                </button>}
                <label>
                  <span>
                    {t(
                      "codex.apiService.routing.sessionAffinity",
                      "会话亲和",
                    )}
                  </span>
                  <input
                    type="checkbox"
                    checked={sessionAffinityDraft}
                    onChange={(event) =>
                      setSessionAffinityDraft(event.target.checked)
                    }
                    disabled={routingSaving || !collection}
                  />
                </label>
                <label>
                  <span>
                    {t(
                      "codex.apiService.routing.sessionAffinityTtl",
                      "过期时间（秒）",
                    )}
                  </span>
                  <input
                    type="number"
                    min={60}
                    max={86400}
                    value={sessionAffinityTtlDraft}
                    onChange={(event) =>
                      setSessionAffinityTtlDraft(event.target.value)
                    }
                    disabled={routingSaving || !collection}
                  />
                </label>
                <SwitchNoticeSelect
                  value={switchNoticeModeDraft}
                  disabled={busy || routingSaving || !collection}
                  onChange={setSwitchNoticeModeDraft}
                />
                <CodexSessionIdentityMappingControl
                  checked={sessionIdentityMappingEnabledDraft}
                  disabled={busy || routingSaving || !collection}
                  onChange={setSessionIdentityMappingEnabledDraft}
                />
                <label>
                  <span>
                    {t(
                      "codex.apiService.routing.responsesWebsockets",
                      "Responses WebSocket",
                    )}
                  </span>
                  <input
                    type="checkbox"
                    checked={responsesWebsocketsEnabledDraft}
                    onChange={(event) =>
                      setResponsesWebsocketsEnabledDraft(event.target.checked)
                    }
                    disabled={busy || !collection}
                  />
                </label>
                <label>
                  <span>
                    {t(
                      "codex.apiService.routing.maxRetryCredentials",
                      "重试账号数",
                    )}
                  </span>
                  <input
                    type="number"
                    min={0}
                    max={8}
                    value={maxRetryCredentialsDraft}
                    onChange={(event) =>
                      setMaxRetryCredentialsDraft(event.target.value)
                    }
                    disabled={busy || !collection}
                  />
                </label>
                <label>
                  <span>
                    {t("codex.apiService.routing.maxRetryInterval", "重试等待")}
                  </span>
                  <input
                    type="number"
                    min={0}
                    max={30}
                    value={maxRetryIntervalDraft}
                    onChange={(event) =>
                      setMaxRetryIntervalDraft(event.target.value)
                    }
                    disabled={busy || !collection}
                  />
                </label>
                <label>
                  <span>
                    {t("codex.apiService.routing.disableCooling", "禁用冷却")}
                  </span>
                  <input
                    type="checkbox"
                    checked={disableCoolingDraft}
                    onChange={(event) =>
                      setDisableCoolingDraft(event.target.checked)
                    }
                    disabled={busy || !collection}
                  />
                </label>
                <label>
                  <span>
                    {t(
                      "codex.apiService.routing.immediateSseResponse",
                      "SSE 立即返回 200",
                    )}
                  </span>
                  <input
                    type="checkbox"
                    checked={immediateSseResponseDraft}
                    onChange={(event) =>
                      setImmediateSseResponseDraft(event.target.checked)
                    }
                    disabled={busy || !collection}
                  />
                </label>
                <label>
                  <span>
                    {t(
                      "codex.apiService.routing.maxConcurrentImageRequests",
                      "Image requests per account",
                    )}
                  </span>
                  <input
                    type="number"
                    min={1}
                    max={16}
                    value={maxConcurrentImageRequestsDraft}
                    onChange={(event) =>
                      setMaxConcurrentImageRequestsDraft(event.target.value)
                    }
                    disabled={busy || !collection}
                  />
                </label>
                <label>
                  <span>
                    {t(
                      "codex.apiService.routing.maxAccountConcurrency",
                      "Account concurrency",
                    )}
                  </span>
                  <input
                    type="number"
                    min={0}
                    max={64}
                    value={maxAccountConcurrencyDraft}
                    onChange={(event) =>
                      setMaxAccountConcurrencyDraft(event.target.value)
                    }
                    disabled={busy || !collection}
                  />
                </label>
                <label>
                  <span>
                    {t(
                      "codex.apiService.routing.accountConcurrencyWait",
                      "Concurrency wait (s)",
                    )}
                  </span>
                  <input
                    type="number"
                    min={0}
                    max={1800}
                    value={accountConcurrencyWaitDraft}
                    onChange={(event) =>
                      setAccountConcurrencyWaitDraft(event.target.value)
                    }
                    disabled={busy || !collection}
                  />
                </label>
              </div>
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={() => void handleSaveRoutingOptions()}
                disabled={busy || routingSaving || !collection}
              >
                <Check size={14} />
                {t("codex.apiService.routing.saveOptions", "保存选项")}
              </button>
            </section>
            {collection && <CodexRoutingMemberSettings collection={collection} memberAccounts={memberAccounts}
              accountDisplayNames={props.accountDisplayNames} maskAccountText={maskAccountText}
              busy={busy || !accountsLoaded} handleSaveRoutingMember={props.handleSaveRoutingMember}
              handleAddGrokMemberToApiService={props.handleAddGrokMemberToApiService} />}
            {editingWeights && collection && props.active && <CodexCustomRoutingDialog collection={collection}
              accounts={localAccessAccounts} saving={busy || !accountsLoaded} maskAccountText={maskAccountText}
              onClose={() => setEditingWeights(false)} onSave={props.handleSaveCustomRouting} />}
          </div>
        )}

        {activeTab === "models" && (
          <div className="codex-api-service-grid two">
            <section className="codex-api-service-panel">
              <div className="codex-api-service-panel-head">
                <h2>
                  {t("codex.apiService.models.availableTitle", "可用模型")} <small>{modelIds.length}</small>
                </h2>
                <div className="codex-api-service-head-actions">
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    onClick={handleOpenAccountModelMappings}
                    disabled={
                      busy || !collection || mappingMemberAccounts.length === 0
                    }
                  >
                    <Route size={14} />
                    {t(
                      "codex.apiService.accountModelMappings.action",
                      "模型映射",
                    )}
                  </button>
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    onClick={handleOpenAccountModelRules}
                    disabled={busy || !collection || memberAccounts.length === 0}
                  >
                    <Wrench size={14} />
                    {t(
                      "codex.apiService.accountModelRules.action",
                      "禁用模型",
                    )}
                    {accountModelRuleCount > 0 ? ` ${accountModelRuleCount}` : ""}
                  </button>
                  <CodexApiModelRefreshButton onNotice={setNotice} onError={setError} />
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    onClick={handleOpenPricingModal}
                    disabled={!collection}
                  >
                    <BadgeDollarSign size={14} />
                    {t("codex.apiService.models.pricingAction", "价格设置")}
                  </button>
                  <button
                    type="button"
                    className="folder-icon-btn"
                    aria-label="复制所选模型"
                    onClick={() => void handleCopy("modelId", selectedModelId)}
                    disabled={!selectedModelId}
                  >
                    {copiedField === "modelId" ? (
                      <Check size={14} />
                    ) : (
                      <Copy size={14} />
                    )}
                  </button>
                </div>
              </div>
              <div className="codex-api-service-model-list">
                {modelIds.map((modelId) => (
                  <button
                    key={modelId}
                    type="button"
                    aria-pressed={selectedModelId === modelId}
                    className={selectedModelId === modelId ? "active" : ""}
                    onClick={() => setSelectedModelId(modelId)}
                  >
                    <span>{modelId}</span>
                    {selectedModelId === modelId && <Check size={14} />}
                    {modelId === "gpt-image-2" && <Image size={14} />}
                  </button>
                ))}
              </div>
              {collection && (
                <div className="codex-api-service-panel-stack">
                  <CodexImageModelSelect
                    model={collection.imageGenerationModel}
                    models={collection.imageGenerationModels}
                    deletedModels={collection.imageGenerationDeletedModels}
                    catalogUpdatedAt={collection.updatedAt}
                    mainModel={collection.imageGenerationMainModel}
                    disabled={busy}
                    onSave={(model) => codexLocalAccessService.updateCodexLocalAccessImageGenerationModel(model).then(setState)}
                    onSaveMainModel={(model) => codexLocalAccessService.updateCodexLocalAccessImageGenerationMainModel(model).then(setState)}
                  />
                  <CodexImageForwardConfig
                    accounts={accounts}
                    accountIds={collection.imageGenerationAccountIds}
                    imageGenerationModel={collection.imageGenerationModel}
                    accountModels={collection.imageGenerationAccountModels}
                    disabled={busy}
                    maskAccountText={maskAccountText}
                    onSave={(ids, models) => codexLocalAccessService.updateCodexLocalAccessImageGenerationAccounts(ids, models).then(setState)}
                  />
                </div>
              )}
            </section>
            <div className="codex-api-service-panel-stack">
              <section className="codex-api-service-panel">
                <div className="codex-api-service-panel-head">
                  <h2>
                    <Image size={16} />图片能力说明
                  </h2>
                </div>
                <div className="codex-api-service-config-list">
                  <p className="codex-api-service-muted">
                    {t(
                      "codex.apiService.models.capabilityDesc",
                      "gpt-image-2 会根据服务开关、账号套餐和已记录的图片能力状态自动暴露或隐藏。",
                    )}
                  </p>
                </div>
              </section>
              <section className="codex-api-service-panel">
                <div className="codex-api-service-panel-head">
                  <h2>{t("codex.apiService.models.rulesTitle", "模型规则")}</h2>
                  <div className="codex-api-service-head-actions">
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      onClick={() => setModelAliasesText((draft) => appendClaudeCodeModelAliases(draft, modelIds))}
                      disabled={busy || claudeCodeAliasDraft === modelAliasesText}
                    >
                      {t("codex.apiService.models.claudeCodePreset")}
                    </button>
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      onClick={() => void handleSaveModelRules()}
                      disabled={busy || !collection}
                    >
                      <Check size={14} />
                      {t("codex.apiService.models.saveRules", "保存规则")}
                    </button>
                  </div>
                </div>
                <div className="codex-api-service-policy-grid model-rules">
                  <label>
                    <span>
                      {t("codex.apiService.models.aliasTitle", "模型别名")}
                    </span>
                    <textarea
                      value={modelAliasesText}
                      onChange={(event) =>
                        setModelAliasesText(event.target.value)
                      }
                      placeholder={t(
                        "codex.apiService.models.aliasPlaceholder",
                        "gpt-5 => g5；保留原模型加 +",
                      )}
                      disabled={busy || !collection}
                    />
                  </label>
                  <label>
                    <span>
                      {t("codex.apiService.models.excludedTitle", "隐藏模型")}
                    </span>
                    <textarea
                      value={excludedModelsText}
                      onChange={(event) =>
                        setExcludedModelsText(event.target.value)
                      }
                      placeholder={t(
                        "codex.apiService.models.excludedPlaceholder",
                        "每行一个模型或通配符，例如 gpt-5-*",
                      )}
                      disabled={busy || !collection}
                    />
                  </label>
                </div>
              </section>
            </div>
          </div>
        )}

        {activeTab === "logs" && (
          <section className="codex-api-service-panel">
            <div className="codex-api-service-panel-head codex-api-service-log-panel-head">
              <div
                className="codex-api-service-subtabs"
                role="tablist"
                aria-label={t("codex.localAccess.requestLogTitle", "请求日志")}
              >
                {statsLogTabs.map((tab) => (
                  <button
                    key={tab.key}
                    type="button"
                    role="tab"
                    aria-selected={statsLogTab === tab.key}
                    className={statsLogTab === tab.key ? "active" : ""}
                    onClick={() => {
                      setOverloadAccount(null);
                      setStatsLogTab(tab.key);
                    }}
                  >
                    {tab.label}
                  </button>
                ))}
              </div>
              <div className="codex-api-service-head-actions">
                {(statsLogTab === "accounts" || (statsLogTab === "logs" && overloadAccount)) && (
                  <button type="button" className="btn btn-secondary btn-sm" onClick={() => showHighTokenRequests()}>
                    {t("codex.apiService.logs.highTokenRequests")}
                  </button>
                )}
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  onClick={() => void handleRefreshStatsDetails()}
                  disabled={busy || statsDetailsRefreshing}
                  title={t("codex.localAccess.refreshStats", "刷新统计")}
                >
                  <RefreshCw
                    size={14}
                    className={statsDetailsRefreshing ? "loading-spinner" : ""}
                  />
                  {t("common.refresh", "刷新")}
                </button>
                <button
                  type="button"
                  className="btn btn-danger btn-sm"
                  onClick={() => void handleClearStats()}
                  disabled={busy}
                >
                  <Trash2 size={14} />
                  {t("codex.localAccess.clearStats", "清除统计")}
                </button>
              </div>
            </div>

            {statsLogTab === "accounts" && collection && state && <>
              <PoolHistory rows={pool.rows} visible={pool.visible} />
              <CodexPoolInsights rows={pool.rows} collection={collection} stats={accountStats} displaying={props.displaying}
                total={state.statsSnapshotPending || statsRangeError ? undefined : selectedStatsWindow?.totals.requestCount}
                since={state.statsSnapshotPending ? 0 : state.stats.since} lastSeen={lastSeen}
                overloads={overload.error ? null : overload.counts} selectedStatsRangeTitle={selectedStatsRangeTitle}
                maskAccountText={maskAccountText} accountDisplayNames={props.accountDisplayNames} formatDateTime={formatDateTime}
                renderUsage={row => {
                  const { account } = row;
                  const stat = accountStats.get(account.id);
                  const name = props.accountDisplayNames.get(account.id) ?? account.email;
                  const health = healthByAccountId.get(account.id);
                  return <div className="dock-log-account-usage">
                    {stat && <>
                      <span>{formatAccountTokenUsage(stat.usage)}</span>
                      {renderInputTextUsage(stat.usage)}
                      <span>{formatRequestResultDetail(stat.usage)}</span>
                      <span>{formatUsdCost(stat.usage.estimatedCostUsd)}</span>
                    </>}
                    {health && health.consecutiveFailures > 0 &&
                      <span>{t("codex.apiService.accountHealth.failures", { count: health.consecutiveFailures })}</span>}
                    <span>{isCodexChatgptPlanAccount(account) || collection.officialAccountBindings?.[account.id]
                      ? t("chatgptPlan.imagePolicyLocked") : t("codex.apiService.accountHealth.image", {
                        status: imageStatusLabels[health?.imageGenerationStatus ?? "unknown"], defaultValue: "图片 {{status}}",
                      })}</span>
                    <button type="button" className="btn btn-secondary btn-sm" onClick={() => showHighTokenRequests({ id: account.id, name })}>
                      {t("codex.apiService.logs.highTokenRequests")}
                    </button>
                    {renderOverloadRecords(row, name)}
                  </div>;
                }} />
            </>}

            {statsLogTab === "models" && (
              <div className="codex-api-service-log-list">
                {(selectedStatsWindow?.models?.length ?? 0) === 0 ? (
                  <div className="codex-api-service-empty">
                    {t("codex.localAccess.statsEmpty", "当前还没有统计数据")}
                  </div>
                ) : (
                  selectedStatsWindow?.models.map((item) => (
                    <div
                      key={item.modelId}
                      className="codex-api-service-log-row codex-api-service-stat-row"
                    >
                      <div>
                        <strong>{item.modelId}</strong>
                      </div>
                      <div>
                        <span>
                          {t("codex.localAccess.stats.accountRequests", {
                            count: item.usage.requestCount,
                            defaultValue: "{{count}} 次",
                          })}
                        </span>
                        <span>{formatRequestResultDetail(item.usage)}</span>
                        <span>
                          {formatCompactNumber(item.usage.totalTokens)} Tokens
                        </span>
                        {renderInputTextUsage(item.usage)}
                        <span>
                          {formatUsdCost(item.usage.estimatedCostUsd)}
                        </span>
                      </div>
                    </div>
                  ))
                )}
              </div>
            )}

            {statsLogTab === "keys" && (
              <div className="codex-api-service-log-list">
                {(selectedStatsWindow?.apiKeys?.length ?? 0) === 0 ? (
                  <div className="codex-api-service-empty">
                    {t("codex.localAccess.statsEmpty", "当前还没有统计数据")}
                  </div>
                ) : (
                  selectedStatsWindow?.apiKeys.map((item) => (
                    <div
                      key={item.apiKeyId}
                      className="codex-api-service-log-row codex-api-service-stat-row"
                    >
                      <div>
                        <strong title={item.label || item.apiKeyId}>
                          {item.label || item.apiKeyId}
                        </strong>
                      </div>
                      <div>
                        <span>
                          {t("codex.localAccess.stats.accountRequests", {
                            count: item.usage.requestCount,
                            defaultValue: "{{count}} 次",
                          })}
                        </span>
                        <span>{formatRequestResultDetail(item.usage)}</span>
                        <span>
                          {formatCompactNumber(item.usage.totalTokens)} Tokens
                        </span>
                        {renderInputTextUsage(item.usage)}
                        <span>
                          {formatUsdCost(item.usage.estimatedCostUsd)}
                        </span>
                      </div>
                    </div>
                  ))
                )}
              </div>
            )}

            {statsLogTab === "logs" && (
              overloadAccount
                ? <CodexOverloadHistory key={`${overloadAccount.id}:${statsTimeRange.startAt}:${statsTimeRange.endAt}`}
                    accountId={overloadAccount.id} accountName={maskAccountText(props.accountDisplayNames.get(overloadAccount.id) ?? overloadAccount.name)}
                    accountDisplayNames={props.accountDisplayNames} maskAccountText={maskAccountText}
                    startAt={statsTimeRange.startAt} endAt={statsTimeRange.endAt}
                    onClose={() => setOverloadAccount(null)} />
                : <CodexApiRequestLogs {...props} />
            )}
          </section>
        )}
      </main>

      {timeoutsModalOpen && (
        <div
          className="modal-overlay codex-api-service-pricing-overlay"
          role="presentation"
        >
          <div
            className="modal codex-api-service-timeouts-modal"
            role="dialog"
            aria-modal="true"
            aria-labelledby="codex-api-service-timeouts-title"
          >
            <div className="modal-header">
              <div>
                <h2 id="codex-api-service-timeouts-title">
                  {t("codex.apiService.timeouts.title", "超时与重试")}
                </h2>
                <p className="codex-api-service-pricing-desc">
                  {t(
                    "codex.apiService.timeouts.desc",
                    "单位为秒，保存后会重启或重载 API 服务。",
                  )}
                </p>
              </div>
              <button
                type="button"
                className="modal-close"
                onClick={() => setTimeoutsModalOpen(false)}
                aria-label={t("common.close", "关闭")}
              >
                <X size={18} />
              </button>
            </div>
            <div className="modal-body codex-api-service-timeouts-body">
              <ModalErrorMessage message={timeoutsError} className="codex-api-service-message error" />
              <section className="codex-api-service-timeout-section codex-api-service-timeout-preset-section">
                <h3>
                  {t("codex.apiService.timeouts.presetTitle", "参数方案")}
                </h3>
                <div className="codex-api-service-timeout-preset-row">
                  <div className="codex-api-service-timeout-preset-select">
                    <span>
                      {t("codex.apiService.timeouts.presetSelect", "选择方案")}
                    </span>
                    <SingleSelectDropdown
                      value={selectedTimeoutPresetId}
                      options={timeoutPresetOptions.map((preset) => ({
                        value: preset.id,
                        label: preset.name,
                      }))}
                      onChange={(value) => applyTimeoutPreset(value)}
                      ariaLabel={t("codex.apiService.timeouts.presetSelect", "选择方案")}
                    />
                  </div>
                  <label className="codex-api-service-timeout-preset-name">
                    <span>
                      {t("codex.apiService.timeouts.presetName", "方案名称")}
                    </span>
                    <input
                      type="text"
                      maxLength={40}
                      value={timeoutPresetNameDraft}
                      onChange={(event) => {
                        setTimeoutsError("");
                        setTimeoutPresetNameDraft(event.target.value);
                      }}
                      placeholder={t(
                        "codex.apiService.timeouts.presetNamePlaceholder",
                        "新的自定义方案",
                      )}
                    />
                  </label>
                </div>
                <div className="codex-api-service-timeout-preset-actions">
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    onClick={() => void handleCreateTimeoutPreset()}
                    disabled={!collection || busy}
                  >
                    <Plus size={14} />
                    {t("codex.apiService.timeouts.saveAsPreset", "另存为方案")}
                  </button>
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    onClick={() => void handleUpdateTimeoutPreset()}
                    disabled={
                      !collection || !selectedTimeoutPresetIsCustom || busy
                    }
                  >
                    <Check size={14} />
                    {t(
                      "codex.apiService.timeouts.updatePreset",
                      "更新当前方案",
                    )}
                  </button>
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm danger"
                    onClick={() => void handleDeleteTimeoutPreset()}
                    disabled={
                      !collection || !selectedTimeoutPresetIsCustom || busy
                    }
                  >
                    <Trash2 size={14} />
                    {t("codex.apiService.timeouts.deletePreset", "删除方案")}
                  </button>
                </div>
              </section>
              <section className="codex-api-service-timeout-section">
                <div className="codex-api-service-policy-grid">
                  <CodexReceiveTimeoutField
                    label={t("codex.apiService.timeouts.requestBody")}
                    description={t("codex.apiService.timeouts.requestBodyHelp")}
                    value={timeoutDrafts.legacyRequestReadTimeoutMs}
                    error={receiveTimeoutError?.field === "legacyRequestReadTimeoutMs" ? receiveTimeoutError : null}
                    onChange={(value) => updateTimeoutDraft("legacyRequestReadTimeoutMs", value)}
                  />
                </div>
              </section>
              <section className="codex-api-service-timeout-section">
                <h3>
                  {t("codex.apiService.timeouts.sidecarTitle", "流式超时")}
                </h3>
                <div className="codex-api-service-policy-grid">
                  <label>
                    <span>
                      {t("codex.apiService.timeouts.streamOpen", "流打开超时")}
                    </span>
                    <input
                      type="number"
                      min={1}
                      max={600}
                      ref={timeoutFocusField === "sidecarStreamOpenTimeoutMs" ? timeoutFieldRef : undefined}
                      value={timeoutDrafts.sidecarStreamOpenTimeoutMs}
                      onChange={(event) =>
                        updateTimeoutDraft(
                          "sidecarStreamOpenTimeoutMs",
                          event.target.value,
                        )
                      }
                    />
                  </label>
                  <label>
                    <span>
                      {t("codex.apiService.timeouts.streamIdle", "流空闲超时")}
                    </span>
                    <input
                      type="number"
                      min={1}
                      max={600}
                      ref={timeoutFocusField === "sidecarStreamIdleTimeoutMs" ? timeoutFieldRef : undefined}
                      value={timeoutDrafts.sidecarStreamIdleTimeoutMs}
                      onChange={(event) =>
                        updateTimeoutDraft(
                          "sidecarStreamIdleTimeoutMs",
                          event.target.value,
                        )
                      }
                    />
                  </label>
                  <label>
                    <span>
                      {t("codex.apiService.timeouts.imageOpen", "图片流打开")}
                    </span>
                    <input
                      type="number"
                      min={1}
                      max={600}
                      ref={timeoutFocusField === "sidecarImageStreamOpenTimeoutMs" ? timeoutFieldRef : undefined}
                      value={timeoutDrafts.sidecarImageStreamOpenTimeoutMs}
                      onChange={(event) =>
                        updateTimeoutDraft(
                          "sidecarImageStreamOpenTimeoutMs",
                          event.target.value,
                        )
                      }
                    />
                  </label>
                  <label>
                    <span>
                      {t("codex.apiService.timeouts.imageIdle", "图片流空闲")}
                    </span>
                    <input
                      type="number"
                      min={1}
                      max={600}
                      ref={timeoutFocusField === "sidecarImageStreamIdleTimeoutMs" ? timeoutFieldRef : undefined}
                      value={timeoutDrafts.sidecarImageStreamIdleTimeoutMs}
                      onChange={(event) =>
                        updateTimeoutDraft(
                          "sidecarImageStreamIdleTimeoutMs",
                          event.target.value,
                        )
                      }
                    />
                  </label>
                  <label>
                    <span>
                      {t("codex.apiService.timeouts.openAttempts", "打开尝试")}
                    </span>
                    <input
                      type="number"
                      min={1}
                      max={3}
                      value={timeoutDrafts.sidecarStreamOpenMaxAttempts}
                      onChange={(event) =>
                        updateTimeoutDraft(
                          "sidecarStreamOpenMaxAttempts",
                          event.target.value,
                        )
                      }
                    />
                  </label>
                  <label>
                    <span>
                      {t("codex.apiService.timeouts.keepalive", "Keep-alive")}
                    </span>
                    <input
                      type="number"
                      min={0}
                      max={300}
                      value={timeoutDrafts.sidecarStreamKeepaliveSeconds}
                      onChange={(event) =>
                        updateTimeoutDraft(
                          "sidecarStreamKeepaliveSeconds",
                          event.target.value,
                        )
                      }
                    />
                  </label>
                  <label>
                    <span>
                      {t(
                        "codex.apiService.timeouts.bootstrapRetries",
                        "启动重试",
                      )}
                    </span>
                    <input
                      type="number"
                      min={0}
                      max={5}
                      value={timeoutDrafts.sidecarStreamingBootstrapRetries}
                      onChange={(event) =>
                        updateTimeoutDraft(
                          "sidecarStreamingBootstrapRetries",
                          event.target.value,
                        )
                      }
                    />
                  </label>
                </div>
              </section>
              <section className="codex-api-service-timeout-section">
                <h3>
                  {t("codex.apiService.timeouts.retryTitle")}
                </h3>
                <div className="codex-api-service-policy-grid">
                  <label>
                    <span>
                      {t(
                        "codex.apiService.timeouts.sendRetryAttempts",
                        "发送重试",
                      )}
                    </span>
                    <input
                      type="number"
                      min={0}
                      max={5}
                      value={timeoutDrafts.upstreamSendRetryAttempts}
                      onChange={(event) =>
                        updateTimeoutDraft(
                          "upstreamSendRetryAttempts",
                          event.target.value,
                        )
                      }
                    />
                  </label>
                  <label>
                    <span>
                      {t(
                        "codex.apiService.timeouts.sendRetryBaseDelay",
                        "发送基础延迟(ms)",
                      )}
                    </span>
                    <input
                      type="number"
                      min={50}
                      max={10000}
                      value={timeoutDrafts.upstreamSendRetryBaseDelayMs}
                      onChange={(event) =>
                        updateTimeoutDraft(
                          "upstreamSendRetryBaseDelayMs",
                          event.target.value,
                        )
                      }
                    />
                  </label>
                  <label>
                    <span>
                      {t(
                        "codex.apiService.timeouts.sendRetryMaxDelay",
                        "发送最大延迟(ms)",
                      )}
                    </span>
                    <input
                      type="number"
                      min={50}
                      max={10000}
                      value={timeoutDrafts.upstreamSendRetryMaxDelayMs}
                      onChange={(event) =>
                        updateTimeoutDraft(
                          "upstreamSendRetryMaxDelayMs",
                          event.target.value,
                        )
                      }
                    />
                  </label>
                  <label>
                    <span>
                      {t(
                        "codex.apiService.timeouts.singleStatusAttempts",
                        "单账号重试",
                      )}
                    </span>
                    <input
                      type="number"
                      min={0}
                      max={5}
                      value={timeoutDrafts.singleAccountStatusRetryAttempts}
                      onChange={(event) =>
                        updateTimeoutDraft(
                          "singleAccountStatusRetryAttempts",
                          event.target.value,
                        )
                      }
                    />
                  </label>
                  <label>
                    <span>
                      {t(
                        "codex.apiService.timeouts.singleStatusBaseDelay",
                        "单账号基础延迟(ms)",
                      )}
                    </span>
                    <input
                      type="number"
                      min={50}
                      max={10000}
                      value={timeoutDrafts.singleAccountStatusRetryBaseDelayMs}
                      onChange={(event) =>
                        updateTimeoutDraft(
                          "singleAccountStatusRetryBaseDelayMs",
                          event.target.value,
                        )
                      }
                    />
                  </label>
                  <label>
                    <span>
                      {t(
                        "codex.apiService.timeouts.singleStatusMaxDelay",
                        "单账号最大延迟(ms)",
                      )}
                    </span>
                    <input
                      type="number"
                      min={50}
                      max={10000}
                      value={timeoutDrafts.singleAccountStatusRetryMaxDelayMs}
                      onChange={(event) =>
                        updateTimeoutDraft(
                          "singleAccountStatusRetryMaxDelayMs",
                          event.target.value,
                        )
                      }
                    />
                  </label>
                </div>
              </section>
              <section className="codex-api-service-timeout-section">
                <h3>
                  {t(
                    "codex.apiService.timeouts.websocketTitle",
                    "WebSocket 设置",
                  )}
                </h3>
                <div className="codex-api-service-policy-grid">
                  <label>
                    <span>
                      {t(
                        "codex.apiService.timeouts.websocketConnect",
                        "连接超时",
                      )}
                    </span>
                    <input
                      type="number"
                      min={1}
                      max={600}
                      value={timeoutDrafts.websocketConnectTimeoutMs}
                      onChange={(event) =>
                        updateTimeoutDraft(
                          "websocketConnectTimeoutMs",
                          event.target.value,
                        )
                      }
                    />
                  </label>
                  <label>
                    <span>
                      {t(
                        "codex.apiService.timeouts.websocketInitial",
                        "首包超时",
                      )}
                    </span>
                    <input
                      type="number"
                      min={1}
                      max={600}
                      value={timeoutDrafts.websocketInitialMessageTimeoutMs}
                      onChange={(event) =>
                        updateTimeoutDraft(
                          "websocketInitialMessageTimeoutMs",
                          event.target.value,
                        )
                      }
                    />
                  </label>
                  <CodexReceiveTimeoutField
                    label={t("codex.apiService.timeouts.websocketFragment")}
                    description={t("codex.apiService.timeouts.websocketFragmentHelp")}
                    value={timeoutDrafts.websocketFragmentTimeoutMs}
                    error={receiveTimeoutError?.field === "websocketFragmentTimeoutMs" ? receiveTimeoutError : null}
                    onChange={(value) => updateTimeoutDraft("websocketFragmentTimeoutMs", value)}
                  />
                  <label>
                    <span>
                      {t("codex.apiService.timeouts.websocketIdle", "空闲超时")}
                    </span>
                    <input
                      type="number"
                      min={1}
                      max={1800}
                      value={timeoutDrafts.websocketIdleTimeoutMs}
                      onChange={(event) =>
                        updateTimeoutDraft(
                          "websocketIdleTimeoutMs",
                          event.target.value,
                        )
                      }
                    />
                  </label>
                  <label>
                    <span>
                      {t(
                        "codex.apiService.timeouts.websocketHeartbeat",
                        "心跳间隔",
                      )}
                    </span>
                    <input
                      type="number"
                      min={1}
                      max={600}
                      value={timeoutDrafts.websocketHeartbeatIntervalMs}
                      onChange={(event) =>
                        updateTimeoutDraft(
                          "websocketHeartbeatIntervalMs",
                          event.target.value,
                        )
                      }
                    />
                  </label>
                </div>
              </section>
            </div>
            <div className="modal-footer">
              <button
                type="button"
                className="btn btn-secondary"
                onClick={() => void handleRepriceRequestLogs()}
                disabled={busy || pricingRepriceActive}
              >
                <RefreshCw size={15} className={pricingRepriceActive ? "loading-spinner" : ""} />
                {t("codex.apiService.models.pricingReprice", "重算历史估值")}
              </button>
              <button
                type="button"
                className="btn btn-secondary"
                onClick={handleResetTimeoutDrafts}
              >
                {t("codex.apiService.timeouts.resetDefaults", "恢复默认")}
              </button>
              <button
                type="button"
                className="btn btn-secondary"
                onClick={() => setTimeoutsModalOpen(false)}
              >
                {t("common.cancel", "取消")}
              </button>
              <button
                type="button"
                className="btn btn-primary"
                onClick={() => void handleSaveTimeouts()}
                disabled={busy}
              >
                <Check size={15} />
                {t("common.save", "保存")}
              </button>
            </div>
          </div>
        </div>
      )}

      {accountModelRulesOpen && (
        <div
          className="modal-overlay codex-api-service-pricing-overlay"
          role="presentation"
        >
          <div
            className="modal codex-api-service-pricing-modal"
            role="dialog"
            aria-modal="true"
            aria-labelledby="codex-api-service-account-model-rules-title"
          >
            <div className="modal-header">
              <div>
                <h2 id="codex-api-service-account-model-rules-title">
                  {t(
                    "codex.apiService.accountModelRules.title",
                    "账号禁用模型",
                  )}
                </h2>
                <p className="codex-api-service-pricing-desc">
                  {t(
                    "codex.apiService.accountModelRules.desc",
                    "命中规则的账号不会参与该模型请求；每行一个模型或通配符。",
                  )}
                </p>
              </div>
              <button
                type="button"
                className="modal-close"
                onClick={handleCloseAccountModelRules}
                aria-label={t("common.close", "关闭")}
              >
                <X size={18} />
              </button>
            </div>
            <div className="modal-body codex-api-service-pricing-body">
              <ModalErrorMessage message={accountModelRuleError} className="codex-api-service-message error" />
              <div className="codex-api-service-policy-actions">
                <label className="codex-api-service-account-model-bulk">
                  <span>
                    {t(
                      "codex.apiService.accountModelRules.bulkLabel",
                      "批量规则",
                    )}
                  </span>
                  <textarea
                    value={accountModelRuleBulkText}
                    onChange={(event) =>
                      setAccountModelRuleBulkText(event.target.value)
                    }
                    placeholder={t(
                      "codex.apiService.accountModelRules.placeholder",
                      "gpt-6-luna\ngpt-6-*",
                    )}
                  />
                </label>
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  onClick={handleApplyAccountModelRuleBulk}
                  disabled={busy || accountModelRuleSelected.size === 0}
                >
                  {t(
                    "codex.apiService.accountModelRules.applySelected",
                    "应用到已选",
                  )}
                </button>
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  onClick={() =>
                    setAccountModelRuleSelected(
                      accountModelRuleAllSelected
                        ? new Set()
                        : new Set(memberAccounts.map((account) => account.id)),
                    )
                  }
                  disabled={memberAccounts.length === 0}
                >
                  {accountModelRuleAllSelected
                    ? t(
                        "codex.apiService.accountModelRules.clearSelection",
                        "清除选择",
                      )
                    : t(
                        "codex.apiService.accountModelRules.selectAll",
                        "全选账号",
                      )}
                </button>
              </div>
              <div className="codex-api-service-pricing-table">
                {memberAccounts.map((account) => {
                  const presentation = buildCodexAccountPresentation(
                    account,
                    t,
                  );
                  return (
                    <div
                      key={account.id}
                      className="codex-api-service-account-model-row"
                    >
                      <label className="codex-api-service-account-model-check">
                        <input
                          type="checkbox"
                          checked={accountModelRuleSelected.has(account.id)}
                          onChange={(event) => {
                            setAccountModelRuleSelected((selected) => {
                              const next = new Set(selected);
                              if (event.target.checked) {
                                next.add(account.id);
                              } else {
                                next.delete(account.id);
                              }
                              return next;
                            });
                          }}
                        />
                        <CodexApiServiceAccountLabel presentation={presentation} mask={maskAccountText} />
                      </label>
                      <textarea
                        value={accountModelRuleDrafts[account.id] ?? ""}
                        onChange={(event) =>
                          setAccountModelRuleDrafts((drafts) => ({
                            ...drafts,
                            [account.id]: event.target.value,
                          }))
                        }
                        placeholder={t(
                          "codex.apiService.accountModelRules.placeholder",
                          "gpt-6-luna\ngpt-6-*",
                        )}
                        disabled={busy}
                      />
                    </div>
                  );
                })}
              </div>
            </div>
            <div className="modal-footer">
              <button
                type="button"
                className="btn btn-secondary"
                onClick={handleCloseAccountModelRules}
              >
                {t("common.cancel", "取消")}
              </button>
              <button
                type="button"
                className="btn btn-primary"
                onClick={() => void handleSaveAccountModelRules()}
                disabled={busy}
              >
                <Check size={15} />
                {t("common.save", "保存")}
              </button>
            </div>
          </div>
        </div>
      )}

      {accountModelMappingsOpen && (
        <div
          className="modal-overlay codex-api-service-pricing-overlay"
          role="presentation"
        >
          <div
            className="modal codex-api-service-pricing-modal"
            role="dialog"
            aria-modal="true"
            aria-labelledby="codex-api-service-account-model-mappings-title"
          >
            <div className="modal-header">
              <div>
                <h2 id="codex-api-service-account-model-mappings-title">
                  {t(
                    "codex.apiService.accountModelMappings.title",
                    "账号模型映射",
                  )}
                </h2>
                <p className="codex-api-service-pricing-desc">
                  {t(
                    "codex.apiService.accountModelMappings.desc",
                    "只改这个账号被抽中后发给上游的模型名。左侧是调用方请求的模型，右侧是实际上游模型。上下文窗口可选，官方 / DeepSeek 留空则保留厂商默认值。",
                  )}
                </p>
              </div>
              <button
                type="button"
                className="modal-close"
                onClick={handleCloseAccountModelMappings}
                aria-label={t("common.close", "关闭")}
              >
                <X size={18} />
              </button>
            </div>
            <div className="modal-body codex-api-service-pricing-body">
              <ModalErrorMessage message={accountModelMappingError} className="codex-api-service-message error" />
              {mappingMemberAccounts.length === 0 ? (
                <div className="codex-api-service-empty">
                  {t("codex.apiService.accountModelMappings.empty")}
                </div>
              ) : (
                mappingMemberAccounts.map((account) => {
                  const presentation = buildCodexAccountPresentation(account, t);
                  const rows =
                    accountModelMappingDrafts[account.id] ??
                    mappingDraftsFromAccount(account);
                  return (
                    <div
                      key={account.id}
                      className="codex-api-service-mapping-account"
                    >
                      <div className="codex-api-service-mapping-account-head">
                        <CodexApiServiceAccountLabel presentation={presentation} mask={maskAccountText} />
                        <div className="codex-api-service-head-actions">
                          {isCodexApiKeyAccount(account) && <button
                            type="button"
                            className="btn btn-secondary btn-sm"
                            onClick={() =>
                              fillDeepSeekAccountModelMappings(account.id)
                            }
                            disabled={busy}
                          >
                            {t(
                              "codex.apiService.accountModelMappings.fillDeepSeek",
                              "填入 DeepSeek",
                            )}
                          </button>}
                          <button
                            type="button"
                            className="btn btn-secondary btn-sm"
                            onClick={() => addAccountModelMappingRow(account.id)}
                            disabled={busy}
                          >
                            <Plus size={14} />
                            {t(
                              "codex.apiService.accountModelMappings.addRow",
                              "添加一行",
                            )}
                          </button>
                        </div>
                      </div>
                      <div className="codex-api-service-mapping-rows">
                        {rows.map((row, index) => (
                          <div
                            key={`${account.id}-${index}`}
                            className="codex-api-service-mapping-row"
                          >
                            <label>
                              <span>
                                {t(
                                  "codex.apiService.accountModelMappings.clientModel",
                                  "请求模型",
                                )}
                              </span>
                              <input
                                value={row.clientModel}
                                onChange={(event) =>
                                  updateAccountModelMappingDraft(
                                    account.id,
                                    index,
                                    "clientModel",
                                    event.target.value,
                                  )
                                }
                                placeholder="gpt-5.6-sol"
                                disabled={busy}
                              />
                            </label>
                            <span className="codex-api-service-mapping-arrow">
                              →
                            </span>
                            <label>
                              <span>
                                {t(
                                  "codex.apiService.accountModelMappings.upstreamModel",
                                  "发送模型",
                                )}
                              </span>
                              <input
                                value={row.upstreamModel}
                                onChange={(event) =>
                                  updateAccountModelMappingDraft(
                                    account.id,
                                    index,
                                    "upstreamModel",
                                    event.target.value,
                                  )
                                }
                                placeholder="deepseek-v4-flash"
                                disabled={busy}
                              />
                            </label>
                            <label>
                              <span>
                                {t(
                                  "codex.experimentalModelCatalog.models.contextWindow",
                                  "上下文窗口",
                                )}
                              </span>
                              <input
                                value={row.contextWindow ?? ""}
                                onChange={(event) =>
                                  updateAccountModelMappingDraft(
                                    account.id,
                                    index,
                                    "contextWindow",
                                    event.target.value,
                                  )
                                }
                                placeholder={t("codex.experimentalModelCatalog.models.contextDefaultShort")}
                                inputMode="numeric"
                                disabled={busy}
                              />
                            </label>
                            <button
                              type="button"
                              className="folder-icon-btn"
                              onClick={() =>
                                removeAccountModelMappingRow(account.id, index)
                              }
                              disabled={busy}
                              aria-label={t("common.delete", "删除")}
                            >
                              <Trash2 size={14} />
                            </button>
                          </div>
                        ))}
                      </div>
                    </div>
                  );
                })
              )}
            </div>
            <div className="modal-footer">
              <button
                type="button"
                className="btn btn-secondary"
                onClick={handleCloseAccountModelMappings}
              >
                {t("common.cancel", "取消")}
              </button>
              <button
                type="button"
                className="btn btn-primary"
                onClick={() => void handleSaveAccountModelMappings()}
                disabled={busy || mappingMemberAccounts.length === 0}
              >
                <Check size={15} />
                {t("common.save", "保存")}
              </button>
            </div>
          </div>
        </div>
      )}

      {pricingModalOpen && (
        <div
          className="modal-overlay codex-api-service-pricing-overlay"
          role="presentation"
        >
          <div
            className="modal codex-api-service-pricing-modal"
            role="dialog"
            aria-modal="true"
            aria-labelledby="codex-api-service-pricing-title"
          >
            <div className="modal-header">
              <div>
                <h2 id="codex-api-service-pricing-title">
                  {t("codex.apiService.models.pricingTitle", "模型价格设置")}
                </h2>
                <p className="codex-api-service-pricing-desc">
                  {t(
                    "codex.apiService.models.pricingDesc",
                    "单位为 USD / 1M tokens，仅用于本地价值统计。",
                  )}
                </p>
              </div>
              <button
                type="button"
                className="modal-close"
                onClick={() => setPricingModalOpen(false)}
                aria-label={t("common.close", "关闭")}
              >
                <X size={18} />
              </button>
            </div>
            <div className="modal-body codex-api-service-pricing-body">
              <ModalErrorMessage message={pricingError} className="codex-api-service-message error" />
              {pricingRepriceProgress && (
                <div
                  className={`codex-api-service-pricing-reprice is-${pricingRepriceProgress.phase}`}
                >
                  <div className="codex-api-service-pricing-reprice-head">
                    <span>{pricingRepriceStatusText}</span>
                    <strong>{pricingRepricePercent}%</strong>
                  </div>
                  <div className="codex-api-service-reprice-track">
                    <div
                      className="codex-api-service-reprice-fill"
                      style={{ width: `${pricingRepricePercent}%` }}
                    />
                  </div>
                </div>
              )}
              <div className="codex-api-service-pricing-table">
                <div className="codex-api-service-pricing-head">
                  <span>
                    {t("codex.apiService.models.pricingModel", "模型")}
                  </span>
                  <span>
                    {t(
                      "codex.apiService.models.pricingLongThreshold",
                      "长上下文阶梯阈值（tokens）",
                    )}
                  </span>
                  <span className="codex-api-service-pricing-head-tier">
                    {t(
                      "codex.apiService.models.pricingStandard",
                      "标准",
                    )}
                    <span className="codex-api-service-pricing-head-fields">
                      <span>{t("codex.apiService.models.pricingInput", "输入")}</span>
                      <span>
                        {t("codex.apiService.models.pricingCache", "缓存输入")}
                      </span>
                      <span>{t("codex.apiService.models.pricingOutput", "输出")}</span>
                    </span>
                  </span>
                  <span className="codex-api-service-pricing-head-tier">
                    {t(
                      "codex.apiService.models.pricingStandardLong",
                      "标准（长上下文）",
                    )}
                    <span className="codex-api-service-pricing-head-fields">
                      <span>{t("codex.apiService.models.pricingInput", "输入")}</span>
                      <span>
                        {t("codex.apiService.models.pricingCache", "缓存输入")}
                      </span>
                      <span>{t("codex.apiService.models.pricingOutput", "输出")}</span>
                    </span>
                  </span>
                  <span className="codex-api-service-pricing-head-tier">
                    {t(
                      "codex.apiService.models.pricingPriority",
                      "快速",
                    )}
                    <span className="codex-api-service-pricing-head-fields">
                      <span>{t("codex.apiService.models.pricingInput", "输入")}</span>
                      <span>
                        {t("codex.apiService.models.pricingCache", "缓存输入")}
                      </span>
                      <span>{t("codex.apiService.models.pricingOutput", "输出")}</span>
                    </span>
                  </span>
                  <div className="codex-api-service-pricing-cell">
                    <span>
                      {t("codex.apiService.models.pricingSource", "来源")}
                    </span>
                  </div>
                  <div className="codex-api-service-pricing-cell">
                    <span>
                      {t("codex.apiService.models.pricingActions", "操作")}
                    </span>
                  </div>
                </div>
                <div className="codex-api-service-pricing-rows">
                  {pricingDrafts.map((draft) => (
                    <div className="codex-api-service-price-model" key={draft.modelId}>
                    <div className="codex-api-service-pricing-row">
                      <strong>{draft.modelId}</strong>
                      <div className="codex-api-service-pricing-inputs compact">
                        <input
                          type="number"
                          min={1}
                          step={1}
                          value={draft.longContextThresholdTokens}
                          placeholder={t(
                            "codex.apiService.models.pricingLongThreshold",
                            "长上下文阶梯阈值（tokens）",
                          )}
                          aria-label={t(
                            "codex.apiService.models.pricingLongThreshold",
                            "长上下文阶梯阈值（tokens）",
                          )}
                          onChange={(event) =>
                            updatePricingDraft(
                              draft.modelId,
                              "longContextThresholdTokens",
                              event.target.value,
                            )
                          }
                        />
                      </div>
                      <div className="codex-api-service-pricing-inputs">
                        <input
                          type="number"
                          min={0}
                          step="0.000001"
                          value={draft.inputUsdPerMillion}
                          placeholder={t(
                            "codex.apiService.models.pricingOfficialMissing",
                            "-",
                          )}
                          aria-label={t(
                            "codex.apiService.models.pricingInput",
                            "输入",
                          )}
                          onChange={(event) =>
                            updatePricingDraft(
                              draft.modelId,
                              "inputUsdPerMillion",
                              event.target.value,
                            )
                          }
                        />
                        <input
                          type="number"
                          min={0}
                          step="0.000001"
                          value={draft.cachedInputUsdPerMillion}
                          placeholder={t(
                            "codex.apiService.models.pricingOfficialMissing",
                            "-",
                          )}
                          aria-label={t(
                            "codex.apiService.models.pricingCache",
                            "缓存输入",
                          )}
                          onChange={(event) =>
                            updatePricingDraft(
                              draft.modelId,
                              "cachedInputUsdPerMillion",
                              event.target.value,
                            )
                          }
                        />
                        <input
                          type="number"
                          min={0}
                          step="0.000001"
                          value={draft.outputUsdPerMillion}
                          placeholder={t(
                            "codex.apiService.models.pricingOfficialMissing",
                            "-",
                          )}
                          aria-label={t(
                            "codex.apiService.models.pricingOutput",
                            "输出",
                          )}
                          onChange={(event) =>
                            updatePricingDraft(
                              draft.modelId,
                              "outputUsdPerMillion",
                              event.target.value,
                            )
                          }
                        />
                      </div>
                      <div className="codex-api-service-pricing-inputs">
                        <input
                          type="number"
                          min={0}
                          step="0.000001"
                          value={draft.standardLongInputUsdPerMillion}
                          placeholder={t(
                            "codex.apiService.models.pricingOfficialMissing",
                            "-",
                          )}
                          aria-label={t(
                            "codex.apiService.models.pricingStandardLongInput",
                            "标准（长上下文）输入",
                          )}
                          onChange={(event) =>
                            updatePricingDraft(
                              draft.modelId,
                              "standardLongInputUsdPerMillion",
                              event.target.value,
                            )
                          }
                        />
                        <input
                          type="number"
                          min={0}
                          step="0.000001"
                          value={draft.standardLongCachedInputUsdPerMillion}
                          placeholder={t(
                            "codex.apiService.models.pricingOfficialMissing",
                            "-",
                          )}
                          aria-label={t(
                            "codex.apiService.models.pricingStandardLongCache",
                            "标准（长上下文）缓存输入",
                          )}
                          onChange={(event) =>
                            updatePricingDraft(
                              draft.modelId,
                              "standardLongCachedInputUsdPerMillion",
                              event.target.value,
                            )
                          }
                        />
                        <input
                          type="number"
                          min={0}
                          step="0.000001"
                          value={draft.standardLongOutputUsdPerMillion}
                          placeholder={t(
                            "codex.apiService.models.pricingOfficialMissing",
                            "-",
                          )}
                          aria-label={t(
                            "codex.apiService.models.pricingStandardLongOutput",
                            "标准（长上下文）输出",
                          )}
                          onChange={(event) =>
                            updatePricingDraft(
                              draft.modelId,
                              "standardLongOutputUsdPerMillion",
                              event.target.value,
                            )
                          }
                        />
                      </div>
                      <div className="codex-api-service-pricing-inputs">
                        <input
                          type="number"
                          min={0}
                          step="0.000001"
                          value={draft.priorityInputUsdPerMillion}
                          placeholder={t(
                            "codex.apiService.models.pricingOfficialMissing",
                            "-",
                          )}
                          aria-label={t(
                            "codex.apiService.models.pricingPriorityInput",
                            "快速 输入",
                          )}
                          onChange={(event) =>
                            updatePricingDraft(
                              draft.modelId,
                              "priorityInputUsdPerMillion",
                              event.target.value,
                            )
                          }
                        />
                        <input
                          type="number"
                          min={0}
                          step="0.000001"
                          value={draft.priorityCachedInputUsdPerMillion}
                          placeholder={t(
                            "codex.apiService.models.pricingOfficialMissing",
                            "-",
                          )}
                          aria-label={t(
                            "codex.apiService.models.pricingPriorityCache",
                            "快速 缓存输入",
                          )}
                          onChange={(event) =>
                            updatePricingDraft(
                              draft.modelId,
                              "priorityCachedInputUsdPerMillion",
                              event.target.value,
                            )
                          }
                        />
                        <input
                          type="number"
                          min={0}
                          step="0.000001"
                          value={draft.priorityOutputUsdPerMillion}
                          placeholder={t(
                            "codex.apiService.models.pricingOfficialMissing",
                            "-",
                          )}
                          aria-label={t(
                            "codex.apiService.models.pricingPriorityOutput",
                            "快速 输出",
                          )}
                          onChange={(event) =>
                            updatePricingDraft(
                              draft.modelId,
                              "priorityOutputUsdPerMillion",
                              event.target.value,
                            )
                          }
                        />
                      </div>
                      <div className="codex-api-service-pricing-cell">
                        <span
                          className={`codex-api-service-pill ${draft.custom ? "success" : "muted"}`}
                        >
                          {draft.custom
                            ? t(
                                "codex.apiService.models.pricingCustom",
                                "自定义",
                              )
                            : draft.hasPreset
                              ? t(
                                  "codex.apiService.models.pricingPreset",
                                  "预设",
                                )
                              : t(
                                  "codex.apiService.models.pricingUnset",
                                  "未设置",
                                )}
                        </span>
                      </div>
                      <div className="codex-api-service-pricing-cell">
                        <button
                          type="button"
                          className="btn btn-secondary btn-sm"
                          onClick={() => resetPricingDraft(draft.modelId)}
                        >
                          {t("codex.apiService.models.pricingReset", "重置")}
                        </button>
                      </div>
                    </div>
                    <CodexLongContextRateInputs draft={draft}
                      onChange={(field, value) => updatePricingDraft(draft.modelId, field, value)} />
                    </div>
                  ))}
                </div>
              </div>
            </div>
            <div className="modal-footer">
              <button
                type="button"
                className="btn btn-secondary"
                onClick={() => setPricingModalOpen(false)}
              >
                {t("common.cancel", "取消")}
              </button>
              <button
                type="button"
                className="btn btn-primary"
                onClick={() => void handleSaveModelPricings()}
                disabled={busy || pricingRepriceActive}
              >
                <Check size={15} />
                {t("common.save", "保存")}
              </button>
            </div>
          </div>
        </div>
      )}

      <CodexApiServiceTestDialog
        open={testDialogOpen}
        onClose={handleCloseTestDialog}
        t={t}
        testCatalog={testCatalog}
        running={testDialogRunning}
        onClearChat={clearTestChat}
        messages={testChatMessages}
        scrollRef={testChatScrollRef}
        formatLatencyMs={formatLatencyMs}
        error={testDialogError}
        chatInput={testChatInput}
        onChatInputChange={setTestChatInput}
        onSend={handleSendTestChatMessage}
      />

      <CodexAccountPoolHealthModal
        isOpen={healthModalOpen}
        accountIds={memberIds}
        pausedAccountIds={collection?.pausedAccountIds}
        officialAccountBindings={collection?.officialAccountBindings}
        accounts={healthAccounts}
        unconfirmedAccountIds={unconfirmedAccountIds}
        accountHealth={state?.accountHealth ?? []}
        accountPoolHealth={state?.accountPoolHealth ?? []}
        recoverySuppressedAccountIds={
          state?.recoverySuppressedAccountIds ?? []
        }
        actionBusy={busy}
        maskAccountText={maskAccountText}
        onClose={() => setHealthModalOpen(false)}
        onRecover={(accountId) => handleRecoverAccounts([accountId])}
        onRecoverAll={handleRecoverAccounts}
        onReauthorize={(accountId) => {
          setHealthModalOpen(false);
          reauthorizePoolAccount(accountId);
        }}
      />

    </div>
  );
}
