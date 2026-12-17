# CodexDock 隐私说明

[English](#privacy-notice) · [使用手册](docs/guide.md) · [私下报告安全问题](SECURITY.md)

## 本机保存什么

- 正式版默认使用 `~/.codex_desk`，开发版使用 `~/.codex_desk_dev`。已迁移或通过 `CODEX_DESK_DATA_DIR` 指定的库可能位于其他位置，请在「设置 → 通用与数据」核对。官方实例通常使用 `~/.codex` 或 `CODEX_HOME` 指向的目录。多开实例可以使用独立目录。
- 账号资料包括邮箱、分组、授权、额度和实例绑定。账号详情文件保存时使用 AES-256-GCM 加密，密钥也存放在本机数据目录。索引和摘要保留明文，旧版明文详情需重新保存后才加密。请将整个目录视为敏感数据。
- API 服务会保存路由、用量、耗时、失败原因和诊断信息，可能涉及客户端标识、IP 地址或项目路径。会话文件可能包含对话、代码和工具输出。接入或切换官方客户端会按所选操作修改相应实例的配置或登录，请先保存工作。
- 「设置 → 网络与命令行 → 记录请求正文」默认关闭。开启后，本机会保存有限长度的客户端和上游请求快照。认证字段会脱敏，正文中的密钥、源码或个人信息仍可能保留。关闭后停止新增，可点「清除已存正文」删除已有快照并保留统计和尝试记录。

## 何时联网

| 操作 | 接收方和数据 |
| --- | --- |
| 登录、刷新和自动化 | 相应服务商收到认证或额度查询所需的信息。启用定时刷新、唤醒或额外模型能力后，应用可能在后台发出请求并消耗额度。 |
| 调用 API 服务 | 请求会按所选账号、模型与代理配置转发给相应上游，可能包含提示词、历史、附件、代码和工具结果。启用切换时，安全重试可使用当前客户端 Key 允许的其他账号。 |
| 检查更新 | 应用从本仓库的 GitHub Releases 获取更新清单。请求路径可能包含平台、架构和安装格式。GitHub 及下载服务可看到 IP 等常规网络信息，检查无需提交 Codex 凭据、账号列表或会话。确认下载后才会获取更新包并验证签名。 |
| 远程导入、SSH 和 WebDAV | 按操作访问指定链接或主机。切号同步可能将登录凭据写入所选 SSH 主机。启用 WebDAV 后，所选备份会上传到配置的服务器。请核对目标和备份范围。 |

「设置 → 网络与命令行 → 允许后台联网」默认关闭，控制模型目录更新、额度恢复检查和启动时检查更新等功能。手动登录、刷新、检查更新、API 转发及其他已启用的网络任务仍可能联网。各服务商按其自身政策处理收到的数据。

API 服务默认仅监听 `127.0.0.1`。开启局域网访问会扩大可连接范围，请只在可信网络启用并限制 Key 权限。管理用 WebSocket 和网页额度报表在本机提供服务。请勿公开客户端 Key 或带令牌的报表链接。

## 保留与清理

请求诊断明细按 7 天、2,000 条和正文合计 32 MiB 的限制清理。该规则只适用于这类诊断明细。账号、会话、用量历史、其他日志和备份有各自的存储位置与清理方式。

定期备份文件未加密，可能包含登录凭据和供应商密钥。数据库快照也包含敏感资料，勾选会话后还会保存对话。移除账号、清空回收站或卸载应用后，请单独检查实例目录、导出文件、旧库、本机和远程备份。若要撤销授权，请在对应服务商处撤销或轮换凭据。

公开反馈请使用模拟数据和脱敏诊断。发现凭据泄露时，请立即撤销相关凭据并[私下报告](SECURITY.md)。

---

## Privacy notice

### Local storage

- The release build defaults to `~/.codex_desk` and development builds to `~/.codex_desk_dev`. Check **设置 → 通用与数据** for the active folder after migration or when using `CODEX_DESK_DATA_DIR`. The official instance normally uses `~/.codex` or `CODEX_HOME`. Other instances can have separate folders.
- Records may include email addresses, groups, credentials, quotas, and instance bindings. Account detail files use AES-256-GCM on save. The key lives in the local data directory. Indexes and summaries remain readable, and legacy plaintext details are encrypted on a subsequent save. Protect the entire directory.
- Gateway records include routes, usage, timings, failures, and diagnostics. They may include client identifiers, IP addresses, or project paths. Session files can contain conversations, code, and tool output. Connecting or switching the official client can change the selected instance's configuration or login.
- Request body logging is off by default. Under **设置 → 网络与命令行 → 记录请求正文**, you can enable truncated client and upstream request snapshots. Authentication fields are redacted, but secrets and personal data in free text can remain. Disable logging to stop new captures. **清除已存正文** removes saved bodies while preserving statistics and attempt history.

### Network activity

| Action | Destination and data |
| --- | --- |
| Sign-in, refresh, and automation | Providers receive the data needed for authentication and quota queries. Scheduled refresh, wake-up tasks, and optional model features can make background requests and consume quota. |
| Gateway requests | The configured route and proxy determine which upstream receives prompts, history, attachments, code, and tool results. Safe retries can use other accounts authorized for the current client key. |
| Update checks | The app requests manifests from this repository's GitHub Releases. The URL can identify your platform, architecture, and package format. GitHub and its download services receive normal network metadata such as your IP. Checks require no Codex credentials, account list, or sessions. Downloads require confirmation and undergo signature verification. |
| Remote imports, SSH, and WebDAV | The app contacts URLs or hosts you select. SSH sync may write login credentials to the selected host. Enabled WebDAV backups upload the selected data to your server. Review destinations and scope. |

**设置 → 网络与命令行 → 允许后台联网** is off by default. It controls tasks such as model catalog refreshes, quota recovery checks, and update checks at startup. Manual actions, gateway requests, and separately enabled network tasks may still connect. Providers handle received data under their own policies.

The gateway listens on `127.0.0.1` by default. Limit LAN mode to trusted networks and restrict client keys. The management WebSocket and quota report run locally. Keep keys and report URLs containing tokens private.

### Retention and removal

Request diagnostics are pruned using limits of seven days, 2,000 rows, and 32 MiB of stored bodies. Accounts, sessions, usage history, other logs, and backups have separate storage and cleanup controls.

Scheduled backup files are unencrypted and may contain login credentials and provider keys. Database snapshots contain sensitive data and include conversations when selected. After removing accounts, emptying trash, or uninstalling, check instance folders, exports, previous libraries, and local and remote backups separately. Revoke access directly with the provider.

Share only simulated data and reviewed, redacted diagnostics in public reports. If credentials leak, revoke them promptly and [report the issue privately](SECURITY.md).
