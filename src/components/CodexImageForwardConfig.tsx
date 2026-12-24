import { resolveCodexAccountDisplayName } from "../utils/codexAccountDisplayName";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";
import { createPortal } from "react-dom";
import { ImagePlus, RefreshCw } from "lucide-react";
import { useTranslation } from "react-i18next";
import { CodexImageAccountPickerModal } from "./codex/CodexImageAccountPickerModal";
import { useCodexImageModelCatalog } from "./codex/useCodexImageModelCatalog";
import { configuredImageAccountIds } from "../utils/codexImageAccounts";
import { isCodexApiKeyAccount, type CodexAccount } from "../types/codex";
import "./CodexLocalAccessModal.css";

interface CodexImageForwardConfigParams {
  accounts: CodexAccount[];
  /** 已保存的生图转发账号 ID。 */
  accountIds?: string[];
  imageGenerationModel?: string | null;
  accountModels?: Record<string, string>;
  disabled: boolean;
  onSave: (accountIds: string[], models: Record<string, string>) => Promise<unknown> | unknown;
  /** 生图模型等附加设置，随账号选择一起放进「选择生图账号」弹框。 */
  imageModelControl?: ReactNode;
}

/** API 服务配置卡片与启动预览共用生图来源。 */
export interface CodexImageForwardConfigController {
  statusText: string;
  selectedAccounts: CodexAccount[];
  /** 错误或保存提示。 */
  feedback: ReactNode;
  /** 账号选择弹框（portal）。 */
  overlay: ReactNode;
  /**
   * 「选择生图来源」按钮；className 由调用方按所在布局传入。
   * 启动预览行与 DeepSeek 行保持一致（纯文字），配置卡片保留图标。
   */
  renderPickButton: (
    className: string,
    options?: { showIcon?: boolean },
  ) => ReactNode;
}

/** 空名单表示跟随当前 Key 的账号池，已指定但不兼容的来源不能视为跟随。 */
export function useCodexImageForwardConfig({
  accounts,
  accountIds,
  imageGenerationModel,
  accountModels,
  disabled,
  onSave,
  imageModelControl,
}: CodexImageForwardConfigParams): CodexImageForwardConfigController {
  const { t } = useTranslation();
  const [pickerOpen, setPickerOpen] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const feedbackRef = useRef<HTMLDivElement>(null);
  const savingRef = useRef(false);
  const busy = disabled || pending;
  const registry = useCodexImageModelCatalog(imageGenerationModel || undefined, undefined, undefined, undefined, Boolean(imageGenerationModel));

  const selectedIds = useMemo(() => {
    const seen = new Set<string>();
    const ids = (accountIds ?? [])
      .map((value) => value.trim())
      .filter((value) => {
        if (!value || seen.has(value)) return false;
        seen.add(value);
        return true;
      });
    return registry.ready ? configuredImageAccountIds(ids, accounts, imageGenerationModel, accountModels, registry.deleted) : ids;
  }, [accountIds, accounts, imageGenerationModel, accountModels, registry.ready, registry.deleted]);
  const followsPool = !accountIds?.length;
  const selectedAccounts = useMemo(
    () =>
      selectedIds
        .map((accountId) => accounts.find((account) => account.id === accountId))
        .filter((account): account is CodexAccount => Boolean(account)),
    [accounts, selectedIds],
  );

  useEffect(() => { setError(""); }, [imageGenerationModel]);

  useEffect(() => {
    if (!error) return;
    feedbackRef.current?.scrollIntoView({ block: "nearest" });
  }, [error]);

  const persist = useCallback(
    async (nextAccountIds: string[], models: Record<string, string>) => {
      if (savingRef.current) return;
      savingRef.current = true;
      setPending(true);
      setError("");
      setNotice("");
      try {
        await onSave(nextAccountIds, models);
        setNotice(t("codex.localAccess.saveSuccess", "API 服务集合已更新"));
        return true;
      } catch (cause) {
        const message = (cause instanceof Error ? cause.message : String(cause)).replace(/^Error:\s*/, "");
        setError(message.startsWith("codex.localAccess.") ? t(message) : message);
        return false;
      } finally {
        savingRef.current = false;
        setPending(false);
      }
    },
    [onSave, t],
  );

  const statusText = followsPool
    ? t("codex.localAccess.imageAccounts.followPool")
    : selectedIds.length === 0
      ? t("codex.localAccess.imageAccounts.sourceUnavailable")
      : selectedIds.length === 1
        ? t("codex.localAccess.imageAccounts.singleSource")
        : t("codex.localAccess.imageAccounts.selectedSources", { count: selectedIds.length });

  const overlay = pickerOpen
    ? // 账号选择弹框挂在 body 上，避免嵌在弹框遮罩层里被裁剪或随内容滚动。
      createPortal(
        <CodexImageAccountPickerModal
          accounts={accounts}
          selectedIds={accountIds ?? []}
          selectedModels={accountModels}
          imageGenerationModel={imageGenerationModel}
          allowPoolInheritance
          imageModelControl={imageModelControl}
          saving={pending}
          errorMessage={error}
          onClearError={() => setError("")}
          onCancel={() => { setPickerOpen(false); setError(""); }}
          onConfirm={(ids, models) => {
            void persist(ids, models).then((saved) => { if (saved) setPickerOpen(false); });
          }}
        />,
        document.body,
      )
    : null;

  const feedback = (
    <div ref={feedbackRef}>
      {error && !pickerOpen && (
        <small role="alert" className="codex-local-access-image-model-error">
          {error}
        </small>
      )}
      {notice && (
        <small role="status" className="codex-local-access-config-hint">
          {notice}
        </small>
      )}
    </div>
  );

  const pickButton = (
    className: string,
    options?: { showIcon?: boolean },
  ) => {
    const showIcon = options?.showIcon ?? true;
    return (
      <button
        type="button"
        className={className}
        onClick={() => { setError(""); setPickerOpen(true); }}
        disabled={busy}
      >
        {showIcon &&
          (pending ? (
            <RefreshCw size={14} className="loading-spinner" />
          ) : (
            <ImagePlus size={14} />
          ))}
        {t("codex.deepSeek.start.imageGenPick", "选择生图来源")}
      </button>
    );
  };

  return {
    statusText,
    selectedAccounts,
    feedback,
    overlay,
    renderPickButton: pickButton,
  };
}

