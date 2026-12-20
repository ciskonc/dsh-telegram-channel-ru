# 交接文档 — DSH-telegram 插件改造

**撰写时间**：2026-12-20 16:49 +08:00

> **时效声明**：文中每一条断言在撰写时为真，此后可能已变化。接手后**任何状态（分支、提交、运行中的实例、npm 包、GitHub 仓库）都应先核查再行动**，不要把本文当作事实来源直接照做。
>
> 本文随仓库分发（`ciskonc/dsh-telegram-channel-ru`，`main`）：`git clone` 后路径为 `docs/HANDOFF.md`（AOS 本机为 `01_PROJECTS/DSH-telegram/src/docs/HANDOFF.md`）。**实际基线以 `git log -1 origin/main` 为准**（撰写时为 `434f7c7`）。成果细节以 `STATUS.md`、`CHANGELOG.md` 与提交历史为准，本文不重复。

---

## 一、这是什么项目

`dsh-telegram-channel-zh` —— DeepSeek Harness（DSH）的 Telegram 遥控插件，简体中文独立版。

| 项 | 值（撰写时） |
|----|-----|
| 代码副本（AOS） | `01_PROJECTS/DSH-telegram/src/`（git 工作副本） |
| 分支 / HEAD | `main` @ `434f7c7`，已推送到 `origin/main`，工作区干净 |
| npm 包 / 插件 id | `dsh-telegram-channel-zh` v0.14.0（版本号未随 0.14.0 后提交递增） |
| GitHub 仓库 | `ciskonc/dsh-telegram-channel-ru`（仓库名 `-ru`、包名 `-zh`，**不可混用**） |
| 当前部署 | 101（Manjaro）web profile，`github:` 安装，bot `@gamerwechat_bot`，`pushMode: edit` |
| 门禁 | typecheck / build / **142** 测试 / test:lib 3 项 / test:browser **27** 项 全绿 |

部署与 hosts 绑定的完整事实见 `01_PROJECTS/DSH-telegram/STATUS.md`「当前部署（101）」。

---

## 二、上一轮（2026-12-19 ~ 12-20）做完的事

按提交引用，不重述内容：

| 提交 | 内容 |
|------|------|
| `01f46e3` | 修复无 `turn/start` 时工具调用与推理被丢弃；补活动卡与 `pushMode` 前身的测试 |
| `b5b54e3` | 设置页加 `cardStyle` 下拉（**已被 `434f7c7` 的 `pushMode` 取代**） |
| `434f7c7` | **pushMode 三模式重构**：修复重复推送 / 工具调用乱序 / Markdown 原样上屏 |
| `1a79627`（更早） | 活动卡改造（打字机、`cardStyle` 三档）——本轮已改造成三模式 |

**pushMode 三模式（配置键，取代 `cardStyle`）**：

- `edit`（默认）：`turn/start` 发一条**静音**过程卡并就地编辑；`turn/end` 发一条**通知**消息放最终结果（Markdown 渲染），然后**删除**过程卡
- `result`：过程卡只挂一行状态，结束才发结果
- `stream`：不发卡；每个工具调用 / 推理各一条独立消息，结果单独一条

其他同轮变更：`markdownToHtml` 补标题（→粗体）与列表（→圆点）；`client.ts` 的 `sendMessage` 加 `disableNotification`、新增 `deleteMessage`；设置页「推送方式」下拉（三语字典各 5 键）。

---

## 三、尚未完成 / 下一步

1. **用户实测 pushMode 三档**：部署到 101 后只发过通知（message_id 224），**尚未收到用户反馈**；`edit` 的过程消息删除时机、`stream` 是否太刷屏待观察。
2. **安全缺陷 H3–H5 未修**（H1 安装源、H2 轮询毒丸已修）：见 `07_EXPORTS/DSH-telegram/` 审查报告与 `docs/PROJECT-NOTES.md` §5。
3. **npm 首包未发布**（2026-12-12 起：npm 账号暂不可发布新包）；GitHub 安装可用。见 `docs/PROJECT-NOTES.md` §3。
4. `bridge.ts` 拆分为 4319 行（2026-12-20 实测）、`status.ts` / `models.ts` / `catalog.ts` 磁盘路径单测。
5. 101 的 hosts 优选 IP 绑定「有合规风险、无故障转移」：见 `STATUS.md` 的同名小节（含回滚命令与风险）。
6. 仓库 `package-lock.json` 版本号仍为 0.13.2（`package.json` 0.14.0）——既有不一致，未修。
7. `docs/PROJECT-NOTES.md` §5 待办里 `settings/info` 同源校验：`resolve` 已有同源校验，`info` 仍无鉴权（H3 未修）。

---

## 四、接手后第一步（按顺序）

1. **核查状态**：
   ```powershell
   git -C 01_PROJECTS/DSH-telegram/src log --oneline -3
   git -C 01_PROJECTS/DSH-telegram/src status --porcelain=v1 -b
   ```
   `ssh_list` 查 101 连接；101 上 `systemctl --user is-active dsh-web.service`；`curl -s http://127.0.0.1:3080/plugins/dsh-telegram-channel-zh/settings/info` 确认 `running: true` 与 bot 身份。
