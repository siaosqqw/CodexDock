<p align="center"><img src="public/desk.svg" width="80" alt="CodexDock"></p>
<h1 align="center">CodexDock</h1>
<p align="center">Manage Codex accounts, desktop and CLI instances, sessions, and a local API gateway.</p>

<p align="center">
  <a href="https://github.com/siaosqqw/CodexDock/releases/latest"><img alt="Latest release" src="https://img.shields.io/github/v/release/siaosqqw/CodexDock?label=version&amp;color=ac5a0a"></a>
  <a href="https://github.com/siaosqqw/CodexDock/releases"><img alt="Downloads" src="https://img.shields.io/github/downloads/siaosqqw/CodexDock/total?color=ab640d"></a>
  <a href="https://github.com/siaosqqw/CodexDock/stargazers"><img alt="GitHub stars" src="https://img.shields.io/github/stars/siaosqqw/CodexDock?color=bf790e"></a>
  <a href="LICENSE"><img alt="CC BY-NC-SA 4.0" src="https://img.shields.io/badge/license-CC%20BY--NC--SA%204.0-755532"></a>
</p>

<p align="center">
  <strong><a href="https://github.com/siaosqqw/CodexDock/releases/latest">Download</a></strong> ·
  <a href="docs/guide.md">Guide (中文)</a> ·
  <a href="CHANGELOG.md">Changelog</a> ·
  <a href="https://github.com/siaosqqw/CodexDock/issues/new/choose">Report an issue</a> ·
  <a href="README.md">简体中文</a>
</p>

![Account cards with usage limits, reset times, and API status. All data is simulated.](docs/images/accounts.png)

CodexDock is an independent adaptation of the Codex features in [Cockpit Tools](https://github.com/jlcodes99/cockpit-tools). It is unaffiliated with OpenAI or the upstream project. Source is available under [CC BY-NC-SA 4.0](LICENSE). Commercial use requires separate permission.

## Install

Open **Assets** on the [latest GitHub release](https://github.com/siaosqqw/CodexDock/releases/latest) and select a file by its suffix. Available packages vary by release.

| Platform | File suffix | Instructions |
| --- | --- | --- |
| macOS | `aarch64.dmg` for Apple silicon, `x64.dmg` for Intel, or `universal.dmg` for both | Open the disk image and drag CodexDock into Applications. |
| Windows x64 | `x64-setup.exe`, `x64_en-US.msi`, or `x64-portable.zip` | Run the installer, or extract the entire portable archive and run `codex-desk.exe`. |
| Linux x86_64 | `amd64.AppImage`, `amd64.deb`, or `x86_64.rpm` | Make the AppImage executable or install the package with your system package manager. |

Download `SHA256SUMS.txt` from the same release. Compare the entry for your file against `shasum -a 256 FILE` on macOS, `Get-FileHash FILE -Algorithm SHA256` in PowerShell, or `sha256sum FILE` on Linux. Stop if the hashes differ. macOS builds are ad hoc signed without Apple notarization. Windows installers lack Authenticode signatures. Your OS may warn you or block launch.

<details>
<summary>Install the universal macOS build with Homebrew</summary>

Once `Casks/codexdock.rb` is available on the main branch, run these commands.

```sh
brew tap siaosqqw/codexdock https://github.com/siaosqqw/CodexDock
brew install --cask siaosqqw/codexdock/codexdock
```

</details>

To update, open **设置 → 检查与版本**. Confirm the download to verify the package signature and wait for active API requests to finish. On an older build without an updater or on Windows portable, back up your data, quit the app, and install the new release manually.

## Get started

1. Open **账号管理 → 账号列表 → 添加账号** to sign in or import an account you are authorized to use. You can also [copy existing Cockpit Tools data](docs/guide.md#从-cockpit-tools-迁移) into a separate library.
2. Install the Codex client or CLI separately. In **实例与会话 → 多实例**, bind an account and a project directory to an instance. Press `⌘ K` or `Ctrl K` to find sessions across instances.
3. To use the gateway, select default pool members in **账号管理**, review each client key's scope under **API 服务 → 配置**, and enable the service in **总览**. On macOS, select **接入本机官方 Codex** and confirm to route new conversations from the official client through the gateway.

> Exports, backups, and logs may contain credentials or conversation data. Save your work and back up your configuration before switching accounts, connecting the official client, or migrating. Follow your provider's terms and usage limits. Read the [privacy notice](PRIVACY.md#privacy-notice).

## What you can do

| Task | Features |
| --- | --- |
| Track usage | Compare remaining quotas and reset times, filter by group, edit pool membership in bulk, and preview the effects of merging duplicates. |
| Handle overload | Inspect available, overloaded, and pending accounts. Safe retries stay within the client key's allowed accounts. One live request tests recovery after cooldown. |
| Diagnose slow replies | Compare time to first text, gaps in streamed output, and individual routing attempts by model or account. |
| Separate projects | Assign accounts and working directories to instances, then search, copy, back up, or repair sessions. |

<details>
<summary>See the gateway, overload filter, instances, and sessions</summary>

Screenshots use simulated data.

![Gateway overview with pool health](docs/images/api-overview.png)
![Overloaded accounts with cooldown timers in dark mode](docs/images/account-filter.png)
![Desktop and CLI instances with project directories](docs/images/instances.png)
![Session list grouped by project with recent usage](docs/images/sessions.png)

</details>

[Build from source (中文)](docs/guide.md#开发与验证) · [Contributing](CONTRIBUTING.md) · [Report a security issue privately](SECURITY.md)

## Attribution and license

- **Upstream** by jlcodes99 and [Cockpit Tools contributors](https://github.com/jlcodes99/cockpit-tools/graphs/contributors). This project builds on [1.6.0](https://github.com/jlcodes99/cockpit-tools/tree/910f22f8d51b01bfddab2d93808323745c7ff505) with Codex changes from [1.6.1](https://github.com/jlcodes99/cockpit-tools/tree/3b8ad24d63a8f141fc6739b007a1ac663453a84b). It incorporates three fixes from [1.6.2](https://github.com/jlcodes99/cockpit-tools/tree/d28f49ecc2b7bcc1d876129cc91e0962b2906c79) for duplicate sessions during sync, Windows storage paths, and proxy readiness messages. The [changelog](CHANGELOG.md) separates CodexDock releases from upstream history.
- **Adaptation** maintained by siaosqqw. Changes cover desktop navigation, account and instance management, data isolation and migration, rollback, the CLI, API routing, overload recovery, and diagnostics. See the [attribution notice](resources/licenses/Codex-Desk.txt).
- **License** under [CC BY-NC-SA 4.0](https://creativecommons.org/licenses/by-nc-sa/4.0/). Keep attribution and the license link, mark changes, and share adaptations noncommercially under the same license. Obtain separate written authorization for commercial use. See the [license](LICENSE) and [upstream terms and disclaimer](https://github.com/jlcodes99/cockpit-tools/blob/910f22f8d51b01bfddab2d93808323745c7ff505/README.md#许可证).
- **Third-party components** retain their own licenses. See [notices](resources/licenses), [CLIProxyAPI](resources/codex/LICENSE.CLIProxyAPI), [third-party sources](docs/third-party), and [vendor](vendor). The software is provided as is, without warranty.
