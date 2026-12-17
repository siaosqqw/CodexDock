# 参与 CodexDock

请阅读 [构建与验证说明](docs/guide.md#开发与验证)和 [CC BY-NC-SA 4.0 许可](LICENSE)。提交的修改沿用项目许可，请保留引用代码的来源及第三方许可。

- 通过[反馈表单](https://github.com/siaosqqw/CodexDock/issues/new/choose)报告问题时，写清版本、系统、复现步骤、预期和实际结果。使用模拟账号，按[隐私说明](PRIVACY.md)检查截图和诊断信息。
- 安全问题按 [SECURITY.md](SECURITY.md) 私下反馈，勿在公开 Issue 中粘贴凭据、账号导出、配置文件或对话内容。
- 从 `main` 创建分支，每个 Pull Request 聚焦一项变更，写明实际验证过的平台和结果。
- 前端修改运行 `npm test` 和 `npm run build`。Rust 修改运行 `cargo check --locked --release --workspace --tests` 及相关测试。涉及打包脚本时运行 `npm run test:release`。
- 测试账号、网关和切号逻辑时请使用独立数据目录、模拟凭据和本地上游。开发版的账号库与正式版分开，官方客户端目录仍可能共用。

## 同步上游 Codex 变更

[上游检查](https://github.com/siaosqqw/CodexDock/actions/workflows/upstream.yml)每周一北京时间 09:23 计划运行，也可在 Actions 手动执行。任务只读取原仓正式版并列出候选文件，不会运行上游代码或自动合并。报告中的 `pending` 保留 v1.6.2 里尚未选入的候选文件，`changed` 列出之后的新变动。共用模块、翻译和许可需要单独核对。

本地安装 Git、GitHub CLI 和 Node.js 后，可运行 `node scripts/codex-upstream.cjs` 查看清单。用 `node scripts/codex-upstream.cjs --patch 路径… > /tmp/codex.patch` 导出选定文件的差异。先审查补丁，再用 `git apply --check /tmp/codex.patch` 检查是否适用。合入时保留 CodexDock 的应用标识、数据隔离和独立更新源，更新来源声明与回归测试。
