# dsh-plugin-auto-update

插件更新不用再到市场里逐个翻。这个插件会按你设定的时间和更新范围（全部插件 / 跟随 DSH 启用状态 / 仅更新白名单 / 排除黑名单）检查已安装插件，在后台完成更新；新版本可自定义冷静期，装完用一张小卡片告诉你更新了什么、哪里失败，能修的可以一键处理。

## 它做什么

- **开机自动检查** — DSH 启动十几秒后在后台跑一轮，查完就装，你照常干活。
- **按范围选择更新插件** — 支持「全部插件」「跟随 DSH 启用状态」「仅更新白名单插件」「排除黑名单插件」四种模式；白名单和黑名单独立管理、实时预览参与与跳过原因，范围外插件不查版本也不安装。
- **结果弹窗** — 当天第一次打开 DSH 时，把结果摆在你面前：更新了哪几个（旧版本 → 新版本）、失败的是哪几个、原因是什么。点「稍后」当天不再打扰。
- **失败能一键处理** — 插件正在使用的时候，DSH 不允许直接替换（`bundle-in-use`）。弹窗里会给一个按钮：按停用前固定范围快照停用范围内已启用的占用插件 → 按快照全范围重跑更新 → 仅恢复本次临时停用的插件 → 桌面端重启 DSH，一口气做完。
- **设置页** — 设置里的独立一页：检查时机（每次打开 / 每天定时 / 每隔 N 小时）、更新范围（模式、白名单/黑名单管理弹窗、实时预览）、新版本冷静期、自动安装、开机弹窗三个开关，未保存修改提示与「保存并检查」确认，外加一份最近的更新日志，也可以手动「立即检查」。

## 安装

```bash
dsh plugin add @aaayeaaa-p1ws/dsh-plugin-auto-update
```

从 GitHub 装：

```bash
dsh plugin add github:aaayeaaa-P1WS/dsh-plugin-auto-update
```

装好后重启一次 DSH，在「设置 → 插件自动更新」里能看到它。

## 界面

![插件自动更新设置页](assets/settings.png)

![更新结果弹窗](assets/popup.png)

## 它怎么工作

更新走 DSH 宿主自己的插件管理器，不自己跑 pnpm。除了用户在设置页自定义冷静期时同步 profile 的 `pnpm-workspace.yaml` 中 `minimumReleaseAge` 一行之外，不改 profile 依赖：

- **DSH 0.3.0 及以上（`pluginManager` 通道）**：调宿主服务 `listBundles()` 找出「按注册表包名安装、可更新」的插件（官方的、Git 源的不动），先按 `updateScope` 筛选范围，再仅对范围内候选调 `listVersions(name)` 取最新可装版本（跳过预发布、已废弃、与当前 DSH 不兼容的），再用 `updateBundle(name, version)` 交给宿主安装。范围外插件不查版本、不安装；市场与本插件自身适用同一规则；原生更新保留插件原有的启用或停用状态。全程同进程、不需要网络接口、不依赖浏览器的登录状态。宿主自己的插件管理器负责移除旧版、装新版、失败回滚。
- **更老的 DSH（回退）**：走插件市场公开的 UPDATE-API v1：`updates/summary?force=1` 拿可更新列表 → `POST /updates` 发起安装 → 轮询操作状态。该路径仅在「全部插件」（`all`）模式下启用；其余范围模式需要 `pluginManager`，能力不足时会在请求全量摘要前暂停并提示，不会回退到全量检查。

安装是串行的，市场自己排最后（本插件自己的更新也排最后）。遇到「市场正忙」就推迟几分钟再来，不算失败。

### 更新范围与名单规则

| 模式 | 范围行为 | 白/黑名单开关 | 空名单效果 |
| --- | --- | --- | --- |
| `all`（全部插件） | 覆盖全部已安装且支持更新的插件 | 均锁定关闭 | 不影响范围，检查全部候选 |
| `enabled`（跟随 DSH 启用状态） | 先跳过启用状态未知的插件并告警（即使命中白名单也跳过）；其余以已启用插件为基础，叠加已开启的白名单、排除已开启的黑名单 | 独立可选，切离时保留偏好 | 开启的空白名单不增加插件，空黑名单不排除插件；两者都为空时仅检查已启用插件 |
| `allowlist`（仅更新白名单插件） | 只检查白名单内的候选插件 | 白名单锁定开启，黑名单锁定关闭 | 不检查任何插件 |
| `blocklist`（排除黑名单插件） | 检查除黑名单外的所有候选插件 | 黑名单锁定开启，白名单锁定关闭 | 检查全部候选插件 |

- 两份名单按完整包名独立持久保存，同一插件不能同时属于白名单和黑名单（即使另一份名单已关闭）；名单开关关闭或锁定时仍可编辑；卸载后保留记录并标记为未安装，允许手动移除，同名重装后恢复生效。
- 自动检查、手动「立即检查」与一键修复共用同一套范围规则；修复在临时停用占用插件前固定范围快照，按快照全范围重跑，并仅恢复本次实际临时停用的插件。
- 仅修改更新范围或名单时保留原冷静期策略（`cooldownHours: null` 不改写 `pnpm-workspace.yaml`）。
- 已有配置中的 `updateScope` 损坏时会暂停自动更新并明确提示，不会回退到全量更新。

### 关于冷静期

插件市场对刚发布的版本有一段冷静期（pnpm 默认 24 小时，本机 profile 里设成了 6 小时）。冷静期内 pnpm 不会安装，插件会等它成熟后再试——所以「市场里显示有更新」和「这里稍晚一点才装上」是正常的，不是出错。