2. 读 `STATUS.md` 的「当前部署（101）」与「待办」，确认用户要做的下一项。
3. 若要改代码：先读 `src/AGENTS.md`（仓库规则）与 `docs/PROJECT-NOTES.md`（发布/维护）；改完 `npm run check`（本机）+ `npm run test:browser`（设 `CHROME_PATH`）。
4. 若要部署：**先征得用户同意推送** `origin/main`；101 上 `GIT_CONFIG_GLOBAL=/dev/null dsh plugin --profile web remove dsh-telegram-channel-zh` 再 `add github:ciskonc/dsh-telegram-channel-ru`；`systemctl --user restart dsh-web.service`（需用户同意）。
5. 若配置里仍有 `cardStyle` 字段：它已从 `Config` Schema 删除，**改为 `pushMode`**（101 已改为 `edit`）。

---

## 五、环境约束与陷阱（务必遵守）

1. **不得擅自重启现网 DSH**（用户两次纠正）。101 的 DSH 由 systemd user unit `dsh-web.service` 管理；重启前先征得用户同意。本机（GAMER_WORK，Windows）未装该插件，**不要重启本机 DSH**。
2. **101 的 git 全局配置把 `github.com` 重写到 `gitclone.com`（502）**：安装/重装插件必须 `GIT_CONFIG_GLOBAL=/dev/null dsh plugin --profile web add github:ciskonc/dsh-telegram-channel-ru`。
3. **同一个 bot 只能有一个 `getUpdates` 轮询方**：多实例会 409 / 重复推送。当前 101 是唯一 poller；上一台 Windows 电脑若也装了该插件，先停掉。
4. **测试执行位置**：2026-12-19 用户裁决，自动化测试 / 构建 / 门禁可在**本机（GAMER_WORK，Windows）**执行；101 方案已作废（`system_info.md`）。`npm test` 必须看退出码；`npm run test:browser` 在 Windows **必须设 `$env:CHROME_PATH`**，否则静默跳过（退出码 0 但没跑）；若 headless chrome 泄漏占满导致 `spawnSync ETIMEDOUT`，清掉 `HeadlessChrome` 残留进程再跑。
5. **行尾**：仓库无 `.gitattributes`，`core.autocrlf=true` → 检出为 CRLF，`lib/` 有大量 stat 噪音；内容是否一致用 `git hash-object` / `git diff --ignore-cr-at-eol` 判定。
6. **101 hosts 绑定**：`/etc/hosts` 有 `104.21.42.212 tg.tan0.me`（落 SIN）；备份 `/etc/hosts.bak-20261219-2315`；改 hosts 或回滚需 sudo，重启 `dsh-web.service` 后再验证。⚠️ 违反 Cloudflare ToS §2.2.1(b)，账号级风险自担。
7. **101 插件配置**：`~/.dsh/profiles/web/cordis.patch.yml` 的 `dsh-telegram-channel-zh` 条目（token / baseUrl `https://tg.tan0.me` / users `575885664` / `pushMode: edit`）；备份 `.bak-pre-telegram-20261219`、`.bak-pre-token-20261219`、`.bak-pre-pushmode-20261220`。
8. **DSH 0.2.2-rc.5 两个实测事实**：`assistant/chunk` 运行时存在但不在 `@deepseek-ai/dsh-session` 类型联合里；实时 session 视图只有 `delegationDepth`、没有 `origin`（子代理判断用双判）。
9. **`pushMode` 语义**：`stream` 模式回复立刻发送（不经卡片）；`result` / `edit` 在 `turn/end` 才发结果。测试断言「assistant 消息立即出现」时必须显式传 `pushMode: 'stream'`（示例见 `tests/bridge.test.ts`、`tests/reasoning.test.ts`）。

---

## 六、suggested skills

接手后按需调用：

| 技能 | 何时用 |
|------|--------|
| `ponytail` | 改插件代码时保持最小完整改动 |
| `ponytail-review` | 改动提交后做质量审查（并发 / 节流 / 错误路径） |
| `dsh-doc` | 查 DSH 插件 / slot / `@deepseek-ai/dsh-session` 事件契约 |
| `webapp-testing` / `playwright-cli` | 在浏览器里验证设置页（`pushMode` 下拉等） |
| `client-doc-guidelines` | 写对外说明文档 |
| `no-prose` | 整理或新增 Agent 面向文档时 |

---

## 七、敏感信息（已脱敏，不要写进任何文件）

- Telegram bot token、npm token、SSH 口令：均在 `04_MEMORY/credentials.json`（AOS 唯一凭据库，**不在仓库同步范围**）与 101 的 `~/.dsh/profiles/web/cordis.patch.yml`（token 明文，DSH 的 `role('secret')` 只保护浏览器读取，不保护磁盘）。
- Cloudflare API Token：同在凭据库；`tg-proxy` 部署见 `02_SANDBOX/DSH-telegram/worker/README.md`（**该文件仅在上游电脑的 AOS 本地**，AOS `.stignore` 排除 `02_SANDBOX`，本机/101 看不到）。
- 任何文档、日志、提交信息中**不得**出现真实 token。

---

## 附：相关产物（路径引用）

- 状态与部署：`01_PROJECTS/DSH-telegram/STATUS.md`
- 项目规则（AOS）：`01_PROJECTS/DSH-telegram/AGENTS.md`；仓库规则：`src/AGENTS.md`
- 发布与维护：`src/docs/PROJECT-NOTES.md`；构建测试：`src/BUILD.md`；版本历史：`src/CHANGELOG.md`
- 代码合规审查报告：`07_EXPORTS/DSH-telegram/`（含 5 高危 / 11 中危 / 行动清单）
- 审查证据脚本与日志：`01_PROJECTS/DSH-telegram/docs/reviews/`
- 术语表：`01_PROJECTS/DSH-telegram/solution/术语表.md`