interface Props {
  accounts: CodexAccount[];
  /** 已保存的生图转发账号 ID。 */
  accountIds?: string[];
  imageGenerationModel?: string | null;
  accountModels?: Record<string, string>;
  disabled: boolean;
  maskAccountText: (value?: string | null) => string;
  onSave: (accountIds: string[], models: Record<string, string>) => Promise<unknown> | unknown;
  /** 生图模型等附加设置，随账号选择一起放进「选择生图账号」弹框。 */
  imageModelControl?: ReactNode;
}

/** API 服务面板里的生图来源配置卡片。 */
export function CodexImageForwardConfig({
  accounts,
  accountIds,
  imageGenerationModel,
  accountModels,
  disabled,
  maskAccountText,
  onSave,
  imageModelControl,
}: Props) {
  const { t } = useTranslation();
  const controller = useCodexImageForwardConfig({
    accounts,
    accountIds,
    imageGenerationModel,
    accountModels,
    disabled,
    onSave,
    imageModelControl,
  });

  return (
    <div className="codex-local-access-config-card codex-local-access-config-card-image-forward">
      <div className="codex-local-access-config-head">
        <span className="codex-local-access-config-label">
          {t("codex.localAccess.imageAccounts.sources")}
        </span>
        <div className="codex-local-access-config-actions">
          {controller.renderPickButton("btn btn-secondary btn-sm")}
        </div>
      </div>
      <div className="codex-local-access-image-forward-status">
        {controller.statusText}
      </div>
      {controller.selectedAccounts.length > 0 && (
        <div className="codex-local-access-image-forward-tags">
          {controller.selectedAccounts.map((account) => (
            <span
              key={account.id}
              className="codex-local-access-image-forward-tag"
            >
              <span className="codex-local-access-image-forward-tag-name">
                {maskAccountText(
                  resolveCodexAccountDisplayName(account, t("common.apiKeyAccount")),
                )}
              </span>
              <span className="codex-local-access-image-forward-tag-source">
                {isCodexApiKeyAccount(account)
                  ? (account.api_provider_name || t("common.apiKeyAccount", "API Key"))
                  : "OAuth"}
              </span>
            </span>
          ))}
        </div>
      )}
      {controller.feedback}
      <small className="codex-local-access-config-hint">
        {t("codex.localAccess.imageAccounts.routingHint")}
      </small>
      {controller.overlay}
    </div>
  );
}
