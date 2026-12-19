# 交接文档 — DSH-telegram 插件改造

> **本文档随本仓库一起分发**（GitHub ciskonc/dsh-telegram-channel-ru，分支 main）。
> 另一台电脑直接 clone 即可拿到，无需 AOS 本地文件：
>
> `ash
> git clone https://github.com/ciskonc/dsh-telegram-channel-ru.git
> cd dsh-telegram-channel-ru
> # 交接文档：docs/HANDOFF.md
> `
>
> 交接时的代码基线：活动卡改造 `1a79627`；本交接文档随其后的提交分发。
> **实际基线以 `git log -1 origin/main` 为准**（撰写时为 `1bddc9c`，之后可能只有文档提交）。
> 其后的修复请在基线之上叠加。


**撰写时间**：2026-12-19 15:57 +08:00（本机 `Get-Date` 实测；会话消息头显示的日期与本机时钟不一致，以本机为准）

> **时效声明**：文中每一条断言在撰写时为真，此后可能已变化。接手后**任何状态（分支、提交、运行中的实例、npm 包、GitHub 仓库）都应先核查再行动**，不要把本文当作事实来源直接照做。

---

## 一、这是什么项目

`dsh-telegram-channel-zh` —— DeepSeek Harness（DSH）的 Telegram 遥控插件，简体中文独立版。本会话在已有成果（代码审查 + 中文化 + 独立发布改造）之上，**新做了「活动卡」交互改造**（一轮一条消息就地更新），尚未收尾。