可以在「设置 → 插件自动更新」的「新版本冷静期」里按小时自定义（0–720 小时，0 表示不等待）。保存时插件会把小时数换算成分钟，写入当前 profile 的 `pnpm-workspace.yaml` 的 `minimumReleaseAge`，下一次检查生效；未在设置页保存过时，输入框会读取 profile 当前值，不会主动覆盖。profile 文件缺失或写入失败时，设置页会报错并回滚本次保存。

### 失败原因对照

| 提示 | 含义 | 怎么办 |
| --- | --- | --- |
| `bundle-in-use` | 插件正在运行，桌面端不允许移除 | 用弹窗里的「关闭插件并更新，然后重启 DSH」 |
| 等待期（held） | 新版本还没过冷静期 | 等几小时，插件自己会重试 |
| 市场正忙 / 超时 | 别的安装或更新占着市场 | 几分钟后自动重试 |

## 配置

设置页会写进 `~/.dsh/auto-update/config.json`，也可以直接改：

| 键 | 含义 | 默认 |
| --- | --- | --- |
| `mode` | `startup` 每次打开 / `daily` 每天定时 / `interval` 每隔 N 小时 | `startup` |
| `dailyAt` | `daily` 模式的时间，`HH:MM` | `09:30` |
| `intervalHours` | `interval` 模式的间隔小时数（1–48） | `6` |
| `enabled` | 是否自动检查 | `true` |
| `autoApply` | 发现更新就安装（关掉则只检查） | `true` |
| `popupEnabled` | 当天首次打开时弹窗 | `true` |
| `cooldownHours` | 新版本冷静期小时数（0–720，0 = 不等待）；保存时同步到 profile 的 `minimumReleaseAge`；`null` = 不覆盖 profile | `null` |
| `updateScope.mode` | 更新范围模式：`all` / `enabled` / `allowlist` / `blocklist` | `'all'` |
| `updateScope.includeEnabled` | `enabled` 模式下是否启用白名单 | `false` |
| `updateScope.excludeEnabled` | `enabled` 模式下是否启用黑名单 | `false` |
| `updateScope.include` | 白名单完整包名数组 | `[]` |
| `updateScope.exclude` | 黑名单完整包名数组 | `[]` |

旧配置缺少 `updateScope` 字段时默认使用 `all` 和空名单。

## 兼容性

- 宿主机逻辑跨平台；在支持相应 `pluginManager` 能力的 Web 端同样可以执行一键修复中的临时停用、按快照重跑更新与恢复插件，仅「自动重启 DSH」依赖桌面端（Web 端会提示无法自动重启）。
- 需要 DSH `>= 0.2.2-rc.1`；0.3.0 起走宿主 `pluginManager` 原生通道（`listBundles` / `listVersions` / `updateBundle`）。
- 按范围筛选（`enabled` / `allowlist` / `blocklist`）需要 DSH 0.3.0+ 的 `pluginManager`；更老的宿主仅支持 `all` 模式。
- `/dsh-auto-update/*` 路由声明了 `auth: 'required'`（DSH 0.3.0 的 WebServer 准入：Host/Origin + 浏览器登录态），只允许本机 owner Peer；无凭据的请求会被宿主拒绝（401/403）。

## 开发

```bash
git clone https://github.com/aaayeaaa-P1WS/dsh-plugin-auto-update.git
cd dsh-plugin-auto-update
dsh plugin add link:$(pwd)
```

代码不多：`index.js` 负责检查和安装、暴露 `/dsh-auto-update/*` 路由与 `dsh_auto_update_status` 工具；`client.js` 是弹窗和设置页；`lib/` 包含 `scope.mjs`（范围判定）、`store.mjs`（配置归一化与校验）、`profile.mjs`（profile 冷静期同步）和 `restart.mjs`（桌面端重启）。运行 `npm test` 执行测试。

## English

**dsh-plugin-auto-update** keeps your DSH plugins up to date without the manual busywork. It checks on your schedule, installs updates in the background, and respects a release-age cooldown you control. A short summary tells you what changed and what failed; if a plugin is in use, it offers a one-click disable, update, and restart.

The settings page covers the schedule (on launch / daily at a time / every N hours), the release-age cooldown, auto-install and popup switches, a recent update log, and a manual "check now".

On DSH 0.3.0+ it uses the host's own plugin manager (`pluginManager.listBundles` / `listVersions` / `updateBundle`) — same process, no browser session needed. On older hosts it falls back to the market's public UPDATE-API v1. It never runs pnpm itself; the only profile edit is the single `minimumReleaseAge` line in `pnpm-workspace.yaml` when you save a custom cooldown in settings.

Selective update scope supports four modes: `all` (default), `enabled` (follow DSH enabled state with independent allowlist/blocklist toggles, skipping unknown-state plugins with a warning first), `allowlist`, and `blocklist`. Both lists are managed independently by full package name with live scope preview, conflict checks, uninstalled-entry retention, and unsaved-change save-and-check confirmation. Scope filtering runs before version queries so out-of-scope plugins are neither checked nor installed, native updates preserve each plugin's enabled/disabled state, and on hosts with the required `pluginManager` capabilities (including Web) one-click repair temporarily disables in-use plugins, reruns updates with the pre-disable scope snapshot, and restores only the plugins it disabled; only automatic restart requires the desktop app. Non-`all` modes require DSH 0.3.0+ `pluginManager`.

Install: `dsh plugin add @aaayeaaa-p1ws/dsh-plugin-auto-update` (or `dsh plugin add github:aaayeaaa-P1WS/dsh-plugin-auto-update`).

Note: the market holds back freshly published versions for a release-age window (24h by default, 6h in this setup). You can change it in hours from the plugin settings (0–720, 0 disables the wait); the value is written to the current profile's `pnpm-workspace.yaml` as `minimumReleaseAge` in minutes.

## License

MIT
