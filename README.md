<p align="center"><img src="public/desk.svg" width="80" alt="CodexDock"></p>
<h1 align="center">CodexDock</h1>
<p align="center">在一处管理 Codex 账号、桌面与 CLI 实例、会话和本机 API 服务。</p>

<p align="center">
  <a href="https://github.com/siaosqqw/CodexDock/releases/latest"><img alt="最新版本" src="https://img.shields.io/github/v/release/siaosqqw/CodexDock?label=version&amp;color=ac5a0a"></a>
  <a href="https://github.com/siaosqqw/CodexDock/releases"><img alt="下载次数" src="https://img.shields.io/github/downloads/siaosqqw/CodexDock/total?color=ab640d"></a>
  <a href="https://github.com/siaosqqw/CodexDock/stargazers"><img alt="GitHub 星标" src="https://img.shields.io/github/stars/siaosqqw/CodexDock?color=bf790e"></a>
  <a href="LICENSE"><img alt="CC BY-NC-SA 4.0" src="https://img.shields.io/badge/license-CC%20BY--NC--SA%204.0-755532"></a>
</p>

<p align="center">
  <strong><a href="https://github.com/siaosqqw/CodexDock/releases/latest">下载最新版</a></strong> ·
  <a href="docs/guide.md">使用手册</a> ·
  <a href="CHANGELOG.zh-CN.md">更新日志</a> ·
  <a href="https://github.com/siaosqqw/CodexDock/issues/new/choose">问题反馈</a> ·
  <a href="README.en.md">English</a>
</p>

![账号管理中的短周期和每周额度、重置时间及 API 状态，使用模拟数据](docs/images/accounts.png)

