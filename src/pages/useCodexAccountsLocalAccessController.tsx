import { prepareCodexServiceJoins } from "../utils/codexServiceJoin";
import { listChatGptPlanAccounts, chatGptPlanErrorKey } from "../services/chatgptPlanService";
import { isCodexChatgptPlanAccount } from "../types/codex";
import { canChooseCodexServiceAuthorization } from "../utils/codexAccountServiceNavigation";
import { reconcileChatGptPlanDisplaySources } from "../utils/chatgptPlanOverview";
import { accountServiceSourceId, buildAccountServiceMembership, defaultServiceRemovalIds, type AccountServiceRow } from "./codexAccountServiceStatus";
import { getCodexAccountQuotaError } from "../utils/codexProxyRuntimeError";
import { useState, useEffect, useMemo, useCallback } from "react";
import { DiagnosticDialog, DiagnosticStatus, DiagnosticText } from "../components/DiagnosticDialog";
import { CircleAlert, Info } from "lucide-react";
import * as codexLocalAccessService from "../services/codexLocalAccessService";
import { formatAcpCodexError } from "../services/acpCodexService";
import { presentWindowsOperationError } from "../utils/windowsOperationDialog";
import { setCodexGroupAccounts, deleteCodexGroup, removeAccountsFromCodexGroup } from "../services/codexAccountGroupService";
import { formatCodexLoginProvider, getCodexAuthMetadata, getCodexPlanFilterKey, getCodexSubscriptionPresentationForAccount, isCodexApiKeyAccount, isCodexTeamLikePlan, type CodexQuotaErrorInfo } from "../types/codex";
import { canAddCodexAccountToLocalAccess } from "../utils/codexLocalAccessAccounts";
import { antigravityMemberError } from "../utils/antigravityApiServiceAccounts";
import { acpRuntimeIssue, configureAcpRuntime } from "../utils/acpRuntime";
import { useCodexApiServiceAccounts } from "../hooks/useCodexApiServiceAccounts";
import { poolImpact } from "../components/codex/codexPoolInsightsModel";
import { notifyApiLaunchResult } from "../components/codex/apiLaunchPreviewRequest";
import { extractCodexQuotaErrorCode, extractCodexQuotaErrorStatusCode, isVerboseCodexQuotaErrorMessage, summarizeCodexQuotaErrorMessage } from "../utils/codexQuotaError";
import { buildCodexAccountPresentation } from "../presentation/platformAccountPresentation";
import { withCodexRemotePresentation } from '../utils/codexRemotePresentation';
import { isCodexIdTokenReauthReason } from "../utils/codexSwitchAuthFailure";
import { CODEX_PLAN_BADGE_STYLE_CHANGED_EVENT, getCodexPlanBadgeStyle, type CodexPlanBadgeStyle } from "../utils/codexPreferences";
import { confirm as confirmDialog } from "@tauri-apps/plugin-dialog";
import { DEFAULT_CODEX_INSTANCE_ID, type CodexLaunchPreviewLaunchOptions } from "../components/codex/CodexLaunchPreviewModal";
import { isCodexLaunchUnconfirmed } from '../utils/codexLaunchConfirmation';
import {
  CODEX_LAUNCH_PREVIEW_API_SERVICE_CARD_KEY,
  persistCodexLaunchPreviewLastInstanceId,
} from "../utils/codexLaunchPreviewInstancePreference";
import type { MultiSelectFilterOption } from "../components/MultiSelectFilterDropdown";
import type { SingleSelectFilterOption } from "../components/SingleSelectFilterDropdown";
import type { CodexAccount } from "../types/codex";
import type { CodexInstanceGatewayView, CodexLocalAccessAddressKind } from "../types/codexLocalAccess";
import { buildCodexOverviewGroupFilterOptions, buildCodexOverviewSortOptions, buildCodexPlanFilterOptions, createCodexOverviewAccountComparator, createCodexPlanFilterCounts, filterAndSortCodexOverviewAccounts, incrementCodexPlanFilterCount, isCodexOverviewAccountAbnormal, isCodexOverviewAccountSubscriptionExpired, isCodexOverviewAccountZeroQuota } from "../utils/codexAccountOverview";
import { buildValidAccountsFilterOption } from "../utils/accountValidityFilter";
import { buildPaginationPageSizeStorageKey, usePagination } from "../hooks/usePagination";
import { CODEX_LOCAL_ACCESS_FALLBACK_BASE_URL, OAUTH_BINDING_PAGE_SIZE_OPTIONS } from "./codexAccountsControllerModel";
import type { useCodexAccountsBaseController } from "./useCodexAccountsBaseController";
import type { useCodexAccountsOAuthController } from "./useCodexAccountsOAuthController";
import type { useCodexAccountsAccessController } from "./useCodexAccountsAccessController";