| 项 | 值（撰写时） |
|----|-----|
| 项目目录 | `D:\libraries\Desktop\agent\01_PROJECTS\DSH-telegram\` |
| 代码副本 | `D:\libraries\Desktop\agent\01_PROJECTS\DSH-telegram\src\`（git 工作副本） |
| 分支 | `main`（**注意**：早期用过的 `feature/zh-cn` 已合并进 main，工作在 main 上） |
| 最新提交 | 代码基线 `1a79627` feat: 活动卡 —— 一轮一条消息就地更新（cardStyle 三档）；交接文档随其后的提交分发，**实际 HEAD 见 `git log -1 origin/main`** |
| 工作区 | 干净（0 行未提交）；**已全部推送到 GitHub `origin/main`** |
| npm 包 / 插件 id | `dsh-telegram-channel-zh` |
| GitHub 仓库 | `ciskonc/dsh-telegram-channel-ru`（仓库名带 `-ru`，包名带 `-zh`，**刻意不同**，勿混用） |
| 本机安装方式 | `link:` 指向 AOS 工作副本，DSH profile `web`（`C:\Users\Gamer\.dsh\profiles\web`） |

**GitHub 同步状态（撰写时）**：上述全部提交均已推送到 `origin/main`（`ciskonc/dsh-telegram-channel-ru`），另一台电脑 clone 即可获得同一份代码与本文档；**只有 AOS 本地文件（记忆、凭据库、导出目录）不同步**。

**已有产物（不要重写，直接引用）**：
- 代码合规审查报告：`07_EXPORTS/DSH-telegram/DSH-telegram 代码合规审查报告.md`（含 5 高危 / 11 中危 / 架构评估 / 行动清单）
- 中文译本交付说明：`07_EXPORTS/DSH-telegram/中文译本交付说明.md`
- 术语对照表：`07_EXPORTS/DSH-telegram/中文译本交付说明/术语对照表.md`
- CF 反代改造记录（含部署踩坑）：`02_SANDBOX/DSH-telegram/worker/README.md`
- 审查证据脚本与日志：`01_PROJECTS/DSH-telegram/docs/reviews/`

---

## 二、当前卡在哪（最重要）

### 2.1 两个测试失败，且会让整个测试进程挂死

`tests/bridge.test.ts` 里两个用例失败：

```
✖ subagent spawn / steer tool calls are not mirrored, other tools are
✖ a subagent error result is not reported as a tool failure
```

**原因**（已定位，尚未修）：这两个用例断言"普通工具调用会发出一条消息"。活动卡改造后，工具调用改为**收进卡片**，而卡片需要 `turn/start` 才会建卡——虽然已给 `addActivityBlock` 加了"没有卡片就自动建卡"的兜底，且首次建卡是 `await` 的，但断言仍不通过。

**下一步要查的**：
1. 实际 `sent.length` 是多少（1？2？0？）—— 失败详情在测试输出里，**在 101 上重跑一次**拿到（见 §四）
2. 可能原因：测试里 `listener!` 是**同步调用** `onSessionEvent`（async），而 `addActivityBlock` 现在是 async 且被 `await` —— 调用点 `this.addActivityBlock(...)`（在 `tool/call` 分支里）**没有 await**（我只在 `assistant/message` 分支加了 await）。这很可能是根因。

**挂死机制（必须知道）**：这两个用例失败后，`await bridge.stop()` 不会执行 → bridge 的 `pollLoop` 无限循环 → **整个 `npm test` 永不退出**。所以每次跑测试都要带超时保护（如 `Start-Process` + `WaitForExit(150000)`），否则会卡死。

### 2.2 测试执行位置已迁移（本机不再跑）

`system_info.md` 已更新：**自动化测试 / 构建 / 门禁在 192.168.92.101（用户 gamer）上执行**，本机仅做编辑、只读查看与代码审查。

- 该机与 `192.168.5.101` 是**同一台机器的两个地址**（EasyTier 漂移）
- 已保存的 SSH 资源名：`192.168.5.101` → `gamer@192.168.5.101:22`（用 `ssh_connect_profile` 连接）
- 凭据条目 `ssh_101_gamer_password` 在 `04_MEMORY/credentials.json`（**含口令，勿外泄**）
- 本机没有 SSH 私钥（`~/.ssh` 只有 known_hosts），所以 `ssh_connect` 走 key 会失败
- 上一次 `ssh_connect_profile` 调用被中断，**连接是否已建立需先 `ssh_list` / `ssh_inspect` 核查**

**在 101 上跑测试的步骤**（该机是 Linux）：
```bash
git clone https://github.com/ciskonc/dsh-telegram-channel-ru.git   # 或从别处取代码
cd dsh-telegram-channel-ru
git apply <从本机导出的 patch>          # 本机 git diff main > /tmp/x.patch
npm install
npm run check                          # typecheck → build → test → test:lib
```
本机→101 传文件可用 `scp`（密码在凭据库）或先在本机 `git diff main > patch` 再传。

### 2.3 未完成的功能项

| 项 | 状态 |
|----|------|
| `client/client.js` 的设置页加 `cardStyle` 下拉 | **未做**（子 Agent 失败，无改动）。需三语字典各加 5 个键（`cardStyle` / `cardStyleHint` / `cardStyleFull` / `cardStyleCompact` / `cardStyleMinimal`）+ `baselineOf` / `dirty` / 保存三处接入。照抄现有 `rendering` 的 select 写法 |
| 活动卡的新测试 | **未写**（ponytail 规则要求新逻辑留小测试） |
| `cardStyle` 配置的单元测试 | 未写（`tests/config.test.ts` 里 `Config` 字段集合断言需加 `cardStyle`，见 §五） |
| 全量门禁复跑 | 未跑（须在 101 上） |

---

## 三、已完成、不必重做的东西

按提交引用，不重复内容：

| 提交 | 内容 |
|------|------|
| `1a79627` | 活动卡机制（三档 cardStyle、打字机流式、工具摘要、指标行） |
| `36ea0fb` | 子代理识别改用 `delegationDepth`（重复推送的真正根因） |
| `2e0248b` | 历史页 markdown 渲染、表格支持、完成通知去抖 |
| `e6ea9d1` | P1 轮询毒丸 + 网络重试 |
| `2c4ef83` | 磁盘目录加载不再被 `agents.get` 拖垮（125s → <1s） |
| `ef676e4` | 独立发布改造（包名 `dsh-telegram-channel-zh`） |
| `868d6eb` | 中文化（界面文案 + 客户端 zh 字典 + 全部文档 + 121 处测试断言） |

**CF Worker `tg-proxy` 已线上生效**（`https://tg.tan0.me`，getUpdates timeout 压到 10s）。原版备份与部署踩坑见 `02_SANDBOX/DSH-telegram/worker/README.md`。

---

## 四、接手后的第一步（按顺序）

1. **核查状态**：`git -C 01_PROJECTS/DSH-telegram/src log --oneline -3`、`git status`、`ssh_list`（连接是否存在）、DSH 实例数（`Get-CimInstance Win32_Process -Filter "Name='node.exe'" | ? { $_.CommandLine -match 'dsh/lib/bin.js web' }`）
2. **拿到测试失败详情**：在 101 上跑 `npm test`（带超时保护），看两个失败用例的实际 `sent.length`
3. **修 `tool/call` 分支的 await**：`this.addActivityBlock(...)` → `await this.addActivityBlock(...)`（`onSessionEvent` 是 async，应该能 await）
4. **补 `client/client.js` 的设置页**（§2.3）
5. **补测试**：活动卡行为（建卡/节流/编辑失败降级/三档渲染）+ `cardStyle` 配置解析 + `tests/config.test.ts` 的 Config 字段集合加 `cardStyle`
6. **在 101 上跑全量门禁**：`npm run check` + `npm run test:browser`
7. **提交**，然后**让用户自己重启 DSH**（见 §五）

