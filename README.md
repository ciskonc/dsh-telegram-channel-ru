# dsh-telegram-channel-zh

> **DeepSeek Harness 的 Telegram 遥控器——简体中文版。**
>
> 手机接入电脑上正在进行的会话并继续它——**同一个对话，两端参与**。电脑始终是
> 唯一事实来源：插件不启动第二个 agent，也不复制上下文，而是直接操作 Web 界面里
> 已打开的那批会话。插件运行在 `dsh web` 进程内部。
>
> - **npm 包**：`dsh-telegram-channel-zh` ｜ **插件 id**：`dsh-telegram-channel-zh`
> - **仓库**：<https://github.com/ciskonc/dsh-telegram-channel-ru>
> - **界面语言**：简体中文（ru / en 保留为回退）
>
> 本项目源自 [hi-wenw/dsh-telegram-channel](https://github.com/hi-wenw/dsh-telegram-channel)
> （MIT），并融合俄语分支
> [danilinao/dsh-telegram-channel-ru](https://github.com/danilinao/dsh-telegram-channel-ru)
> 的功能增强。与上游的逐项差异见 [UPSTREAM.md](UPSTREAM.md)。

## 目录

- [功能一览](#功能一览)
- [环境要求](#环境要求)
- [与其他版本的关系](#与其他版本的关系)
- [安装](#安装)
  - [一键安装脚本](#一键安装脚本)
  - [从 npm 安装](#从-npm-安装)
  - [从 GitHub 安装（当前可用）](#从-github-安装当前可用)
  - [从仓库安装（开发）](#从仓库安装开发)
  - [配置](#配置)
- [在 Web 界面中设置](#在-web-界面中设置)
- [命令](#命令)
- [工作原理](#工作原理)
- [兼容性与实现细节](#兼容性与实现细节)
- [故障排查](#故障排查)
- [出处与许可](#出处与许可)

## 功能一览

- **Web 界面设置：「设置」中的「Telegram」标签页。** 令牌、用户列表、访问控制
  与消息格式——与 cost-meter、plugin-market 一致，无需重启 `dsh`，也无需手工
  编辑 YAML。同一表单也能从插件卡片打开（**Plugins → dsh-telegram-channel-zh**）。
  白名单支持多人，可按 `@username` 或数字 id 添加。
- **接入进行中的会话。** `/sessions` → 工作区 → 会话 → 绑定。此后你在 Telegram
  里写的所有内容都会进入同一会话；回答与工具调用在电脑上同样可见。
- **简体中文界面。** 命令、机器人菜单、选择器、`/status`、`/compact`、通知与机器人
  资料卡——均为中文；资料卡通过 `setMyDescription` /
  `setMyShortDescription` 设置。设置页支持 ru / en / zh 三语，跟随宿主界面语言。
- **归档会话已隐藏。** 菜单只显示存活的会话：同时匹配两种 id 写法
  （`session-<uuid>` 与 `<uuid>`），遵循逐条目的 `archived` / `archivedAt`
  投影标志，并合并宿主的 `archivedSessionIds` 列表。没有存活会话的工作区也会
  从菜单中消失。
- **按钮上显示会话名称。** 按钮格式为 `N. <名称> ▶/▷`；名称取自会话标题，没有
  标题则取第一条消息（`titleInput.first.text`），再退回到 `工作区 · 日期`。
  `▶` 表示会话在内存中，`▷` 表示绑定时将拉起；冷会话通过宿主投影 API 取名，
  按 `updatedAt` 缓存。
- **不只是文本。** 图片（png/jpeg/webp/gif，可带说明文字；相册合并为一条消息）
  经宿主附件服务发送——与 Web 界面同一条通道。文本文档——`txt`、`md`、`json`、
  `yaml`、`csv`、代码（`.gd`、`.ts`、`.py` 等）——最大 128 KB，会连同说明文字
  以文本形式进入会话。二进制文件请走 Web 界面。
- **双向提问与确认。** 当 agent 提出选择题或请求工具权限时，可以直接在
  Telegram 里回答：选项以 **inline 按钮**送达，另有「✏️ 自定义回答」用于自由
  文本、「✅ 完成」用于多选；权限请求对应「✅ 允许」/「⛔ 拒绝」按钮。字母
  （`A`、`B`）和普通文本同样有效；在 Web 端作答会关闭 TG 侧的通道。
- **模型、上下文与压缩。** `/model`、`/status`、`/compact`、`/mission`、
  `/stop`、`/new`——都在手机上完成。
- **手机上完整管理项目与会话。** 工作区列表显示所有已注册项目，包括空项目；
  空项目里按钮可直接创建会话。`/newproject <路径>`（或「➕ 新建项目」按钮）把
  新文件夹登记进注册表，`/new` 在当前工作区新建对话，会话旁的 🗄 或 `/archive`
  把它移入归档（运行停止，从菜单和 Web 中消失）。
- **命令与推理过程完整呈现，但收进折叠块。** 工具调用附带完整参数，模型推理
  过程则在每次回答前以单独的「🧠 推理过程」块送达。两者都折叠在 Telegram 的
  「可展开引用」里（`<blockquote expandable>`），单击即展开；`/reasoning off`
  可对单个聊天关闭推理过程（默认开启）。
- **推送方式（`pushMode`）。** `edit`（默认）：过程用一条**静音**消息就地编辑，
  结束发一条通知消息放最终结果并删除过程消息；`result`：过程卡只挂一行状态；
  `stream`：每个工具调用 / 推理各一条独立消息。在设置页「外观」里切换。
- **打开会话即见历史。** 绑定后立刻显示对话的最新消息；「⬅ 更早」按钮继续向
  前翻页，`/history [seq]` 也可手动翻页。历史中可见用户提问、assistant 回答与
  模型推理过程（「🧠 推理过程」折叠块），工具调用则以「🛠 名称」折叠块显示，
  且可以隐藏：`/history tools off` 或页面下方的「🛠 工具调用」按钮（按聊天
  记忆，默认显示）。
- **归档与列表分离。** 工作区的会话列表只列未归档会话；下方是「🗂 归档 (N)」
  按钮，打开**该工作区**的归档，带「↩」（恢复）与「← 返回会话」按钮。全局
  归档也可用：`/archived`。
- **有意义的会话名称。** 若会话既无标题也无投影，名称会从磁盘上的会话日志
  读取——取第一条用户消息。因此列表里看到的是「项目：… Synthriders — Beatmap
  Studio…」，而不是十一行一模一样的「Synthriders」；旁边是日期与 id 尾段。
  空会话（日志中没有任何消息）不显示——底部附注「已隐藏空会话：N」。
- **会话状态通知。** 聊天中会收到：回合成功完成（✅）、失败及错误文本与提示
  （⚠️：令牌/配额耗尽、请求频率限制、模型不可用、上下文溢出、网络、密钥）、
  达到输出令牌上限、回合意外中断，以及 agent 的提问（「❓ 会话提问，等待
  回答」）——均附会话名**与项目名**。默认机器人**关注所有会话**，包括从电脑
  发起的会话；`/notify bound` 收窄到已绑定会话，`/notify on | errors | off`
  选择事件集合。通知下方有按钮：出错后的 **🔁 重试**、令牌达到上限后的
  **▶ 继续**，以及 **📜 上次回答**与 **📖 历史**。

## 环境要求

- 一套可运行的 DeepSeek Harness 及其 `web` 配置文件（`dsh web`）。
- Harness 自带的 Node.js。
- 来自 [@BotFather](https://t.me/BotFather) 的 Telegram 机器人令牌，以及你自己的
  数字用户 id（[@userinfobot](https://t.me/userinfobot) 可查）——白名单是硬性
  门禁：留空则机器人不对任何人回答。
- 到 `api.telegram.org` 的出站 HTTPS。若网络需要代理或 VPN，请为 harness 进程
  设置 `HTTP(S)_PROXY`，或在操作系统层面路由——插件本身不感知隧道，只使用普通
  HTTPS 客户端（支持环境变量代理）。
- 不需要 Python，也不需要额外服务。

## 与其他版本的关系

本仓库是 **DeepSeek Harness Telegram 遥控器的简体中文版**，独立发布，npm 包名
`dsh-telegram-channel-zh`。

| 版本 | npm 包 | 界面 | 说明 |
|---|---|---|---|
| **本项目** | `dsh-telegram-channel-zh` | 中文（ru/en 回退） | 你正在看的这个 |
| 俄语分支 | `dsh-telegram-channel-ru` | 俄语 | 功能基础来自这里（作者 Alexey Danilin） |
| 原版 | `dsh-telegram-channel` | 英文 | [hi-wenw/dsh-telegram-channel](https://github.com/hi-wenw/dsh-telegram-channel)，本项目的源头 |

三者同源于 MIT 许可的 hi-wenw 原版，作者版权声明保留在 [LICENSE](LICENSE)。
本项目相对俄语分支的增量：**全部界面文案中文化**、包名与插件 id 统一、
安装脚本默认源修正、README 去除俄英双份重复。

> **仓库名带 `-ru`、包名带 `-zh`**：仓库是俄语分支 fork 时的名字，为避免与
> 上游包在 npm 命名空间冲突，改用 `-zh` 作包名。**仓库地址用 `-ru`，npm 包名
> 用 `-zh`**，两者不可混用。

### 已知限制（请先读）

本版本完成了中文化与发布链路改造，但**尚未修复上游的功能缺陷**。使用前请注意：

- **建议按「单用户 + 仅绑定回环 + 不进群」的方式使用。** 机器人不区分用户的
  会话访问权；多用户共用、或把 DSH 端口暴露到局域网/反向代理时，存在跨用户
  读取会话与信息泄露的风险。
- **npm 首包尚未上传**（2026-12-12）—— 发布账号启用了安全密钥 2FA，手上的自动化令牌无发布新包的权限（**账号本身正常**）；补发后即可用。当前请用「从 GitHub 安装」一节的方式。
- 机器人**不会拒绝群聊**：白名单用户在群里发言会让会话内容发进整个群。
- `settings/info` 路由未做鉴权。

完整的缺陷清单、严重级别与修复建议见项目审查报告。

## 安装

### 一键安装脚本

仓库自带安装脚本（Windows：`scripts/install.ps1`；Linux/macOS：
`scripts/install.sh`），**默认安装源就是本仓库**：

```powershell
# Windows：下载后直接执行
irm https://raw.githubusercontent.com/ciskonc/dsh-telegram-channel-ru/main/scripts/install.ps1 -OutFile install.ps1
.\install.ps1
```

```bash
# Linux / macOS
curl -fsSL https://raw.githubusercontent.com/ciskonc/dsh-telegram-channel-ru/main/scripts/install.sh | bash
```

脚本默认安装 `github:ciskonc/dsh-telegram-channel-ru`；用 `-Source`（PowerShell）
或 `DSH_TELEGRAM_SOURCE`（shell）可覆盖。

### 从 npm 安装

npm 包名已预留为 [`dsh-telegram-channel-zh`](https://www.npmjs.com/package/dsh-telegram-channel-zh)。

> **当前 npm 首包尚未上传**（2026-12-12）：发布所用的 npm 账号启用了安全密钥 2FA，手上的自动化令牌无发布新包的权限，账号本身正常。首包补发后即可用。在此之前请用上面的 GitHub 方式安装。

```bash
dsh plugin --profile web add dsh-telegram-channel-zh
systemctl restart dsh           # 插件仅在启动时挂载
```

### 从 GitHub 安装（当前可用）

无需 npm，直接从本仓库安装：

```bash
dsh plugin --profile web add github:ciskonc/dsh-telegram-channel-ru
systemctl restart dsh
```

安装后 profile 的 `package.json` 里会出现 `"dsh-telegram-channel-zh":
"github:ciskonc/dsh-telegram-channel-ru"`——**依赖名是包名（`-zh`），来源是仓库
地址（`-ru`）**，配置行的 `id` 要填包名。

### 从仓库安装（开发）

插件以 `link:` 接入，直接从项目目录运行：

```bash
git clone https://github.com/ciskonc/dsh-telegram-channel-ru.git
dsh plugin --profile web add link:$PWD/dsh-telegram-channel-ru
systemctl restart dsh
```

仓库里已包含构建好的 `lib/`，所以克隆即可运行、无需构建。若要修改代码，请
重新构建（`src/` → `lib/`）：见 [BUILD.md](BUILD.md)
（`npm install && npm run check`）。

### 配置

配置是 `~/.dsh/profiles/web/cordis.patch.yml` 中的一行
`- id: dsh-telegram-channel-zh`（必须是按 `id` 定位的覆写行，而不是
`insert`：`id` 已由插件 bundle 插入，重复插入会被加载器拒绝）：

```yaml
- id: dsh-telegram-channel-zh
  name: dsh-telegram-channel-zh
  config:
    token: "<@BotFather 发给你的令牌>"
    allowedUserIds: [<你在 @userinfobot 查到的数字 id>]
```

> **从 `dsh-telegram-channel-ru` 迁移到 `dsh-telegram-channel-zh`。**
> 包名与插件 id 都变了：旧行 `- id: dsh-telegram-channel-ru` 与新包名不再一致，
> 配置（令牌与白名单）将不会生效。步骤：在 `cordis.patch.yml` 中加入带新 `id`
> （及 `name: dsh-telegram-channel-zh`）的行、`config` 保持原值，然后删除旧行并
> 执行 `dsh plugin --profile web remove dsh-telegram-channel-ru`；之后重启。

| 键 | 环境变量 | 含义 |
|---|---|---|
| `token` | `DSH_TELEGRAM_TOKEN` | 机器人令牌；缺失时轮询不会启动 |
| `allowedUserIds` | `DSH_TELEGRAM_ALLOWED_USER_IDS` | 允许与机器人对话的用户数字 id 白名单；留空则机器人不对任何人回答 |
| `allowAllUsers` | — | 接受任何人；仅调试用 |
| `maxMessageLength` | — | 发出消息的分段长度，默认 4096 |
| `pollingTimeoutSec` | — | long-poll 超时，默认 30 |
| `rendering` | — | `html`（默认，任何客户端可用）或 `rich`（Telegram 原生富消息） |
| `pushMode` | — | `result` / `edit`（默认）/ `stream`——见「推送方式」 |
| `baseUrl` | — | Bot API 反向代理地址（如 `https://tg.tan0.me`）；留空走官方 `api.telegram.org` |
| `users` | — | 在 GUI 中维护的人员列表：`id`、可选 `name`、`enabled`；优先于平铺列表 |

按 `id` 定位的行必须带 `name`：缺少它时插件管理器无法把该行映射回加载器
条目，设置表单会变成只读。

## 在 Web 界面中设置

以前在 `cordis.patch.yml` 里手工编辑的内容，现在都能在 GUI 中完成——
**设置 → Telegram**（与「费用」「Plugins」并列的标签页）：表单以插件 `id`
注册到 `settings.section` 槽位，标签标题取自 locale（`zh`/`ru`/`en`）并跟随当前
语言。同一表单仍可从插件卡片打开（**Plugins → dsh-telegram-channel-zh**）：
两处入口是同一个组件、同一个 `configForms` 作用域，设置不会分叉。

- **机器人令牌**——「只写」字段：DSH 不会把密钥发给浏览器
  （`.role('secret')`），页面只显示「已保存」和状态行「机器人已连接：@名称」。
  留空表示「保持原值」，「检查」按钮会重新询问 Telegram（`getMe`）。
- **用户**——一次支持多人：id、备注、勾选「回答」。可按数字 id 或
  `@username` 添加（机器人通过 `getChat` 解析），另有「近期联系过机器人」
  快捷片，点一下即可添加已来敲过门的人。取消勾选会把人留在列表里，但机器人
  不再回答。
- **访问**——「允许所有人」（危险，仅调试用）。
- **外观**——消息格式 `html` / `rich`；推送方式 `pushMode`（`result` / `edit` / `stream`）。
- **高级**——最大消息长度与 long-poll 超时。

保存是对配置文件的一次原子写入：页面只提交发生变化的字段，因此每次编辑都不会
重写令牌。**无需重启 `dsh`：** 插件监听 `loader/volatile-update`，停掉旧桥接
并以新值拉起新桥接；`getUpdates` 的偏移会保留，已处理过的消息不会被重复处理。

同样内容在 `cordis.patch.yml` 里的样子（页面写入的正是它）：

```yaml
- id: dsh-telegram-channel-zh
  name: dsh-telegram-channel-zh
  config:
    token: "<令牌>"
    users:
      - id: 333041652
        name: 张三
        enabled: true
      - id: 777000888
        enabled: false
    allowAllUsers: false
    rendering: html
```

`allowedUserIds`（0.8.x 的平铺列表）继续可用——只要 `users` 为空就会读取。
从 GUI 首次保存时会写入 `users` 并移除 `allowedUserIds`，避免留下第二份隐形
白名单。

> **关于多人的重要说明。** 机器人不区分会话的访问权限：列表中的每个人都能
> 看到所有工作区，并能绑定任意会话——与曾经的单一所有者完全一样。若不接受，
> 请精确地逐人添加，并保持 `allowAllUsers` 关闭。

页面只从宿主读取非密钥信息（`getMe`，以及来自 `getChat` 的名称），经由
`/plugins/dsh-telegram-channel-zh/settings/` 下的两个路由（`info` 与
`resolve`）；令牌不会经过它们。需要 DSH 0.2.x：0.1.x 的 Plugins 没有表单，
该分区不会出现。

## 命令

| 命令 | 作用 |
|---|---|
| `/start` | 欢迎语与简要使用提示 |
| `/sessions` | 工作区 → 会话 → 绑定（归档与空会话已隐藏） |
| `/last` | 已绑定会话的最后一轮问答 |
| `/model` | 更换模型（自下一回合起生效） |
| `/status` | 模型、推理深度、上下文压力、TTFT、输入/输出令牌数、缓存命中 |
| `/compact` | 压缩已绑定会话的历史（仅在其空闲时） |
| `/rich` | `on` — Rich 渲染，`off` — HTML 渲染（仅当前聊天） |
| `/reasoning` | `on`/`off` — 是否以折叠块发送模型推理过程（默认 `on`，按聊天记忆） |
| `/stop` | 中断当前回合 |
| `/mission` | 任务列表与进度 |
| `/new` | 在当前工作区新建对话并绑定 |
| `/newproject <路径> [\| 名称]` | 把文件夹登记为项目（工作区） |
| `/archive` | 把已绑定会话移入归档 |
| `/archived` | 归档列表，按钮「↩」恢复会话 |
| `/history [seq]` | 会话的更早消息：提问、回答与推理过程（「⬅ 更早」翻页） |
| `/history tools on\|off` | 是否在历史中显示工具调用（默认 `on`，按聊天记忆） |
| `/retry` | 重试最后发送的请求（出错后） |
| `/find <文本>` | 按名称或文件夹查找会话，点按钮绑定 |
| `/notify on\|errors\|off` | 接收哪些事件（全部 / 仅错误 / 不接收） |
| `/notify every\|bound` | 关注哪些会话（全部 / 仅已绑定的） |
| `/projects` | 项目与会话列表（同 `/sessions`） |
| `/unbind` | 解绑手机（电脑上的会话继续运行） |
| `/cancel` | 关闭 Telegram 侧的回答/确认（Web 界面中仍可回答） |
| `/help` | 帮助 |

## 工作原理

1. 机器人通过 long-poll 调用 `getUpdates`，只回答白名单内的用户。
2. `/sessions` 构建工作区与会话目录，并按聊天记忆该目录，因此即使列表刷新，
   按钮回调仍保持一致。
3. 绑定即解析会话：存活 agent 直接使用，冷会话经宿主的 `agents.resume` 拉起。
4. 消息经宿主的会话管线送达——与 Web 界面同一条管线——因此流式输出、工具
   调用、提问与权限请求在发生时即可到达手机。
5. 绑定关系在重启后保留：聊天 → 会话的映射被持久化，插件会记录恢复了多少条
   绑定。

除 Telegram Bot API 流量外，没有任何数据离开本机。

## 兼容性与实现细节

插件适配 **DSH 0.2.x**：会话目录、模型列表与会话创建直接从宿主服务读取
（`sessionController.list`、`workspaceRegistry`、
`sessionController.modelCatalog` / `selectModel` / `create`）——原版 0.3.5
依赖的 `apiProxy` 服务在 0.2 中已被移除，菜单曾因此静默降级为「仅显示运行中
会话」。本克隆读取的正是 Web 界面所读的同一批数据：

- `workspaceRegistry.list()`——工作区排序、标题、会话 id；
  `workspaceRegistry.archivedSessionIds`——归档集合；
- `sessionController.list()`——所有已存储会话及其投影（`title`、
  `titleInput`、用于 `blank`/`running` 判定的 `sessionListMetadata`）；
- `sessionController.projections({ sessionId })`——冷会话的名称。

模型列表与切换走同一服务（`sessionController.modelCatalog()` 与
`sessionController.selectModel({ sessionId, provider, model, reasoningEffort })`），
`/new` 使用 `sessionController.create({ workspaceId | cwd })`。

旧的 `apiProxy` 路径仍会优先尝试，因此插件也能在 0.1.x 宿主上工作。归档检查
前会对会话 id 做规范化，因为宿主注册表混用两种写法。

图片发送同样完成移植：0.2 下附件经 `sessionController.prompt({ requestId,
sessionId, mode: 'queue', content })` 发送，content 部件与 Web 界面相同。
项目与归档使用 `workspaceRegistry.create(path, title)` 与
`workspaceRegistry.archiveSession(id, { stopActivity: true })`——归档时运行被
停止，而不是留着空烧令牌。

自 `0.8.0` 起，peer 依赖 `@deepseek-ai/dsh*` 的版本范围以运行时
`0.2.1-alpha.2`（`^0.2.1-alpha.2`）为准，因此**不需要** `allow-version` 豁免。
若宿主升级到不兼容版本，DSH 将拒绝加载插件——此时要么调整版本范围，要么
签发豁免（见 [BUILD.md](BUILD.md)）：

```bash
dsh plugin --profile web allow-version dsh-telegram-channel-zh@<version> \
  --dsh-version <dsh version> --accept-risk
```

豁免按配置文件存放在 `~/.dsh/profiles/web/compatibility.json`。

## 故障排查

| 症状 | 原因 / 处理 |
|---|---|
| 机器人从不回答 | 缺少 `token`，或 `allowedUserIds` 为空 / 不含你的数字 id |
| 「long polling」报错、长时间无响应 | 宿主机到不了 `api.telegram.org`——检查代理/VPN，而不是插件 |
| 菜单只显示运行中的会话 | 宿主既未暴露 `apiProxy` 也未暴露 `sessionController`——检查 DSH 版本 |
| `duplicate loader entry id` | 配置补丁对 bundle 已插入的 `id` 使用了 `insert`；应改为按 `id` 定位的行 |
| `/model` 不可用 | 会话未绑定，或宿主既无 `apiProxy` 也无 `sessionController.modelCatalog` |
| Telegram 客户端里是旧的机器人菜单 | 客户端缓存了命令列表；重新打开聊天（或重启应用） |
| 升级后插件不加载 | 新的精确版本缺少版本豁免 |

## 出处与许可

本项目源自 [hi-wenw/dsh-telegram-channel](https://github.com/hi-wenw/dsh-telegram-channel)
（MIT，基础提交 `7af6cef`），并融合俄语分支
[danilinao/dsh-telegram-channel-ru](https://github.com/danilinao/dsh-telegram-channel-ru)
的功能增强。提交历史完整保留：既看得到原作者，也能看到叠加在其上的本分支改动。
如何与原版同步、如何发布，见 [UPSTREAM.md](UPSTREAM.md) 与
[发布与维护笔记](docs/PROJECT-NOTES.md)。

DSH 经 `main: lib/index.js` 运行本包，因此 `lib/` 是实际执行的构建产物，
`src/` 是必须与之保持同步的 TypeScript 源码。

许可证为 MIT（[LICENSE](LICENSE)）；原版版权声明已保留。
