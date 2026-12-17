# 参与 CodexDock

请阅读 [README](README.md) 中的构建说明和 [CC BY-NC-SA 4.0 许可](LICENSE)。提交的修改沿用项目许可，请保留引用代码的来源及第三方许可。

- 报告问题时，写清版本、系统、复现步骤、预期和实际结果。使用模拟账号，先遮盖截图和日志中的个人信息。
- 安全问题按 [SECURITY.md](SECURITY.md) 私下反馈，勿在公开 Issue 中粘贴凭据、账号导出、配置文件或对话内容。
- 从 `main` 创建分支，每个 Pull Request 聚焦一项变更，写明实际验证过的平台和结果。
- 前端修改运行 `npm test` 和 `npm run build`。Rust 修改运行 `cargo check --locked --release --workspace --tests` 及相关测试。涉及打包脚本时运行 `npm run test:release`。
- 测试账号、网关和切号逻辑时请使用独立数据目录、模拟凭据和本地上游。开发版的账号库与正式版分开，官方客户端目录仍可能共用。
