import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { CircleAlert, Search, SlidersHorizontal, X } from "lucide-react";
import { useModalFocusTrap } from "../hooks/useModalFocusTrap";
import { useModalScrollLock } from "../hooks/useModalScrollLock";
import { useEscCloseTopmost } from "../hooks/useEscClose";
import type { CodexAccount } from "../types/codex";
import type { CodexLocalAccessCollection, CodexLocalAccessCustomRoutingRule } from "../types/codexLocalAccess";
import { getCodexServicePlanFilterKey } from "../utils/chatgptPlanOverview";
import { buildCodexAccountPresentation, buildQuotaPreviewLines } from "../presentation/platformAccountPresentation";
import { buildValidAccountsFilterOption, splitValidityFilterValues } from "../utils/accountValidityFilter";
import { buildCodexPlanFilterOptions, createCodexPlanFilterCounts, incrementCodexPlanFilterCount } from "../utils/codexAccountOverview";
import { summarizeCodexQuotaPool } from "../utils/codexQuotaPool";
import { isBlockingCodexAccountQuotaError } from "../utils/codexQuotaError";
import { AccountTagFilterDropdown } from "./AccountTagFilterDropdown";
import { MultiSelectFilterDropdown, type MultiSelectFilterOption } from "./MultiSelectFilterDropdown";
import {
  CUSTOM_ROUTING_PRIORITY_MIN, CUSTOM_ROUTING_PRIORITY_MAX, CUSTOM_ROUTING_WEIGHT_MIN, CUSTOM_ROUTING_WEIGHT_MAX,
  formatQuotaPoolLabel, normalizeCustomRoutingPriority, normalizeCustomRoutingWeight,
  summarizeQuotaPoolsByPlan, type CustomRoutingDraftRule,
} from "./codex/codexLocalAccessModalModel";
import "./GroupAccountPickerModal.css";
import "./CodexLocalAccessModal.css";

const normalizeTag = (value: string) => value.trim().toLowerCase();

export const renderQuotaPreview = (
  presentation: ReturnType<typeof buildCodexAccountPresentation>,
  limit = 2,
) => {
  const quotaLines = buildQuotaPreviewLines(presentation.quotaItems, limit);
  if (quotaLines.length === 0) {
    return null;
  }

  return (
    <div className="codex-local-access-quota-line">
      {quotaLines.map((line) => (
        <span
          key={line.key}
          className={`codex-local-access-quota-chip ${line.quotaClass}`}
          title={line.title}
        >
          <span className="codex-local-access-quota-dot" />
          <span>{line.text}</span>
        </span>
      ))}
    </div>
  );
};

interface Props {
  accounts: CodexAccount[];
  collection: CodexLocalAccessCollection;
  maskAccountText: (value: string) => string;
  initialDraft?: Record<string, CustomRoutingDraftRule>;
  saving: boolean;
  onClose: () => void;
  onSave: (rules: CodexLocalAccessCustomRoutingRule[]) => Promise<unknown>;
}