/** 封装 useCodexAccountsPageController 的 useCodexAccountsLocalAccessController 业务域状态与动作。 */
export function useCodexAccountsLocalAccessController(context: Pick<ReturnType<typeof useCodexAccountsBaseController> & ReturnType<typeof useCodexAccountsOAuthController> & ReturnType<typeof useCodexAccountsAccessController>,
  | "accounts"
  | "apiKeyUsageMap"
  | "activeGroupId"
  | "addingLocalAccessAccountId"
  | "batchImportTargetGroupId"
  | "clearGroupFilter"
  | "codexAccountsRef"
  | "codexAddTargetGroupId"
  | "codexGroups"
  | "codexInstanceStore"
  | "currentAccount"
  | "customSortOrder"
  | "deletingGroup"
  | "fetchCurrentAccount"
  | "formatCodexAuthFailureMessage"
  | "groupDeleteConfirm"
  | "groupQuickAddGroupId"
  | "launchPreviewInstanceId"
  | "localAccessAddressKind"
  | "localAccessCollection"
  | "localAccessLaunchCurrent"
  | "localAccessState"
  | "maskAccountText"
  | "normalizeTag"
  | "oauthAccounts"
  | "oauthBindingAccountId"
  | "oauthBindingTargetActive"
  | "openCodexAddModal"
  | "quotaErrorDetail"
  | "reloadCodexGroups"
  | "reloadLocalAccessState"
  | "selected"
  | "setActiveGroupId"
  | "setAddingLocalAccessAccountId"
  | "setBatchImportTargetGroupId"
  | "setCodexAddTargetGroupId"
  | "setDeletingGroup"
  | "setGroupDeleteConfirm"
  | "setGroupDeleteError"
  | "setGroupQuickAddGroupId"
  | "setLocalAccessLaunchCurrent"
  | "setLocalAccessLaunchPreviewOpen"
  | "setLocalAccessState"
  | "applyAccountServiceState"
  | "setMessage"
  | "setQuotaErrorDetail"
  | "setRemovingGroupAccountIds"
  | "setSelected"
  | "sortBy"
  | "sortDirection"
  | "t"
>) {
  const {
    accounts,
    activeGroupId,
    addingLocalAccessAccountId,
    apiKeyUsageMap,
    batchImportTargetGroupId,
    clearGroupFilter,
    codexAccountsRef,
    codexAddTargetGroupId,
    codexGroups,
    codexInstanceStore,
    currentAccount,
    customSortOrder,
    deletingGroup,
    fetchCurrentAccount,
    formatCodexAuthFailureMessage,
    groupDeleteConfirm,
    groupQuickAddGroupId,
    launchPreviewInstanceId,
    localAccessAddressKind,
    localAccessCollection,
    localAccessLaunchCurrent,
    localAccessState,
    maskAccountText,
    normalizeTag,
    oauthAccounts,
    oauthBindingAccountId,
    oauthBindingTargetActive,
    openCodexAddModal,
    quotaErrorDetail,
    reloadCodexGroups,
    reloadLocalAccessState,
    selected,
    setActiveGroupId,
    setAddingLocalAccessAccountId,
    setBatchImportTargetGroupId,
    setCodexAddTargetGroupId,
    setDeletingGroup,
    setGroupDeleteConfirm,
    setGroupDeleteError,
    setGroupQuickAddGroupId,
    setLocalAccessLaunchCurrent,
    setLocalAccessLaunchPreviewOpen,
    setLocalAccessState,
    applyAccountServiceState,
    setMessage,
    setQuotaErrorDetail,
    setRemovingGroupAccountIds,
    setSelected,
    sortBy,
    sortDirection,
    t,
  } = context;
  const [instanceGateways, setInstanceGateways] = useState<
    CodexInstanceGatewayView[]
  >([]);
  const [instanceGatewaysOpen, setInstanceGatewaysOpen] = useState(false);
  const [instanceGatewaysLoading, setInstanceGatewaysLoading] = useState(false);
  const [instanceGatewaysError, setInstanceGatewaysError] = useState("");
  const resolveQuotaErrorMeta = useCallback(
      (quotaError?: CodexQuotaErrorInfo) => {
        quotaError = getCodexAccountQuotaError(quotaError);
        if (!quotaError?.message) {
          return {
            statusCode: "",
            errorCode: "",
            displayText: "",
            rawMessage: "",
            isRefreshRequestFailure: false,
            isVerbose: false,
          };
        }
        const rawMessage = quotaError.message;
        const normalizedRawMessage = rawMessage.trim();
        const lowerRawMessage = normalizedRawMessage.toLowerCase();
        const requestErrorIndex = lowerRawMessage.indexOf(
          "error sending request",
        );
        const isRefreshRequestFailure = requestErrorIndex >= 0;
        const requestErrorMessage = isRefreshRequestFailure
          ? normalizedRawMessage.slice(requestErrorIndex).trim()
          : normalizedRawMessage;
        const statusCode = extractCodexQuotaErrorStatusCode(rawMessage);
        const errorCode = extractCodexQuotaErrorCode(rawMessage, quotaError.code);
        const authFailureText =
          formatCodexAuthFailureMessage(normalizedRawMessage);
        const isVerbose = isVerboseCodexQuotaErrorMessage(normalizedRawMessage);
        let displayText =
          authFailureText !== normalizedRawMessage
            ? authFailureText
            : errorCode ||
              (isRefreshRequestFailure
                ? t("codex.quotaError.requestFailedManualRetry", {
                    error: summarizeCodexQuotaErrorMessage(requestErrorMessage),
                  })
                : "");
        if (!displayText) {
          if (statusCode) {
            displayText = t("codex.quotaError.httpStatusSummary", {
              status: statusCode,
              defaultValue: "API 返回错误 {{status}}",
            });
          } else if (isVerbose) {
            displayText = t(
              "codex.quotaError.generic",
              "配额刷新失败，请稍后重试",
            );
          } else {
            displayText = summarizeCodexQuotaErrorMessage(normalizedRawMessage);
          }
        } else if (isVerboseCodexQuotaErrorMessage(displayText)) {
          // Never keep HTML/body dumps in the card summary.
          displayText = statusCode
            ? t("codex.quotaError.httpStatusSummary", {
                status: statusCode,
                defaultValue: "API 返回错误 {{status}}",
              })
            : summarizeCodexQuotaErrorMessage(displayText);
        }
        return {
          statusCode,
          errorCode,
          displayText,
          rawMessage,
          isRefreshRequestFailure,
          isVerbose:
            isVerbose ||
            normalizedRawMessage.length > displayText.length + 12 ||
            normalizedRawMessage !== displayText,
        };
      },
      [formatCodexAuthFailureMessage, t],
    );
  
    const openQuotaErrorDetail = useCallback(
      (
        accountName: string,
        message: string,
        summary?: string,
        reauthorizeAccountId?: string,
        title?: string,
        accountContext?: { id: string; timestamp?: number },
      ) => {
        const text = message.trim();
        if (!text) return;
        const normalizedSummary = summary?.trim();
        setQuotaErrorDetail({
          accountName: accountName.trim() || t("common.unknown", "未知"),
          accountId: accountContext?.id,
          timestamp: accountContext?.timestamp,
          title: title?.trim() || undefined,
          summary:
            normalizedSummary && normalizedSummary !== text
              ? normalizedSummary
              : undefined,
          reauthorizeAccountId: reauthorizeAccountId?.trim() || undefined,
          message: text,
        });
      },
      [t],
    );
  
    const renderQuotaErrorInline = useCallback(
      (options: {
        accountName: string;
        accountContext: { id: string; timestamp?: number };
        displayText: string;
        compactLabel?: string;
        rawMessage: string;
        isVerbose: boolean;
        detailSummary?: string;
        detailReauthorizeAccountId?: string;
        detailTitle?: string;
        isRefreshNotice?: boolean;
        showReauthorize?: boolean;
        onReauthorize?: () => void;
        table?: boolean;
      }) => {
        const {
          accountName,
          accountContext,
          displayText,
          rawMessage,
          isVerbose,
          detailSummary,
          detailReauthorizeAccountId,
          detailTitle,
          isRefreshNotice = false,
          showReauthorize = false,
          onReauthorize,
          table = false,
        } = options;
        const showDetails = () => openQuotaErrorDetail(
          accountName,
          rawMessage,
          detailSummary,
          detailReauthorizeAccountId,
          detailTitle,
          accountContext,
        );
        if (options.compactLabel) {
          return (
            <button type="button" className="dock-refresh-notice" title={displayText}
              aria-label={options.compactLabel + " · " + t("codex.quotaError.viewDetails", "查看详情")}
              onClick={showDetails}>
              <Info size={13} />{options.compactLabel}
            </button>
          );
        }
        const showDetailAction =
          Boolean(detailSummary?.trim()) ||
          isVerbose ||
          rawMessage.trim().length > displayText.trim().length + 12 ||
          rawMessage.trim() !== displayText.trim();
        return (
          <div
            className={`quota-error-inline${table ? " table" : ""}${
              isRefreshNotice ? " quota-refresh-notice" : ""
            }`}
          >
            {isRefreshNotice ? (
              <Info size={table ? 12 : 14} />
            ) : (
              <CircleAlert size={table ? 12 : 14} />
            )}
            <span className="quota-error-inline-text" title={displayText}>
              {displayText}
            </span>
            {showDetailAction && (
              <button
                type="button"
                className="btn btn-sm btn-outline quota-error-action"
                onClick={showDetails}
                title={t("codex.quotaError.viewDetails", "查看详情")}
              >
                {t("codex.quotaError.viewDetails", "查看详情")}
              </button>
            )}
            {showReauthorize && onReauthorize && (
              <button
                type="button"
                className="btn btn-sm btn-outline quota-error-action"
                onClick={onReauthorize}
                title={t("common.reauthorize", "重新授权")}
              >
                {t("common.reauthorize", "重新授权")}
              </button>
            )}
          </div>
        );
      },
      [openQuotaErrorDetail, t],
    );
  
    const renderQuotaErrorDetailModal = () => {
      if (!quotaErrorDetail) return null;
      const { accountId, accountName, message, timestamp, title, reauthorizeAccountId } = quotaErrorDetail;
      const account = accountId ? codexAccountsRef.current.find((item) => item.id === accountId) : undefined;
      const plan = account && buildCodexAccountPresentation(account, t);
      const status = quotaErrorDetail.summary || summarizeCodexQuotaErrorMessage(message);
      const canReauthorize = reauthorizeAccountId && codexAccountsRef.current.some((item) => item.id === reauthorizeAccountId);
      const close = () => setQuotaErrorDetail(null);
      return (
        <DiagnosticDialog
          title={title || t("codex.quotaError.detailTitle")}
          subjectLabel={accountId ? t("common.shared.columns.account") : undefined}
          subject={accountName}
          badge={plan && <span className={`diagnostic-dialog-badge tier-badge codex-account-plan-badge ${plan.planClass}`}>{plan.planLabel}</span>}
          context={timestamp && timestamp > 0
            ? <>{t("modals.errors.time")} <time>{new Date(timestamp < 1e12 ? timestamp * 1000 : timestamp).toLocaleString()}</time></>
            : undefined}
          copyText={status === message ? message : `${status}\n\n${message}`}
          primaryAction={canReauthorize ? (
            <button type="button" className="btn btn-primary" onClick={() => {
              const target = codexAccountsRef.current.find((item) => item.id === reauthorizeAccountId);
              close();
              if (target) openCodexAddModal("oauth", target);
            }}>
              {t("common.reauthorize")}
            </button>
          ) : undefined}
          onClose={close}
        >
          <DiagnosticStatus title={t("common.failed")}>{status}</DiagnosticStatus>
          {status !== message && <DiagnosticText label={t("common.diagnosticOriginal")} text={message} />}
        </DiagnosticDialog>
      );
    };
  
    const shouldOfferReauthorizeAction = useCallback(
      (quotaErrorMeta: {
        statusCode: string;
        errorCode: string;
        rawMessage: string;
      }) => {
        const statusCode = quotaErrorMeta.statusCode.trim();
        const errorCode = quotaErrorMeta.errorCode.trim().toLowerCase();
        const rawMessage = quotaErrorMeta.rawMessage.trim().toLowerCase();
        if (!statusCode && !errorCode && !rawMessage) return false;
        if (
          errorCode === "unsupported_country_region_territory" ||
          rawMessage.includes("unsupported_country_region_territory") ||
          rawMessage.includes("当前网络地区不支持刷新 codex 授权")
        ) {
          return false;
        }
  
        return (
          statusCode === "401" ||
          errorCode === "refresh_token_expired" ||
          errorCode === "refresh_token_invalidated" ||
          errorCode === "token_invalidated" ||
          errorCode === "invalid_grant" ||
          errorCode === "invalid_token" ||
          rawMessage.includes("refresh_token_expired") ||
          rawMessage.includes("refresh_token_invalidated") ||
          rawMessage.includes("token_invalidated") ||
          rawMessage.includes("your authentication token has been invalidated") ||
          rawMessage.includes("401 unauthorized") ||
          rawMessage.includes("invalid_grant") ||
          rawMessage.includes("token 已过期且无 refresh_token") ||
          rawMessage.includes("缺少 refresh_token") ||
          rawMessage.includes("token 已过期且刷新失败") ||
          rawMessage.includes("刷新 token 失败") ||
          isCodexIdTokenReauthReason(quotaErrorMeta.rawMessage)
        );
      },
      [],
    );
  
    const [planBadgeStyle, setPlanBadgeStyle] = useState<CodexPlanBadgeStyle>(
      getCodexPlanBadgeStyle,
    );
  
    useEffect(() => {
      const syncPlanBadgeStyle = () => {
        setPlanBadgeStyle(getCodexPlanBadgeStyle());
      };
      window.addEventListener(
        CODEX_PLAN_BADGE_STYLE_CHANGED_EVENT,
        syncPlanBadgeStyle as EventListener,
      );
      return () => {
        window.removeEventListener(
          CODEX_PLAN_BADGE_STYLE_CHANGED_EVENT,
          syncPlanBadgeStyle as EventListener,
        );
      };
    }, []);
  
    const accountPresentations = useMemo(() => {
      const map = new Map<
        string,
        ReturnType<typeof buildCodexAccountPresentation>
      >();
      // planBadgeStyle forces rebuild when quick-settings style changes (event-driven).
      void planBadgeStyle;
      accounts.forEach((a) => map.set(a.id, buildCodexAccountPresentation(a, t)));
      return map;
    }, [accounts, t, planBadgeStyle]);
  
    const resolvePresentation = useCallback(
      (account: CodexAccount) => {
        const presentation = accountPresentations.get(account.id) ?? buildCodexAccountPresentation(account, t);
        return withCodexRemotePresentation(account,presentation,apiKeyUsageMap[account.id]?.summary,t('common.apiBudget.gatewayName'));
      },
      [accountPresentations, apiKeyUsageMap, t],
    );
  
    const resolveSubscriptionPresentation = useCallback(
      (account: CodexAccount) =>
        getCodexSubscriptionPresentationForAccount(account, t),
      [t],
    );
  
    const resolveSingleExportBaseName = useCallback(
      (account: CodexAccount) => {
        const display = (
          resolvePresentation(account).displayName || account.id
        ).trim();
        const atIndex = display.indexOf("@");
        return atIndex > 0 ? display.slice(0, atIndex) : display;
      },
      [resolvePresentation],
    );
  
    const resolvePlanKey = useCallback(
      (account: CodexAccount) => getCodexPlanFilterKey(account),
      [],
    );
  
    const accountIdLabel = t("kiro.account.userId", "User ID");
  
    const accountMetaMap = useMemo(() => {
      const map = new Map<
        string,
        {
          chatgptAccountId: string;
          signedInWithText: string;
          userId: string;
          accountContextText: string;
        }
      >();
      const noneText = t("common.none", "暂无");
  
      accounts.forEach((account) => {
        if (isCodexApiKeyAccount(account)) {
          map.set(account.id, {
            chatgptAccountId: t("common.none", "暂无"),
            signedInWithText: "",
            userId: "",
            accountContextText: "",
          });
          return;
        }
  
        const metadata = getCodexAuthMetadata(account);
        const organizationId = (account.organization_id || "").trim();
        const matchedWorkspace = organizationId
          ? metadata.workspaces.find(
              (workspace) => (workspace.id || "").trim() === organizationId,
            )
          : null;
        const defaultWorkspace = metadata.workspaces.find(
          (workspace) => workspace.is_default,
        );
        const fallbackWorkspace =
          matchedWorkspace || defaultWorkspace || metadata.workspaces[0] || null;
        const workspaceTitle = fallbackWorkspace?.title?.trim() || "";
        const accountName = (account.account_name || "").trim();
        const structure = (account.account_structure || "").trim().toLowerCase();
        const isTeamLikePlan = isCodexTeamLikePlan(account.plan_type);
        const isPersonalStructure = structure.includes("personal");
        const accountContextText = isPersonalStructure
          ? t("codex.account.personal", "个人账户")
          : !structure && !isTeamLikePlan
            ? t("codex.account.personal", "个人账户")
            : accountName || workspaceTitle || "";
        const loginProvider =
          formatCodexLoginProvider(metadata.authProvider) ||
          t("kiro.account.providerUnknown", "Unknown");
        const userId =
          (metadata.userId || account.user_id || "").trim() || noneText;
        const signedInWithText = t("kiro.account.signedInWith", {
          provider: loginProvider,
          defaultValue: "Signed in with {{provider}}",
        });
        map.set(account.id, {
          chatgptAccountId:
            (metadata.chatgptAccountId || account.account_id || "").trim() ||
            noneText,
          signedInWithText,
          userId,
          accountContextText,
        });
      });
  
      return map;
    }, [accounts, t]);
  
    const resolveAccountMeta = useCallback(
      (account: CodexAccount) =>
        accountMetaMap.get(account.id) ?? {
          chatgptAccountId: t("common.none", "暂无"),
          signedInWithText: t("kiro.account.signedInWith", {
            provider: t("kiro.account.providerUnknown", "Unknown"),
            defaultValue: "Signed in with {{provider}}",
          }),
          userId: t("common.none", "暂无"),
          accountContextText: "",
        },
      [accountMetaMap, t],
    );
  
    const isAbnormalAccount = useCallback(
      (account: CodexAccount) => isCodexOverviewAccountAbnormal(account),
      [],
    );
  
    const localAccessAccountIdSet = useMemo(
      () => new Set(localAccessCollection?.accountIds ?? []),
      [localAccessCollection?.accountIds],
    );
    const { planOverview, healthAccounts, memberAccounts, hasAcpMembers } = useCodexApiServiceAccounts(
      accounts, localAccessCollection, false, localAccessState?.overloadPool.identityIds,
    );
    const serviceAccounts = useMemo(() => new Map(memberAccounts.map(account => [account.id, account])), [memberAccounts]);
    // A pending display association is not eligible for membership edits.
    const accountServiceMembership = useMemo(
      () => buildAccountServiceMembership(accounts, localAccessState,
        reconcileChatGptPlanDisplaySources(planOverview.accounts).displaySourceIds),
      [accounts, localAccessState, planOverview.accounts],
    );
    const overviewAccounts = useMemo(
      () => accounts.filter((account) => !isCodexChatgptPlanAccount(account) && !account.upstream_grok_account_id?.trim()),
      [accounts],
    );
    const selectedLocalAccessAddressKind: CodexLocalAccessAddressKind =
      localAccessAddressKind === "lan" && localAccessState?.lanBaseUrl
        ? "lan"
        : "local";
    const resolveLocalAccessBaseUrl = useCallback(() => {
      if (
        selectedLocalAccessAddressKind === "lan" &&
        localAccessState?.lanBaseUrl
      ) {
        return localAccessState.lanBaseUrl;
      }
      if (!localAccessCollection)
        return localAccessState?.baseUrl || CODEX_LOCAL_ACCESS_FALLBACK_BASE_URL;
      return (
        localAccessState?.baseUrl ||
        `http://127.0.0.1:${localAccessCollection.port}/v1`
      );
    }, [
      localAccessCollection,
      localAccessState?.baseUrl,
      localAccessState?.lanBaseUrl,
      selectedLocalAccessAddressKind,
    ]);
  
    const refreshInstanceGateways = useCallback(async () => {
      setInstanceGatewaysLoading(true);
      setInstanceGatewaysError("");
      try {
        const gateways =
          await codexLocalAccessService.listCodexInstanceGateways();
        setInstanceGateways(gateways);
      } catch (error) {
        console.error("Failed to load Codex instance gateways:", error);
        setInstanceGateways([]);
        setInstanceGatewaysError(String(error).replace(/^Error:\s*/, ""));
      } finally {
        setInstanceGatewaysLoading(false);
      }
    }, []);

    const openInstanceGateways = useCallback(() => {
      setInstanceGatewaysOpen(true);
      void refreshInstanceGateways();
    }, [refreshInstanceGateways]);

    /** 关闭单个实例网关；混合模型路由网关会同时关闭该实例的路由（渠道配置保留）。 */
    const stopInstanceGateway = useCallback(
      async (gateway: CodexInstanceGatewayView): Promise<boolean> => {
        const confirmed = await confirmDialog(
          t(
            "codex.instanceGateways.stopConfirmDescription",
            "混合模型路由网关会同时停用该实例的混合模型路由（渠道配置保留）；其他网关关闭后可在需要时点击“重启”。",
          ),
          {
            title: t(
              "codex.instanceGateways.stopConfirmTitle",
              "关闭该实例网关？",
            ),
            okLabel: t("codex.instanceGateways.stop", "关闭"),
            cancelLabel: t("common.cancel", "取消"),
            kind: "warning",
          },
        );
        if (!confirmed) return false;
        setInstanceGatewaysError("");
        try {
          await codexLocalAccessService.stopCodexInstanceGateway(
            gateway.instanceId,
            gateway.kind,
          );
          await refreshInstanceGateways();
          return true;
        } catch (actionError) {
          setInstanceGatewaysError(
            t("codex.instanceGateways.stopFailed", {
              defaultValue: "关闭网关失败：{{error}}",
              error: String(actionError).replace(/^Error:\s*/, ""),
            }),
          );
          return false;
        }
      },
      [refreshInstanceGateways, t],
    );

    /** 重启单个实例网关（按当前绑定账号 / 混合路由配置重建）。 */
    const restartInstanceGateway = useCallback(
      async (gateway: CodexInstanceGatewayView): Promise<boolean> => {
        setInstanceGatewaysError("");
        try {
          await codexLocalAccessService.restartCodexInstanceGateway(
            gateway.instanceId,
            gateway.kind,
          );
          await refreshInstanceGateways();
          return true;
        } catch (actionError) {
          setInstanceGatewaysError(
            t("codex.instanceGateways.restartFailed", {
              defaultValue: "重启网关失败：{{error}}",
              error: String(actionError).replace(/^Error:\s*/, ""),
            }),
          );
          return false;
        }
      },
      [refreshInstanceGateways, t],
    );

    const closeInstanceGateways = useCallback(() => {
      setInstanceGatewaysOpen(false);
    }, []);

    const canJoinDefaultPool = (account: CodexAccount) => {
      const id = accountServiceSourceId(account);
      const member = serviceAccounts.get(id);
      return localAccessState !== null && !!member && !accountServiceMembership.defaultBySource.has(id)
        && canAddCodexAccountToLocalAccess(member, localAccessAccountIdSet);
    };

    const addToDefaultPool = async (targets: CodexAccount[]) => {
      if (addingLocalAccessAccountId || !targets.length) return;
      const members = targets.map(account => serviceAccounts.get(accountServiceSourceId(account))!);
      setAddingLocalAccessAccountId(targets[0].id);
      try {
        const grants = members.some(canChooseCodexServiceAuthorization) ? await listChatGptPlanAccounts() : [];
        const { localIds, failures, resumedIds } = await prepareCodexServiceJoins(
          members, grants, [...localAccessAccountIdSet], applyAccountServiceState,
        );
        let joined = resumedIds.length;
        if (localIds.length) {
          const { state, skippedAccounts } = await codexLocalAccessService.appendCodexLocalAccessAccounts(localIds);
          applyAccountServiceState(state);
          const saved = new Set(state.collection?.accountIds);
          for (const id of localIds) {
            if (saved.has(id)) joined++;
            else failures.push({ accountId: id, error: skippedAccounts.find(item => item.accountId === id)?.reason
              ?? "账号不符合 API 服务条件，请先核对授权。" });
          }
        }
        if (failures.length) {
          const { accountId, error } = failures[0];
          const runtime = acpRuntimeIssue(error);
          if (runtime) configureAcpRuntime(runtime);
          const message = String(error).replace(/^Error:\s*/, "");
          const detail = message.startsWith("CHATGPT_PLAN_") ? t(chatGptPlanErrorKey(error))
            : accountId.startsWith("antigravity-oauth:") ? antigravityMemberError(t, error)
            : accountId.startsWith("workbuddy-oauth:") ? formatAcpCodexError(t, error)
            : message;
          setMessage({ text: "加入默认池成功 " + joined + " 个，失败 " + failures.length + " 个。" + detail, tone: "error" });
        } else {
          setMessage({ text: "已将 " + joined + " 个账号加入默认池" });
        }
      } catch (error) {
        const runtime = acpRuntimeIssue(error);
        if (runtime) configureAcpRuntime(runtime);
        setMessage({ text: "加入默认池未完成。" + String(error).replace(/^Error:\s*/, ""), tone: "error" });
      } finally {
        window.dispatchEvent(new Event("codex-local-access-state-updated"));
        setAddingLocalAccessAccountId(null);
      }
    };

    const removeFromDefaultPool = async (
      targets: CodexAccount[], rows?: ReadonlyMap<string, AccountServiceRow> | null, onConfirmed?: () => void,
    ) => {
      if (addingLocalAccessAccountId || !targets.length || !localAccessCollection) return;
      setAddingLocalAccessAccountId(targets[0].id);
      try {
        const ids = targets.flatMap(account => {
          const source = accountServiceSourceId(account);
          const defaults = localAccessAccountIdSet.has(account.id) && !accountServiceMembership.defaultBySource.has(source)
            ? [account.id] : defaultServiceRemovalIds(accountServiceMembership, source);
          return rows ? defaults.filter(id => rows.get(account.id)?.endpoints.includes(id)) : defaults;
        });
        if (!ids.length) throw new Error("当前筛选范围内没有可移出的默认池成员。");
        const removing = new Set(ids);
        const draftIds = localAccessCollection.accountIds.filter(id => !removing.has(id));
        const impact = poolImpact(localAccessCollection, ids, { action: 'remove', draftIds });
        const retained = impact.keys.some(key => key.namedRetained || key.directRetained || key.independent)
          || localAccessCollection.accountPools?.some(pool => pool.accountIds.some(id => removing.has(id)));
        const empty = impact.keys.filter(key => key.empty).length;
        const summary = (values: string[]) => values.slice(0, 3).map(maskAccountText).join("、")
          + (values.length > 3 ? " 等 " + values.length + " 项" : "");
        const affectedKeys = impact.keys.map(key => key.label);
        const models = [...new Set([...impact.keys.flatMap(key => key.models), ...impact.imageModels])];
        const confirmed = await confirmDialog([
          "移出账号 · " + summary(targets.map(account => resolvePresentation(account).displayName)),
          affectedKeys.length > 0 && "涉及 Key · " + summary(affectedKeys),
          models.length > 0 && "模型范围 · " + summary(models),
          "本机账号会保留。默认池、关联 Key 的普通成员列表和图片转发将移除对应成员。",
          retained && "独立命名池、专用模型路由和独立启动授权仍保留，该账号可能继续接收请求。",
          empty && "有 " + empty + " 个 Key 的普通范围将没有可调度成员。",
          "如只需临时停用，请选择「暂停调度」。",
        ].filter(Boolean).join("\n"), {
          title: "将 " + targets.length + " 个账号移出默认池？", okLabel: "移出默认池", cancelLabel: "取消", kind: "warning",
        });
        if (!confirmed) return;
        onConfirmed?.();
        const nextState = await codexLocalAccessService.removeCodexLocalAccessAccounts(ids);
        applyAccountServiceState(nextState);
        if (ids.some(id => nextState.collection?.accountIds.includes(id))) {
          throw new Error("默认池仍有未移出的成员，请刷新后重试。");
        }
        window.dispatchEvent(new Event("codex-local-access-state-updated"));
        setMessage({ text: "已移出默认池，本机账号保留。" + (retained ? "独立授权仍保留。" : "") });
      } catch (error) {
        await reloadLocalAccessState();
        setMessage({ text: "移出默认池未完成。" + String(error).replace(/^Error:\s*/, ""), tone: "error" });
      } finally {
        setAddingLocalAccessAccountId(null);
      }
    };

    const defaultPoolActions = {
      busy: addingLocalAccessAccountId !== null, canAdd: canJoinDefaultPool, add: addToDefaultPool, remove: removeFromDefaultPool,
    };

    const tierCounts = useMemo(() => {
      const counts = createCodexPlanFilterCounts(overviewAccounts.length);
      overviewAccounts.forEach((a) => {
        if (!isAbnormalAccount(a)) {
          counts.VALID += 1;
        }
        const tier = resolvePlanKey(a);
        incrementCodexPlanFilterCount(counts, tier);
        if (isAbnormalAccount(a)) counts.ERROR += 1;
        if (isCodexOverviewAccountZeroQuota(a)) counts.ZERO_QUOTA += 1;
        if (isCodexOverviewAccountSubscriptionExpired(a)) counts.EXPIRED += 1;
      });
      return counts;
    }, [isAbnormalAccount, overviewAccounts, resolvePlanKey]);
  
    const tierFilterOptions = useMemo<MultiSelectFilterOption[]>(
      () =>
        buildCodexPlanFilterOptions(tierCounts, {
          includeValid: true,
          includeZeroQuota: true,
          includeExpired: true,
          pendingLabel: t("codex.pendingAuth.badge", "待授权"),
        chatgptPlanLabel: t("chatgptPlan.title"),
          errorLabel: t("codex.filters.authError", "授权失败"),
          zeroQuotaLabel: t("codex.filters.zeroQuota", "0% 额度"),
          expiredLabel: t("codex.filters.expired", "已过期"),
          validOption: buildValidAccountsFilterOption(t, tierCounts.VALID),
        }),
      [t, tierCounts],
    );
  
    const codexOverviewGroupFilterOptions = useMemo<MultiSelectFilterOption[]>(
      () => buildCodexOverviewGroupFilterOptions(codexGroups),
      [codexGroups],
    );
  
    const codexAccountSortOptions = useMemo<SingleSelectFilterOption[]>(
      () => buildCodexOverviewSortOptions(t),
      [t],
    );
  
    const oauthBindingCompareAccountsBySort = useMemo(
      () =>
        createCodexOverviewAccountComparator({
          sortBy,
          sortDirection,
          customSortOrder,
          currentAccountId: localAccessLaunchCurrent
            ? null
            : (currentAccount?.id ?? null),
          resolveSubscriptionTimestamp: (account) =>
            resolveSubscriptionPresentation(account).timestampMs,
        }),
      [
        currentAccount?.id,
        customSortOrder,
        localAccessLaunchCurrent,
        resolveSubscriptionPresentation,
        sortBy,
        sortDirection,
      ],
    );
  
    const oauthBindingTierCounts = useMemo(() => {
      const counts = createCodexPlanFilterCounts(oauthAccounts.length);
      oauthAccounts.forEach((account) => {
        if (!isAbnormalAccount(account)) {
          counts.VALID += 1;
        }
        const tier = resolvePlanKey(account);
        incrementCodexPlanFilterCount(counts, tier);
        if (isAbnormalAccount(account)) counts.ERROR += 1;
        if (isCodexOverviewAccountZeroQuota(account)) counts.ZERO_QUOTA += 1;
        if (isCodexOverviewAccountSubscriptionExpired(account)) {
          counts.EXPIRED += 1;
        }
      });
      return counts;
    }, [isAbnormalAccount, oauthAccounts, resolvePlanKey]);
  
    const oauthBindingTierFilterOptions = useMemo<MultiSelectFilterOption[]>(
      () =>
        buildCodexPlanFilterOptions(oauthBindingTierCounts, {
          includeValid: true,
          includeZeroQuota: true,
          includeExpired: true,
          pendingLabel: t("codex.pendingAuth.badge", "待授权"),
        chatgptPlanLabel: t("chatgptPlan.title"),
          errorLabel: t("codex.filters.authError", "授权失败"),
          zeroQuotaLabel: t("codex.filters.zeroQuota", "0% 额度"),
          expiredLabel: t("codex.filters.expired", "已过期"),
          validOption: buildValidAccountsFilterOption(
            t,
            oauthBindingTierCounts.VALID,
          ),
        }),
      [oauthBindingTierCounts, t],
    );
  
    const oauthBindingAvailableTags = useMemo(() => {
      const tagSet = new Set<string>();
      oauthAccounts.forEach((account) => {
        (account.tags || []).forEach((tag) => {
          const normalized = normalizeTag(tag);
          if (normalized) {
            tagSet.add(normalized);
          }
        });
      });
      return Array.from(tagSet).sort((a, b) => a.localeCompare(b));
    }, [normalizeTag, oauthAccounts]);
  
    const [oauthBindingFilters, setOauthBindingFilters] = useState<{
      searchQuery: string;
      filterTypes: string[];
      tagFilter: string[];
    }>({
      searchQuery: "",
      filterTypes: [],
      tagFilter: [],
    });
    useEffect(() => {
      if (!oauthBindingTargetActive) {
        setOauthBindingFilters({ searchQuery: "", filterTypes: [], tagFilter: [] });
      }
    }, [oauthBindingTargetActive]);

    const oauthBindingFilteredAccounts = useMemo(
      () =>
        filterAndSortCodexOverviewAccounts({
          accounts: oauthAccounts,
          ...oauthBindingFilters,
          groups: [],
          groupFilter: [],
          activeGroupId: null,
          resolveDisplayName: (account) =>
            resolvePresentation(account).displayName,
          compareAccounts: oauthBindingCompareAccountsBySort,
          isAbnormalAccount,
        }),
      [
        isAbnormalAccount,
        oauthAccounts,
        oauthBindingCompareAccountsBySort,
        oauthBindingFilters,
        resolvePresentation,
      ],
    );
  
    const oauthBindingPagination = usePagination({
      items: oauthBindingFilteredAccounts,
      storageKey: buildPaginationPageSizeStorageKey("CodexOAuthBinding"),
      pageSizeOptions: OAUTH_BINDING_PAGE_SIZE_OPTIONS,
      defaultPageSize: OAUTH_BINDING_PAGE_SIZE_OPTIONS[0],
    });
  
    useEffect(() => {
      if (!oauthBindingTargetActive) return;
      oauthBindingPagination.setCurrentPage(1);
    }, [
      oauthBindingAccountId,
      oauthBindingFilters,
      oauthBindingPagination.setCurrentPage,
      oauthBindingTargetActive,
      sortBy,
      sortDirection,
    ]);
  
    const activeGroup = useMemo(() => {
      if (!activeGroupId) return null;
      return codexGroups.find((group) => group.id === activeGroupId) ?? null;
    }, [activeGroupId, codexGroups]);
  
    const groupQuickAddGroup = useMemo(() => {
      if (!groupQuickAddGroupId) return null;
      return (
        codexGroups.find((group) => group.id === groupQuickAddGroupId) ?? null
      );
    }, [codexGroups, groupQuickAddGroupId]);
  
    useEffect(() => {
      if (
        activeGroupId &&
        !codexGroups.some((group) => group.id === activeGroupId)
      ) {
        setActiveGroupId(null);
      }
    }, [activeGroupId, codexGroups]);
  
    useEffect(() => {
      if (
        groupQuickAddGroupId &&
        !codexGroups.some((group) => group.id === groupQuickAddGroupId)
      ) {
        setGroupQuickAddGroupId(null);
      }
    }, [codexGroups, groupQuickAddGroupId]);
  
    useEffect(() => {
      if (
        codexAddTargetGroupId &&
        !codexGroups.some((group) => group.id === codexAddTargetGroupId)
      ) {
        setCodexAddTargetGroupId(null);
      }
    }, [codexAddTargetGroupId, codexGroups]);
  
    useEffect(() => {
      if (
        batchImportTargetGroupId &&
        !codexGroups.some((group) => group.id === batchImportTargetGroupId)
      ) {
        setBatchImportTargetGroupId(null);
      }
    }, [batchImportTargetGroupId, codexGroups]);
  
    const handleEnterGroup = useCallback(
      (groupId: string) => {
        clearGroupFilter();
        setSelected(new Set());
        setActiveGroupId(groupId);
      },
      [clearGroupFilter, setSelected],
    );
  
    const handleLeaveGroup = useCallback(() => {
      setSelected(new Set());
      setActiveGroupId(null);
    }, [setSelected]);
  
    const handleRemoveFromGroup = useCallback(async () => {
      if (!activeGroupId || selected.size === 0) return;
      try {
        await removeAccountsFromCodexGroup(activeGroupId, Array.from(selected));
        setSelected(new Set());
        await reloadCodexGroups();
      } catch (error) {
        console.error(
          "Failed to remove selected codex accounts from group:",
          error,
        );
        setMessage({
          text: t("messages.actionFailed", {
            action: t("accounts.groups.removeFromGroup"),
            error: String(error),
          }),
          tone: "error",
        });
      }
    }, [activeGroupId, reloadCodexGroups, selected, setMessage, setSelected, t]);
  
    const handleRemoveSingleFromGroup = useCallback(
      async (groupId: string, accountId: string) => {
        setRemovingGroupAccountIds((prev) => {
          const next = new Set(prev);
          next.add(accountId);
          return next;
        });
  
        try {
          await removeAccountsFromCodexGroup(groupId, [accountId]);
          if (selected.has(accountId)) {
            const nextSelected = new Set(selected);
            nextSelected.delete(accountId);
            setSelected(nextSelected);
          }
          await reloadCodexGroups();
        } catch (error) {
          console.error("Failed to remove codex account from group:", error);
          setMessage({
            text: t("messages.actionFailed", {
              action: t("accounts.groups.removeFromGroup"),
              error: String(error),
            }),
            tone: "error",
          });
        } finally {
          setRemovingGroupAccountIds((prev) => {
            const next = new Set(prev);
            next.delete(accountId);
            return next;
          });
        }
      },
      [reloadCodexGroups, selected, setMessage, setSelected, t],
    );
  
    const requestDeleteGroup = useCallback(
      (groupId: string, groupName: string) => {
        setGroupDeleteError(null);
        setGroupDeleteConfirm({
          id: groupId,
          name: groupName,
        });
      },
      [setGroupDeleteError],
    );
  
    const handleQuickAddAccountsToGroup = useCallback(
      async (groupId: string, accountIds: string[]) => {
        await setCodexGroupAccounts(groupId, accountIds);
        await reloadCodexGroups();
      },
      [reloadCodexGroups],
    );
  
    const confirmDeleteGroup = useCallback(async () => {
      if (!groupDeleteConfirm || deletingGroup) return;
  
      setDeletingGroup(true);
      setGroupDeleteError(null);
      try {
        await deleteCodexGroup(groupDeleteConfirm.id);
        await reloadCodexGroups();
        setGroupDeleteConfirm(null);
        setGroupDeleteError(null);
      } catch (error) {
        console.error("Failed to delete codex group:", error);
        setGroupDeleteError(
          t("accounts.groups.error.deleteFailed", {
            error: String(error),
          }),
        );
      } finally {
        setDeletingGroup(false);
      }
    }, [
      deletingGroup,
      groupDeleteConfirm,
      reloadCodexGroups,
      setGroupDeleteError,
      t,
    ]);
  
    const handleActivateLocalAccess = useCallback(
      async (options: {
        instanceId: string;
        launchAfterSwitch: boolean;
        saveAfterConfirmation?: () => Promise<boolean>;
      }) => {
        if (!localAccessCollection) {
          throw new Error(
            t("codex.localAccess.testUnavailable", "当前 API 服务地址不可用"),
          );
        }
        if (!localAccessCollection.enabled) {
          const confirmedEnableAndSwitch = await confirmDialog(
            t(
              "codex.localAccess.enableBeforeActivateMessage",
              "API 服务当前未启用，是否启用后继续？",
            ),
            {
              title: t(
                "codex.localAccess.enableBeforeActivateTitle",
                "服务未启用",
              ),
              kind: "warning",
              okLabel: t(
                "codex.localAccess.enableAndActivateAction",
                "启用并继续",
              ),
              cancelLabel: t("common.cancel", "取消"),
            },
          );
          if (!confirmedEnableAndSwitch) return;
        }
        if (options.saveAfterConfirmation && !await options.saveAfterConfirmation()) return;
        const nextState = await codexLocalAccessService.activateCodexLocalAccess(
          options.instanceId,
          options.launchAfterSwitch,
        );
        setLocalAccessState(nextState);
        notifyApiLaunchResult(nextState);
        if (options.instanceId === DEFAULT_CODEX_INSTANCE_ID) {
          await fetchCurrentAccount();
          setLocalAccessLaunchCurrent(true);
        }
        return nextState;
      },
      [fetchCurrentAccount, localAccessCollection, setLocalAccessLaunchCurrent, setLocalAccessState, t],
    );

    const handleExecuteLocalAccessLaunchPreview =
      useCallback(async (launchAfterSwitch: boolean, options?: CodexLaunchPreviewLaunchOptions): Promise<boolean | { projectStateDeferred: true }> => {
        const activateSelectedTarget = async (saveAfterConfirmation?: () => Promise<boolean>) => {
          // The backend only commits the binding after activation succeeds.
          // A declined enable prompt must leave the previous instance untouched.
          const state = await handleActivateLocalAccess({
            instanceId: launchPreviewInstanceId,
            launchAfterSwitch,
            saveAfterConfirmation,
          });
          if (state) {
            persistCodexLaunchPreviewLastInstanceId(
              CODEX_LAUNCH_PREVIEW_API_SERVICE_CARD_KEY,
              launchPreviewInstanceId,
            );
            void codexInstanceStore.fetchInstances();
          }
          return state;
        };
        let state;
        try {
          state = await activateSelectedTarget(options?.saveAfterConfirmation);
        } catch (error) {
          void codexInstanceStore.fetchInstances();
          if (isCodexLaunchUnconfirmed(error)) {
            notifyApiLaunchResult("unconfirmed");
            setLocalAccessLaunchPreviewOpen(false);
            void reloadLocalAccessState();
            return false;
          }
          if (
            presentWindowsOperationError({
              error,
              operation: "start_sidecar",
              summary: t(launchAfterSwitch ? "codex.apiService.useInCodex" : "codex.launchPreview.switchOnly"),
              retry: async () => {
                const next = await activateSelectedTarget();
                if (next?.terminalLaunchError) {
                  setMessage({ tone: "error", text: t("codex.localAccess.terminalLaunchFailed", { error: next.terminalLaunchError }) });
                }
              },
            })
          ) {
            setLocalAccessLaunchPreviewOpen(false);
            return true;
          }
          throw error;
        }
        if (!state) return false;
        // Only the terminal failed. Report it in the preview without retrying activation.
        if (state.terminalLaunchError) {
          throw new Error(t("codex.localAccess.terminalLaunchFailed", { error: state.terminalLaunchError }));
        }
        if (state.projectStateDeferred) return { projectStateDeferred: true };
        setLocalAccessLaunchPreviewOpen(false);
        return true;
      }, [
        codexInstanceStore,
        handleActivateLocalAccess,
        launchPreviewInstanceId,
        reloadLocalAccessState,
        setMessage,
        t,
      ]);
  
  return {
    accountIdLabel,
    activeGroup,
    codexAccountSortOptions,
    codexOverviewGroupFilterOptions,
    confirmDeleteGroup,
    groupQuickAddGroup,
    handleEnterGroup,
    handleExecuteLocalAccessLaunchPreview,
    handleLeaveGroup,
    handleQuickAddAccountsToGroup,
    handleRemoveFromGroup,
    handleRemoveSingleFromGroup,
    isAbnormalAccount,
    instanceGateways,
    instanceGatewaysError,
    instanceGatewaysLoading,
    instanceGatewaysOpen,
    closeInstanceGateways,
    openInstanceGateways,
    refreshInstanceGateways,
    stopInstanceGateway,
    restartInstanceGateway,
    accountServiceMembership,
    localAccessAccountIdSet,
    oauthBindingAvailableTags,
    oauthBindingFilteredAccounts,
    oauthBindingFilters,
    oauthBindingPagination,
    oauthBindingTierCounts,
    oauthBindingTierFilterOptions,
    setOauthBindingFilters,
    defaultPoolActions,
    healthAccounts,
    serviceEndpoints: memberAccounts,
    hasAcpMembers,
    openQuotaErrorDetail,
    overviewAccounts,
    planOverview,
    renderQuotaErrorDetailModal,
    renderQuotaErrorInline,
    requestDeleteGroup,
    resolveAccountMeta,
    resolveLocalAccessBaseUrl,
    resolvePresentation,
    resolveQuotaErrorMeta,
    resolveSingleExportBaseName,
    resolveSubscriptionPresentation,
    selectedLocalAccessAddressKind,
    shouldOfferReauthorizeAction,
    tierCounts,
    tierFilterOptions,
  };
}