CodexDock 由 [Cockpit Tools](https://github.com/jlcodes99/cockpit-tools) 的 Codex 功能独立而来，由社区维护，与 OpenAI 和上游项目无隶属关系。源码按 [CC BY-NC-SA 4.0](LICENSE) 公开，商用需另行授权。

## 下载安装

打开 [GitHub Releases](https://github.com/siaosqqw/CodexDock/releases/latest)，展开页面底部的 **Assets**。按下表选择文件，实际提供的平台和安装包以该版本附件为准。

| 系统 | 选择文件 | 安装方式 |
| --- | --- | --- |
| macOS | Apple 芯片选 `aarch64.dmg`，Intel 选 `x64.dmg`，通用版选 `universal.dmg` | 打开镜像，把 CodexDock 拖入「应用程序」 |
| Windows x64 | `x64-setup.exe`、`x64_en-US.msi` 或 `x64-portable.zip` | 运行安装程序，或完整解压便携版后运行 `codex-desk.exe` |
| Linux x86_64 | `amd64.AppImage`、`amd64.deb` 或 `x86_64.rpm` | 为 AppImage 添加执行权限后打开，或使用系统包管理器安装 |

同时下载 `SHA256SUMS.txt`，将安装包的 SHA-256 与同名条目比对。macOS 使用 `shasum -a 256 文件名`，Windows PowerShell 使用 `Get-FileHash 文件名 -Algorithm SHA256`，Linux 使用 `sha256sum 文件名`。若结果不一致，请勿安装。macOS 构建使用临时签名，未经 Apple 公证，Windows 安装包未使用 Authenticode 签名。系统可能提示风险或阻止打开。

<details>
<summary>通过 Homebrew 安装 macOS 版</summary>

当主分支已有 `Casks/codexdock.rb` 时，可用 Homebrew 安装通用版。

```sh
brew tap siaosqqw/codexdock https://github.com/siaosqqw/CodexDock
brew install --cask siaosqqw/codexdock/codexdock
```

</details>

已有用户可在「设置 → 检查与版本」检查更新。旧版没有此入口时，请先备份并退出旧版，再手动安装。详见[更新与回退](docs/guide.md#更新与回退)和[从源码构建](docs/guide.md#开发与验证)。

## 第一次使用

1. **添加账号**。打开「账号管理 → 账号列表 → 添加账号」，登录或导入你获授权使用的账号。已有 Cockpit Tools 数据可以[创建独立副本](docs/guide.md#从-cockpit-tools-迁移)。
2. **打开项目**。先安装所需的 Codex 客户端或 CLI，再到「实例与会话 → 多实例」选择账号与工作目录。按 `⌘ K` 或 `Ctrl K` 跨实例搜索会话。
3. **按需启用 API 服务**。从「账号管理」选择默认池成员，在「API 服务 → 配置」核对客户端 Key 的授权范围，再到「总览」启用。macOS 用户需要让官方窗口的新对话走网关时，另点「接入本机官方 Codex」并确认。

> 账号导出、备份和日志可能包含密钥或对话内容。切换登录、接入官方客户端或迁移前，请先保存工作并备份。请遵守服务商条款与配额限制，详见[隐私说明](PRIVACY.md)。

## 功能预览

| 想做什么 | 从哪里开始 |
| --- | --- |
| 找出快用完额度的账号 | 在账号列表查看两种周期的剩余额度和重置时间。可按组筛选、批量调整默认池、预览重复账号的合并影响。 |
| 处理上游满载 | 在 API 总览查看可用、满载和待验证的账号。仅在可安全重试时切换到当前 Key 允许的其他账号。冷却后以一条真实请求验证恢复。 |
| 排查对话回复慢 | 从请求日志查看首字耗时、最长出字间隔和每次换号的结果，按账号或模型比较。 |
| 在不同项目间切换 | 为实例分别绑定账号和目录，跨实例查找、复制、备份或修复会话。 |

<details>
<summary>查看 API 总览、满载筛选、多实例和会话管理截图</summary>

以下截图均使用模拟数据。

![API 服务总览和默认池健康状态](docs/images/api-overview.png)
![深色模式下的满载账号与剩余冷却时间](docs/images/account-filter.png)
![按项目绑定账号和工作目录的桌面与 CLI 实例](docs/images/instances.png)
![按项目展开会话并查看近期用量](docs/images/sessions.png)

</details>

[完整功能对照](docs/guide.md#原版-codex-功能在哪里) · [备份与恢复](docs/guide.md#备份与恢复) · [请求排查](docs/guide.md#导入与请求排查) · [参与贡献](CONTRIBUTING.md) · [私下报告安全问题](SECURITY.md)

## 来源与许可

- **原作**由 jlcodes99 和 [Cockpit Tools 贡献者](https://github.com/jlcodes99/cockpit-tools/graphs/contributors) 开发。基于 [1.6.0 源码](https://github.com/jlcodes99/cockpit-tools/tree/910f22f8d51b01bfddab2d93808323745c7ff505)，合入 [1.6.1](https://github.com/jlcodes99/cockpit-tools/tree/3b8ad24d63a8f141fc6739b007a1ac663453a84b) 的 Codex 相关变更。另从 [1.6.2](https://github.com/jlcodes99/cockpit-tools/tree/d28f49ecc2b7bcc1d876129cc91e0962b2906c79) 选取多实例会话同步去重、Windows 存储路径识别和代理就绪提示三项修复。[更新日志](CHANGELOG.zh-CN.md)单独列出 CodexDock 版本，保留上游历史供查阅。
- **修改版**由 siaosqqw 维护，调整了桌面导航、账号与实例管理、数据隔离、迁移与回退、命令行、API 调度、满载恢复和请求诊断。详见[修改与署名声明](resources/licenses/Codex-Desk.txt)。
- **许可**沿用 [CC BY-NC-SA 4.0](https://creativecommons.org/licenses/by-nc-sa/4.0/deed.zh-hans)。分享时请保留署名和许可链接，注明修改，按相同许可非商业分发。涉及商业用途请先取得相关权利人的书面授权。参见[完整许可](LICENSE)和[上游商用条款及免责声明](https://github.com/jlcodes99/cockpit-tools/blob/910f22f8d51b01bfddab2d93808323745c7ff505/README.md#许可证)。
- **第三方组件**保留各自许可和声明，见 [resources/licenses](resources/licenses)、[CLIProxyAPI](resources/codex/LICENSE.CLIProxyAPI)、[第三方来源](docs/third-party)和 [vendor](vendor)。软件按现状提供，不附带担保。