---

## 五、环境约束与陷阱（血泪，务必遵守）

### 5.1 不得擅自重启现网 DSH

用户已两次为此纠正（已记入 `04_MEMORY/user/user_corrections.md`）：
- 「你为啥老把你自己杀掉 你测试要用独立环境」
- 「你又把自己的dsh干没了」

**规则**：现网 3080 实例与其 profile **只读**。需要重启时**只给命令让用户自己执行**。已备好幂等脚本：

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File C:\Users\Gamer\.dsh\restart-dsh.ps1
```

它做：停掉**所有** dsh web 实例 → 等 3080 释放（**多等 3 秒**，端口刚释放就绑定会失败）→ 起一个新实例 → 把 stdout/stderr 写到 `~/.dsh/dsh-web.log` → 打印实例数。

### 5.2 多个 dsh 实例会抢同一个 Telegram bot

起第二个实例时，若 3080 被占用，新进程**虽绑不上端口，仍会加载插件并轮询同一个 bot** → 两个实例 offset 互相回退 → 同一条更新被处理两次 → **重复推送 + 消息被抢**。这是本次会话最顽固的问题之一。**任何时候只应有一个 dsh 实例。**

### 5.3 `read` 工具会吞字符

`read` 显示 `>`、`&&`、`}` 等字符时可能失真（本次会话因此误判了好几处代码"被破坏"，实际文件是好的）。**判断代码是否真的坏了，用 `node` 读文件打印 JSON.stringify**，不要只信 `read` 的渲染。

### 5.4 本机已知不适配项

- `npm run clean` 在 Windows 失败（脚本是 Unix 的 `rm -rf lib`）→ 手工删 `lib/`
- `npm run test:browser` 在 Windows 需设 `$env:CHROME_PATH`（Playwright chromium 路径），否则**静默跳过**（退出码 0 但没跑）
- 本机 `git` 的 `core.autocrlf=true`（系统级）→ 工作区行尾是 CRLF，`lib/` 会出现大量 stat 噪音（内容其实一致）

### 5.5 DSH 0.2.2-rc.5 的两个关键事实（实测得出）

1. **`assistant/chunk` 事件运行时存在，但类型联合 `@deepseek-ai/dsh-session` 里没有** —— 它携带文本增量，是"打字机"效果的数据来源（插件原本只处理推理增量、丢弃文本增量）。本会话已改为累积文本增量，并加了 `debugLog` 采样 chunk 形状（`ctype`/`btype`），**首次运行后应去 `~/.dsh/telegram-channel-debug.log` 确认 chunk 的真实形状**。
2. **实时 session 视图里没有 `origin` 字段，只有 `delegationDepth`**（`origin:'subagent'` 只存在于磁盘会话记录）。上游只认 `origin` → 169 个子代理全漏判 → 重复推送。已改为双判。

---

## 六、suggested skills

接手后按需调用：

| 技能 | 何时用 |
|------|--------|
| `ponytail` | 继续做活动卡/设置页/测试时保持"最小完整改动"，不要过度设计（本项目已有两处 `ponytail` 风格的取舍记录） |
| `ponytail-review` | 活动卡改造提交后做一次质量审查（节流、错误路径、并发） |
| `dsh-doc` | 需要查 DSH 插件/slot/`@deepseek-ai/dsh-session` 事件契约时 |
| `webapp-testing` / `playwright-cli` | 需要在浏览器里验证 Web 设置页的 `cardStyle` 下拉时 |
| `client-doc-guidelines` | 若要为本次改造写对外说明文档 |

---

## 七、敏感信息（已脱敏，不要写进任何文件）

- Telegram bot token、npm token、SSH 口令：均在 `04_MEMORY/credentials.json`（唯一存储点）与 `~/.dsh/.credentials.yaml`，**不得**写入仓库、文档、日志或提交信息
- CF API Token：同在凭据库；`tg-proxy` 的部署命令见 `02_SANDBOX/DSH-telegram/worker/README.md`（里面不含 token）
- `~/.dsh/profiles/web/cordis.patch.yml` 里有明文 token（DSH 的 `role('secret')` 只保护浏览器读取，不保护磁盘）
