# 发布 CodexDock

发布配置见 [CodexDock Release](../../.github/workflows/release.yml)。上游工作流保存在 `fixtures/`，只用于测试。当前流程只向 `siaosqqw/CodexDock` 发布。

## 准备

1. 在 `package.json` 更新版本，运行 `npm install --package-lock-only --ignore-scripts` 和 `npm run sync-version`。同步 `Cargo.lock` 中桌面应用的版本。
2. 在中英文更新日志的 CodexDock 区域添加同版本的 `## [版本] - 日期` 小节。保留末尾的 Cockpit Tools 历史分隔标题。
3. 执行 `npm test`、`npm run test:release` 和 `npm run build`。确认推送至 `main` 的提交包含版本文件与测试结果对应的全部代码。
4. 更新签名需预先在 GitHub Actions secrets 中配置 `TAURI_SIGNING_PRIVATE_KEY` 和 `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`，对应公钥存入 `src-tauri/tauri.conf.json`。妥善离线保管密钥，避免把私钥、密码、账号或本机配置写入仓库。更新密钥会影响已有客户端的信任关系。

## 验证与发布

- 在 Actions 中选择 **CodexDock Release → Run workflow**，分支选 `main`，关闭 `publish` 并留空 `source_run`。成功后可下载 `codexdock-release`，保留 7 天。用 `shasum -a 256 -c SHA256SUMS.txt` 或 `sha256sum -c SHA256SUMS.txt` 验证。
- 正式发布时使用同一个 `main` 提交，勾选 `publish`，将已验证的工作流运行 ID 填入 `source_run`。留空会重新构建。推送与版本匹配的 `vX.Y.Z` 标签也会直接构建并发布。
- 工作流会核对应用版本、双语说明、7 个安装目标和汇总更新清单，校验 8 份更新签名及所有附件摘要。Windows 便携版只支持手动更新。通用版 macOS 使用对应 CPU 架构的更新包。
- 发布前逐一核对草稿上传摘要。公开后回读更新清单和下载地址，再将通用 DMG 的 SHA-256 写入 `Casks/codexdock.rb` 并推送到 `main`。如果公开后的检查失败，先查看现有 Release 与主分支的真实状态。脚本会拒绝覆盖已公开的版本。
- Tauri 更新签名用于校验下载包。macOS 使用临时签名且未经 Apple 公证，Windows 安装包没有 Authenticode 签名。

## Exact executable WebView2 test (Windows)

Build with the Tauri CLI first, for example `npm run tauri build`. Prepare an
existing directory for test evidence, then run PowerShell with absolute paths:

```powershell
pwsh -NoProfile -File .\scripts\release\verify-embedded-frontend.ps1 `
  -Executable 'C:\build\codex-desk.exe' `
  -ExpectedSha256 '<64-character SHA256 from your build artifact>' `
  -EvidenceRoot 'C:\build\verification'
```

Supply an EXE built from this source with `--frontend-smoke-test` support. The
runner checks its expected SHA256 and actual `assets/index-` binary marker,
creates a fresh child evidence directory, and runs that **same executable** in
its hidden, isolated WebView2 mode. WebView2 Runtime must be installed.

Passing requires exit code 0 **and** a new matching receipt: exact PID/EXE/hash,
page load completion, real frontend startup and React mount, stable rendered
DOM, a loaded entry script and CSS, no resource/fatal JavaScript errors, and
event-loop exit. `App::run` exits the process rather than returning, so code
after that call cannot serve as an acceptance gate. Early exit or an absent,
incomplete, stale, or failing evidence file is rejected by this runner.

The output includes EXE byte size/MiB, artifact hash, and a hashed
`final-acceptance.json` pointing to `webview-evidence.json`. Size is diagnostic,
not a hard-coded threshold. The hidden WebView supplies real loading/DOM
evidence; this is not a screenshot or a test of production account/API behavior.

The app registers no production handlers/plugins in this mode and uses the
new evidence directory for WebView data. The runner has no installation-path
defaults, does not examine existing Cockpit processes, and cleans up only the
exact test host PID it started (after checking start time and executable path).
It rejects path links/reparse points and retains evidence on failure. It does
not claim to block every possible browser network resource or to validate
normal production startup and account switching.