export function CodexCustomRoutingDialog({ accounts, collection, maskAccountText, initialDraft, saving, onClose, onSave }: Props) {
  const { t } = useTranslation();
  const dialog = useRef<HTMLDivElement>(null);
  const closeCustomRoutingDialog = () => { if (!saving) onClose(); };
  useModalFocusTrap(dialog, true);
  useModalScrollLock(true);
  useEscCloseTopmost(true, closeCustomRoutingDialog, dialog);
  const weeklyLabel = t("codex.localAccess.quotaPool.weeklyShort", "周");
  const customRoutingSelectAllRef = useRef<HTMLInputElement | null>(null);
  const [customRoutingDraft, setCustomRoutingDraft] = useState<Record<string, CustomRoutingDraftRule>>(initialDraft ?? {});
  const customRoutingRuleByAccountId = useMemo(() => new Map(collection.customRoutingRules.map(rule => [rule.accountId, rule])),
    [collection.customRoutingRules]);
  const customRoutingAccounts = useMemo(() => {
    const byId = new Map(accounts.map(account => [account.id, account]));
    return collection.accountIds.flatMap(id => byId.get(id) ?? []);
  }, [accounts, collection.accountIds]);
  const [customRoutingQuery, setCustomRoutingQuery] = useState("");
  const [customRoutingFilterTypes, setCustomRoutingFilterTypes] = useState<
    string[]
  >([]);
  const [customRoutingTagFilter, setCustomRoutingTagFilter] = useState<
    string[]
  >([]);
  const [customRoutingError, setCustomRoutingError] = useState("");
  const [customRoutingSelected, setCustomRoutingSelected] = useState<
    Set<string>
  >(new Set());
  const [customRoutingBulkPriority, setCustomRoutingBulkPriority] =
    useState("10");
  const [customRoutingBulkWeight, setCustomRoutingBulkWeight] = useState("1");
  const customRoutingAvailableTags = useMemo(() => {
    const next = new Set<string>();
    customRoutingAccounts.forEach((account) => {
      (account.tags || []).forEach((tag) => {
        const trimmed = tag.trim();
        if (trimmed) next.add(trimmed);
      });
    });
    return Array.from(next).sort((left, right) => left.localeCompare(right));
  }, [customRoutingAccounts]);

  const customRoutingQuotaPoolSummary = useMemo(
    () => summarizeCodexQuotaPool(customRoutingAccounts),
    [customRoutingAccounts],
  );

  const customRoutingTierCounts = useMemo(() => {
    const counts = createCodexPlanFilterCounts(customRoutingAccounts.length);
    customRoutingAccounts.forEach((account) => {
      if (!isBlockingCodexAccountQuotaError(account)) {
        counts.VALID += 1;
      }
      const tier = getCodexServicePlanFilterKey(account);
      incrementCodexPlanFilterCount(counts, tier);
      if (isBlockingCodexAccountQuotaError(account)) {
        counts.ERROR += 1;
      }
    });
    return counts;
  }, [customRoutingAccounts]);

  const customRoutingQuotaPoolByPlan = useMemo(() => {
    return summarizeQuotaPoolsByPlan(customRoutingAccounts);
  }, [customRoutingAccounts]);

  const customRoutingAllTierFilterLabel = useMemo(
    () =>
      formatQuotaPoolLabel(
        t("common.shared.filter.all", { count: customRoutingTierCounts.all }),
        customRoutingQuotaPoolSummary.all,
        weeklyLabel,
      ),
    [
      customRoutingQuotaPoolSummary.all,
      customRoutingTierCounts.all,
      weeklyLabel,
      t,
    ],
  );

  const customRoutingTierFilterOptions = useMemo<MultiSelectFilterOption[]>(
    () =>
      buildCodexPlanFilterOptions(customRoutingTierCounts, {
        includeValid: true,
        pendingLabel: t("codex.pendingAuth.badge", "待授权"),
        chatgptPlanLabel: t("chatgptPlan.title"),
        validOption: buildValidAccountsFilterOption(
          t,
          customRoutingTierCounts.VALID,
        ),
      }).map((option) => {
        const pool = customRoutingQuotaPoolByPlan[option.value];
        if (!pool) return option;
        return {
          ...option,
          label: formatQuotaPoolLabel(
            option.label,
            pool,
            weeklyLabel,
          ),
        };
      }),
    [
      customRoutingQuotaPoolByPlan,
      customRoutingTierCounts,
      weeklyLabel,
      t,
    ],
  );

  const visibleCustomRoutingAccounts = useMemo(() => {
    const normalizedQuery = customRoutingQuery.trim().toLowerCase();
    const selectedTags = new Set(customRoutingTagFilter.map(normalizeTag));
    const { requireValidAccounts, selectedTypes } = splitValidityFilterValues(
      customRoutingFilterTypes,
    );

    return customRoutingAccounts.filter((account) => {
      const presentation = buildCodexAccountPresentation(account, t);
      const matchesQuery =
        !normalizedQuery ||
        presentation.displayName.toLowerCase().includes(normalizedQuery) ||
        account.id.toLowerCase().includes(normalizedQuery) ||
        presentation.planLabel.toLowerCase().includes(normalizedQuery);
      if (!matchesQuery) return false;

      if (selectedTags.size > 0) {
        const accountTags = (account.tags || []).map(normalizeTag);
        if (!accountTags.some((tag) => selectedTags.has(tag))) {
          return false;
        }
      }

      if (
        requireValidAccounts &&
        isBlockingCodexAccountQuotaError(account)
      ) {
        return false;
      }

      if (selectedTypes.size > 0) {
        const planKey = getCodexServicePlanFilterKey(account);
        const matchesType = Array.from(selectedTypes).some((type) => {
          if (type === "ERROR") {
            return isBlockingCodexAccountQuotaError(account);
          }
          return type === planKey;
        });
        if (!matchesType) {
          return false;
        }
      }

      return true;
    });
  }, [
    customRoutingAccounts,
    customRoutingFilterTypes,
    customRoutingQuery,
    customRoutingTagFilter,
    t,
  ]);

  const selectedVisibleCustomRoutingCount = useMemo(
    () =>
      visibleCustomRoutingAccounts.filter((account) =>
        customRoutingSelected.has(account.id),
      ).length,
    [customRoutingSelected, visibleCustomRoutingAccounts],
  );
  const allVisibleCustomRoutingSelected =
    visibleCustomRoutingAccounts.length > 0 &&
    selectedVisibleCustomRoutingCount === visibleCustomRoutingAccounts.length;

  useEffect(() => {
    if (!customRoutingSelectAllRef.current) return;
    customRoutingSelectAllRef.current.indeterminate =
      selectedVisibleCustomRoutingCount > 0 && !allVisibleCustomRoutingSelected;
  }, [allVisibleCustomRoutingSelected, selectedVisibleCustomRoutingCount]);

  const toggleCustomRoutingSelect = (accountId: string) => {
    if (saving) return;
    setCustomRoutingSelected((prev) => {
      const next = new Set(prev);
      if (next.has(accountId)) {
        next.delete(accountId);
      } else {
        next.add(accountId);
      }
      return next;
    });
  };

  const toggleCustomRoutingSelectAllVisible = () => {
    if (saving || visibleCustomRoutingAccounts.length === 0) return;
    setCustomRoutingSelected((prev) => {
      const next = new Set(prev);
      if (allVisibleCustomRoutingSelected) {
        visibleCustomRoutingAccounts.forEach((account) =>
          next.delete(account.id),
        );
      } else {
        visibleCustomRoutingAccounts.forEach((account) => next.add(account.id));
      }
      return next;
    });
  };

  const updateCustomRoutingRule = (
    accountId: string,
    field: "priority" | "weight",
    rawValue: string,
  ) => {
    const parsed = Number.parseInt(rawValue, 10);
    setCustomRoutingDraft((prev) => {
      const current = prev[accountId] ?? customRoutingRuleByAccountId.get(accountId) ?? {
        priority: CUSTOM_ROUTING_PRIORITY_MIN,
        weight: CUSTOM_ROUTING_WEIGHT_MIN,
        isBackup: false,
        isPreferred: false,
      };
      return {
        ...prev,
        [accountId]: {
          ...current,
          [field]:
            field === "priority"
              ? normalizeCustomRoutingPriority(parsed)
              : normalizeCustomRoutingWeight(parsed),
        },
      };
    });
  };

  const applyCustomRoutingBatch = () => {
    if (saving || selectedVisibleCustomRoutingCount === 0) return;
    const priority = normalizeCustomRoutingPriority(
      Number.parseInt(customRoutingBulkPriority, 10),
    );
    const weight = normalizeCustomRoutingWeight(
      Number.parseInt(customRoutingBulkWeight, 10),
    );
    setCustomRoutingBulkPriority(String(priority));
    setCustomRoutingBulkWeight(String(weight));
    setCustomRoutingDraft((prev) => {
      const next = { ...prev };
      visibleCustomRoutingAccounts.forEach(({ id: accountId }) => {
        if (!customRoutingSelected.has(accountId)) return;
        next[accountId] = {
          priority,
          weight,
          isBackup:
            next[accountId]?.isBackup ??
            customRoutingRuleByAccountId.get(accountId)?.isBackup ??
            false,
          isPreferred:
            next[accountId]?.isPreferred ??
            customRoutingRuleByAccountId.get(accountId)?.isPreferred ??
            false,
        };
      });
      return next;
    });
  };

  const resetCustomRoutingDraft = () => {
    setCustomRoutingDraft(previous => {
      const next = { ...previous };
      for (const { id } of visibleCustomRoutingAccounts) {
        const rule = previous[id] ?? customRoutingRuleByAccountId.get(id);
        next[id] = {
          priority: CUSTOM_ROUTING_PRIORITY_MIN,
          weight: CUSTOM_ROUTING_WEIGHT_MIN,
          isBackup: rule?.isBackup ?? false,
          isPreferred: rule?.isPreferred ?? false,
        };
      }
      return next;
    });
    setCustomRoutingSelected(new Set());
  };

  const handleSaveCustomRouting = async () => {
    setCustomRoutingError("");
    try {
      await onSave(collection.accountIds.map(accountId => {
        const rule = customRoutingDraft[accountId] ?? customRoutingRuleByAccountId.get(accountId);
        return {
          accountId,
          priority: rule?.priority ?? CUSTOM_ROUTING_PRIORITY_MIN,
          weight: rule?.weight ?? CUSTOM_ROUTING_WEIGHT_MIN,
          isBackup: rule?.isBackup ?? false,
          isPreferred: rule?.isPreferred ?? false,
        };
      }));
      onClose();
    } catch (err) {
      setCustomRoutingError(err instanceof Error ? err.message : String(err));
    }
  };
  return (
    <div className="modal-overlay codex-local-access-custom-routing-overlay">
      <div
        className="modal codex-local-access-custom-routing-dialog"
        ref={dialog} tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-labelledby="codex-local-access-custom-routing-title"
        onClick={(event) => event.stopPropagation()}
      >
        <div className="modal-header codex-local-access-custom-routing-header">
          <div>
            <h3 id="codex-local-access-custom-routing-title">
              <SlidersHorizontal size={18} />
              <span>
                {t("codex.localAccess.customRoutingTitle", "自定义调度")}
              </span>
            </h3>
            <p>
              {t(
                "codex.localAccess.customRoutingDesc",
                "设置账号的优先级和权重，控制账号选择顺序与负载分配。",
              )}
            </p>
          </div>
          <button
            className="modal-close codex-local-access-custom-routing-close"
            onClick={closeCustomRoutingDialog}
            disabled={saving}
            aria-label={t("common.close")}
          >
            <X size={18} />
          </button>
        </div>

        <div className="modal-body codex-local-access-custom-routing-body">
          {customRoutingError && (
            <div
              className="codex-local-access-inline-error"
              aria-live="assertive"
            >
              <CircleAlert size={14} />
              <span>{customRoutingError}</span>
            </div>
          )}

          <div className="codex-local-access-custom-routing-guide">
            <div className="codex-local-access-custom-routing-guide-card">
              <strong>
                {t(
                  "codex.localAccess.customRoutingPriorityTitle",
                  "优先级",
                )}
              </strong>
              <span>
                {t(
                  "codex.localAccess.customRoutingPriorityDesc",
                  "数值越高越先被选中；高优先级账号不可用时，才会继续尝试低优先级账号。",
                )}
              </span>
            </div>
            <div className="codex-local-access-custom-routing-guide-card">
              <strong>
                {t("codex.localAccess.customRoutingWeightTitle", "权重")}
              </strong>
              <span>
                {t(
                  "codex.localAccess.customRoutingWeightDesc",
                  "相同优先级内用于负载均衡；权重越高，分到的请求越多。",
                )}
              </span>
            </div>
          </div>

          <div className="codex-local-access-custom-routing-toolbar">
            <div className="group-account-search codex-local-access-custom-routing-search">
              <Search size={16} className="group-account-search-icon" />
              <input
                type="text"
                value={customRoutingQuery}
                onChange={(event) =>
                  setCustomRoutingQuery(event.target.value)
                }
                placeholder={t(
                  "codex.localAccess.customRoutingSearch",
                  "搜索邮箱、订阅或账号 ID",
                )}
              />
            </div>
            <div className="group-account-picker-filters codex-local-access-custom-routing-filters">
              <MultiSelectFilterDropdown
                options={customRoutingTierFilterOptions}
                selectedValues={customRoutingFilterTypes}
                allLabel={customRoutingAllTierFilterLabel}
                filterLabel={t("common.shared.filterLabel", "筛选")}
                clearLabel={t("accounts.clearFilter", "清空筛选")}
                emptyLabel={t("common.none", "暂无")}
                ariaLabel={t("common.shared.filterLabel", "筛选")}
                onToggleValue={(value) =>
                  setCustomRoutingFilterTypes((prev) =>
                    prev.includes(value)
                      ? prev.filter((item) => item !== value)
                      : [...prev, value],
                  )
                }
                onClear={() => setCustomRoutingFilterTypes([])}
              />
              <AccountTagFilterDropdown
                availableTags={customRoutingAvailableTags}
                selectedTags={customRoutingTagFilter}
                onToggleTag={(value) =>
                  setCustomRoutingTagFilter((prev) =>
                    prev.includes(value)
                      ? prev.filter((item) => item !== value)
                      : [...prev, value],
                  )
                }
                onClear={() => setCustomRoutingTagFilter([])}
              />
            </div>
            <div className="codex-local-access-custom-routing-bulk">
              <span className="codex-local-access-custom-routing-selected-count">
                {t("codex.localAccess.customRoutingSelected", {
                  count: selectedVisibleCustomRoutingCount,
                  defaultValue: "已选 {{count}}",
                })}
              </span>
              <label>
                <span>
                  {t(
                    "codex.localAccess.customRoutingPriorityShort",
                    "优先级",
                  )}
                </span>
                <input
                  type="number"
                  min={CUSTOM_ROUTING_PRIORITY_MIN}
                  max={CUSTOM_ROUTING_PRIORITY_MAX}
                  value={customRoutingBulkPriority}
                  onChange={(event) =>
                    setCustomRoutingBulkPriority(event.target.value)
                  }
                  disabled={saving}
                />
              </label>
              <label>
                <span>
                  {t("codex.localAccess.customRoutingWeightShort", "权重")}
                </span>
                <input
                  type="number"
                  min={CUSTOM_ROUTING_WEIGHT_MIN}
                  max={CUSTOM_ROUTING_WEIGHT_MAX}
                  value={customRoutingBulkWeight}
                  onChange={(event) =>
                    setCustomRoutingBulkWeight(event.target.value)
                  }
                  disabled={saving}
                />
              </label>
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={applyCustomRoutingBatch}
                disabled={saving || selectedVisibleCustomRoutingCount === 0}
              >
                {t(
                  "codex.localAccess.customRoutingApplyBatch",
                  "应用到已选",
                )}
              </button>
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={resetCustomRoutingDraft}
                disabled={saving || !visibleCustomRoutingAccounts.length}
              >
                重置筛选结果
              </button>
            </div>
          </div>

          <div className="codex-local-access-custom-routing-list-shell">
            <div className="codex-local-access-custom-routing-row codex-local-access-custom-routing-row-head">
              <input
                ref={customRoutingSelectAllRef}
                type="checkbox"
                checked={allVisibleCustomRoutingSelected}
                onChange={toggleCustomRoutingSelectAllVisible}
                disabled={
                  saving || visibleCustomRoutingAccounts.length === 0
                }
                aria-label={t("common.selectAll", "全选")}
              />
              <span>
                {t("codex.localAccess.customRoutingAccountColumn", "账号")}
              </span>
              <span>
                {t("codex.localAccess.customRoutingQuotaColumn", "额度")}
              </span>
              <span>
                {t(
                  "codex.localAccess.customRoutingPriorityShort",
                  "优先级",
                )}
              </span>
              <span>
                {t("codex.localAccess.customRoutingWeightShort", "权重")}
              </span>
            </div>

            <div className="codex-local-access-custom-routing-list">
              {customRoutingAccounts.length === 0 ? (
                <div className="group-account-empty">
                  {t(
                    "codex.localAccess.customRoutingEmpty",
                    "当前 API 服务集合没有可配置的账号",
                  )}
                </div>
              ) : visibleCustomRoutingAccounts.length === 0 ? (
                <div className="group-account-empty">
                  {t("common.shared.noMatch.title", "没有匹配的账号")}
                </div>
              ) : (
                visibleCustomRoutingAccounts.map((account) => {
                  const presentation = buildCodexAccountPresentation(
                    account,
                    t,
                  );
                  const draftRule = customRoutingDraft[account.id] ?? customRoutingRuleByAccountId.get(account.id) ?? {
                    priority: CUSTOM_ROUTING_PRIORITY_MIN,
                    weight: CUSTOM_ROUTING_WEIGHT_MIN,
                    isBackup: false,
                    isPreferred: false,
                  };
                  const checked = customRoutingSelected.has(account.id);

                  return (
                    <div
                      key={account.id}
                      className={`codex-local-access-custom-routing-row${
                        checked ? " is-selected" : ""
                      }`}
                    >
                      <input
                        type="checkbox"
                        checked={checked}
                        onChange={() =>
                          toggleCustomRoutingSelect(account.id)
                        }
                        disabled={saving}
                      />
                      <div className="codex-local-access-custom-routing-account">
                        <span
                          className="group-account-email"
                          title={maskAccountText(presentation.displayName)}
                        >
                          {maskAccountText(presentation.displayName)}
                        </span>
                        <span
                          className={`tier-badge ${presentation.planClass}`}
                        >
                          {presentation.planLabel}
                        </span>
                        {(draftRule.isBackup || draftRule.isPreferred) && (
                          <span
                            className="codex-local-access-custom-routing-usage-priority-badge"
                            title={t(
                              "codex.localAccess.memberPriorityDesc",
                              "最高优先使用，正常按当前规则调度，最低仅在其他账号不可用时使用。",
                            )}
                          >
                            {t(
                              draftRule.isPreferred
                                ? "codex.localAccess.memberPriorityHighest"
                                : "codex.localAccess.memberPriorityLowest",
                              draftRule.isPreferred ? "最高" : "最低",
                            )}
                          </span>
                        )}
                      </div>
                      <div className="codex-local-access-custom-routing-quota">
                        {renderQuotaPreview(presentation, 2) ?? (
                          <span className="codex-local-access-custom-routing-muted">
                            {t("common.none", "暂无")}
                          </span>
                        )}
                      </div>
                      <label className="codex-local-access-custom-routing-number-field is-priority">
                        <span>
                          {t(
                            "codex.localAccess.customRoutingPriorityShort",
                            "优先级",
                          )}
                        </span>
                        <input
                          className="codex-local-access-custom-routing-number"
                          type="number"
                          min={CUSTOM_ROUTING_PRIORITY_MIN}
                          max={CUSTOM_ROUTING_PRIORITY_MAX}
                          value={draftRule.priority}
                          onChange={(event) =>
                            updateCustomRoutingRule(
                              account.id,
                              "priority",
                              event.target.value,
                            )
                          }
                          disabled={saving}
                          aria-label={t(
                            "codex.localAccess.customRoutingPriorityShort",
                            "优先级",
                          )}
                        />
                      </label>
                      <label className="codex-local-access-custom-routing-number-field is-weight">
                        <span>
                          {t(
                            "codex.localAccess.customRoutingWeightShort",
                            "权重",
                          )}
                        </span>
                        <input
                          className="codex-local-access-custom-routing-number"
                          type="number"
                          min={CUSTOM_ROUTING_WEIGHT_MIN}
                          max={CUSTOM_ROUTING_WEIGHT_MAX}
                          value={draftRule.weight}
                          onChange={(event) =>
                            updateCustomRoutingRule(
                              account.id,
                              "weight",
                              event.target.value,
                            )
                          }
                          disabled={saving}
                          aria-label={t(
                            "codex.localAccess.customRoutingWeightShort",
                            "权重",
                          )}
                        />
                      </label>
                    </div>
                  );
                })
              )}
            </div>
          </div>
        </div>

        <div className="modal-footer codex-local-access-custom-routing-footer">
          <button
            className="btn btn-secondary"
            onClick={closeCustomRoutingDialog}
            disabled={saving}
          >
            {t("common.cancel")}
          </button>
          <button
            className="btn btn-primary"
            onClick={() => void handleSaveCustomRouting()}
            disabled={saving || customRoutingAccounts.length === 0}
          >
            {saving
              ? t("common.saving")
              : t("codex.localAccess.customRoutingSave", "保存自定义调度")}
          </button>
        </div>
      </div>
    </div>
  );
}
