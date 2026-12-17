import { useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { confirm as confirmDialog } from "@tauri-apps/plugin-dialog";
import { Plug, RefreshCw, Undo2 } from "lucide-react";
import { CodexDesktopEvidence } from "./CodexLiveRequests";

export interface OfficialAccessStatus {
  takeover: boolean;
  connected: boolean;
  canRestore: boolean;
  needsUpdate: boolean;
}

interface CodexOfficialAccessProps {
  running: boolean | undefined;
  port: number | undefined;
  websocketEnabled: boolean;
  selectedKeyId?: string;
  keyUpdatedAt?: number;
  connectDisabled: boolean;
  switching: boolean;
  saving: boolean;
  setSaving: (value: boolean) => void;
  onRestored: () => Promise<void>;
}

const newChatHint = "请在官方 Codex 原窗口新建对话，未生效再重启客户端。已有对话不会自动切换。";

const restartHint = "请手动重启本机官方 Codex，让恢复的配置和登录生效。";

export function CodexOfficialAccess({
  running, port, websocketEnabled, selectedKeyId, keyUpdatedAt, connectDisabled, switching, saving, setSaving, onRestored,
}: CodexOfficialAccessProps) {
  const [status, setStatus] = useState<OfficialAccessStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [restoreHint, setRestoreHint] = useState<string | null>(null);
  const [connectedAt, setConnectedAt] = useState<number | null>(null);
  const readId = useRef(0);

  const readStatus = async () => {
    const id = ++readId.current;
    setError(null);
    setStatus(null);
    try {
      const next = await invoke<OfficialAccessStatus>("desk_official_codex_status");
      if (id === readId.current) setStatus(next);
    } catch (cause) {
      if (id === readId.current) setError(String(cause).replace(/^Error:\s*/, ""));
    }
  };

  useEffect(() => {
    if (switching) {
      setRestoreHint(null);
      return;
    }
    void readStatus();
    return () => { readId.current++; };
  }, [running, port, websocketEnabled, selectedKeyId, keyUpdatedAt, switching]);

  const connectLabel = status?.needsUpdate && !status.takeover ? "更新接入" : "接入本机官方 Codex";
  const changeAccess = async (action: "connect" | "restore") => {
    const restore = action === "restore";
    const restoreTakeover = restore && status?.takeover;
    setSaving(true);
    try {
      const confirmed = await confirmDialog(restoreTakeover ? [
        "将恢复默认实例切换到 API 服务前的配置和登录。共用该配置的 Codex CLI 也会受到影响。",
        restartHint,
      ].join("\n\n") : [
        restore
          ? "将在官方 Codex 默认目录的 config.toml 中恢复接入前的服务商配置。"
          : "将修改官方 Codex 默认目录的 config.toml，让本机官方 Codex 使用 CodexDock 的 API 服务。请保持该服务运行。",
        "通常使用 ~/.codex/config.toml，指定了 CODEX_HOME 时使用对应目录。这也会影响共用该配置的 Codex CLI 后续对话。原有登录和会话会保留。",
        "CodexDock 不会自动重启客户端。" + newChatHint,
      ].join("\n\n"), {
        title: restore ? "恢复官方 Codex 配置" : connectLabel,
        kind: "warning",
        okLabel: restore ? "恢复" : connectLabel,
        cancelLabel: "取消",
      });
      if (!confirmed) return;
      setError(null);
      const next = await invoke<OfficialAccessStatus>(
        restore ? "desk_restore_official_codex" : "desk_connect_official_codex",
      );
      readId.current++;
      setConnectedAt(restore ? null : Date.now());
      setStatus(next);
      setRestoreHint(restore ? (restoreTakeover ? restartHint : newChatHint) : null);
      if (restore) await onRestored();
    } catch (cause) {
      setError(String(cause).replace(/^Error:\s*/, ""));
    } finally {
      setSaving(false);
    }
  };

  const configured = status?.takeover || (status?.connected && !status.needsUpdate);
  const noKey = running && !selectedKeyId;
  const statusLabel = !status ? (error ? "读取失败" : "读取中")
    : noKey ? "密钥未启用" : status.takeover ? "已切换到 API 服务"
    : status.needsUpdate ? "需更新" : configured ? "已配置" : restoreHint ? "已恢复" : "未接入";
  const hint = () => {
    if (!status) return null;
    if (restoreHint && !status.canRestore && !configured) return restoreHint;
    if (running === undefined) return "尚未获取 API 服务状态，请在上方重新读取。";
    if (!running) return configured
      ? "API 服务未运行。请启动服务或恢复原配置。"
      : "请先启用 API 服务，待服务运行后再接入。";
    if (noKey) return "没有可用的客户端 Key，请先在 API 服务中启用密钥。";
    if (status.takeover) return "默认实例已配置为使用 API 服务。恢复后请手动重启客户端。";
    if (status.needsUpdate) return "当前配置与 API 服务不一致，请更新接入或恢复原配置。";
    if (configured) return newChatHint;
    return "保留原窗口和登录。接入后，请在官方 Codex 原窗口新建对话。";
  };

  return (
    <section className="codex-api-service-panel codex-official-access" aria-label="本机官方 Codex">
      <div className="codex-official-access-copy" role="status">
        <div className="codex-api-service-title-line">
          <h2>本机官方 Codex</h2>
          <span className="codex-api-service-current-tag">{statusLabel}</span>
        </div>
        {status && <p className="codex-api-service-panel-desc">{hint()}</p>}
      </div>
      <div className="codex-api-service-head-actions">
        {error && (
          <button type="button" className="btn btn-secondary btn-sm" disabled={saving}
            onClick={() => void readStatus()}>
            <RefreshCw size={14} />重新读取
          </button>
        )}
        <button type="button" className="btn btn-primary btn-sm"
          disabled={!status || configured || saving || !running || noKey || connectDisabled}
          onClick={() => void changeAccess("connect")}>
          <Plug size={14} />{connectLabel}
        </button>
        <button type="button" className="btn btn-secondary btn-sm" disabled={saving || switching || !status?.canRestore}
          onClick={() => void changeAccess("restore")}>
          <Undo2 size={14} />恢复
        </button>
      </div>
      {running && configured && selectedKeyId && !switching && (
        <CodexDesktopEvidence key={selectedKeyId} keyId={selectedKeyId} connectedAt={connectedAt} />
      )}
      {error && (
        <div className="codex-api-service-message error" role="alert"><span>{error}</span></div>
      )}
    </section>
  );
}
