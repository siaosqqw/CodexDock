---
name: codex-desk-local
description: 使用本机 CodexDock 管理已保存的 Codex 账号、额度和 API 服务成员。
---

用 `codex-desk-cli doctor --json` 检查本机桌面端是否可用。执行 `codex-desk-cli account list codex --json` 获取账号 ID，使用 `codex-desk-cli account quota codex <账号ID> --json` 读取已保存额度。用户要求实时查询时再加 `--refresh`。
使用 `codex-desk-cli account codex-status --json` 查看独立默认实例，在用户明确要求后用 `codex-desk-cli account switch codex <账号ID> --json` 切换。用 `codex-desk-cli api-service members --json` 检查服务成员。只处理用户指定的账号，勿输出凭据。
