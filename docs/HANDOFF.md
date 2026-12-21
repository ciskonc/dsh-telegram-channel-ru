# 交接文档 — DSH-telegram 插件改造

**撰写时间**：2026-12-21 20:00 +08:00（取代 10:28 版；更新为方案 C 私聊话题模式上线 + 收尾修复后的当前真相）

> **时效声明**：文中每一条断言在撰写时为真，此后可能已变化。接手后**任何状态（分支、提交、运行中的实例、npm 包、GitHub 仓库）都应先核查再行动**，不要把本文当作事实来源直接照做。
>
> 本文随仓库分发（`ciskonc/dsh-telegram-channel-ru`，`main`）：`git clone` 后路径为 `docs/HANDOFF.md`（AOS 本机为 `01_PROJECTS/DSH-telegram/src/docs/HANDOFF.md`）。**实际基线以 `git log -1 origin/main` 为准**（撰写时为 `10af3dd`）。成果细节以 `STATUS.md`、`CHANGELOG.md` 与提交历史为准，本文不重复。

---

## 一、这是什么项目

`dsh-telegram-channel-zh` —— DeepSeek Harness（DSH）的 Telegram 遥控插件，简体中文独立版。

| 项 | 值（撰写时） |
|----|-----|
| 代码副本（AOS） | `01_PROJECTS/DSH-telegram/src/`（git 工作副本） |
| 分支 / HEAD | `main` = `origin/main` @ `10af3dd`（方案 C 话题模式收尾修复 2；已推送，工作树仅 `lib/` 行尾 stat 噪声） |
| npm 包 / 插件 id | `dsh-telegram-channel-zh` **v0.15.0**（**tag 与 npm 首包发布暂缓**，待 npm 账号解封） |
| GitHub 仓库 | `ciskonc/dsh-telegram-channel-ru`（仓库名 `-ru`、包名 `-zh`，**不可混用**） |
| 当前部署 | 101（Manjaro）web profile，`github:` 安装，bot `@gamerwechat_bot`，`pushMode: edit`，**`topicsMode: true`**，DSH **0.3.0-rc.4**；插件 **0.15.0**（2026-12-21 19:24–19:25 重装 `10af3dd` 完成，dsh-web.service active、settings/info running:true） |
| 门禁 | typecheck（src + tests 双 tsconfig）/ build / **408** 测试（407 通过 + 1 跳过）/ test:lib 3 项 全绿；test:browser **38** 项需 `CHROME_PATH`（本轮未跑） |

部署与 hosts 绑定的完整事实见 `01_PROJECTS/DSH-telegram/STATUS.md`「当前部署（101）」。

---

## 二、本轮（2026-12-20 ~ 12-21）做完的事

### 2.1 对抗审查驱动的集中改造（0.15.0 发版准备，已完成）

按 Track 组织，全部已合入 `main`（收尾于 `edbf436`，其后为 0.15.0 发版准备/101 部署文档提交）：

| Track | 内容 | 关键提交 |
|------|------|------|
| A | 设置页 HTTP 安全加固（H3 + M11）+ client.js M10 二次确认/红色警示 + H4 usersHint 三语 | `2b7237d` |
| B1 | 仅应答私聊（H5）+ `allowAllUsers` 身份校验加固（M10 插件侧） | `44d5638` |
| B2 | 热重载写截断（M1）+ 调用/下载超时与并发加固（M2） | `eecb845` |
| B3 | 绑定文件原子写 + .bak 损坏恢复 + people 30 天 TTL/上限（M5） | `78737c7` |
| B4 | 通知归属校验 + 不透明 nonce 操作按钮 + 问答/审批广播收敛（H4） | `086c7cf` |
| B5a | 选择器回调全面 token 化，移除 legacy `me:`/`bind:`（M6） | `b72c2d1` |
| B5b | HTML 先渲染后分块（M7）+ `/newproject` 路径语法与目录预检（M3） | `279d6a7` |
| B6 | configSignature 去明文 token、spoilerBlock 统一转义、无界 Map 加上限 | `322ff08` |
| C | status/models/catalog 磁盘路径单测补齐 | `47d9b26` |
| E | package-lock 版本同步至 0.14.0 + 版本一致性测试 | `c8673c0` |
| F | 发布前必改（PUBLISH.sh 令牌变量、CI action SHA）+ 部署前加固（凭据落盘、/tmp PID、Invoke-Stop 限定 profile） | `5ac0e3c` |
| R | `bridge.ts` 三阶段拆分：4319 → **1100 行**（其中非空行 980），拆出 18 个职责模块（行为不变） | 阶段 1–3 系列 + 合并 `5e3de38` |
| P2 | 终审小修：resolve 限速桶有界、群聊丢弃一次性 warn、approvals GUI 失败分支 detach、tests 纳入 strict typecheck、H4 测试固定 sleep 改轮询、README `/notify` 措辞 | `ea6c85a`…`8537f9f`，合并 `edbf436` |
| 文档 | README/CHANGELOG/AGENTS/BUILD/UPSTREAM/HANDOFF/PROJECT-NOTES 同步（本轨道） | 已合入 main（`0704c6c`） |

**行为变化（发版时需重点告知用户）**：`/notify` 默认范围改为 `bound`（`/notify every` 显式开启）；旧版按钮（无 token 的 `ws:`/`sid:`/`bind:` 等）一次性失效；`settings/resolve` 上游错误从 200 改为 502；群聊一律静默丢弃；绑定聊天即使在 `/notify off` 下仍收审批（有意取舍）。完整清单见 `CHANGELOG.md`「0.15.0」。

### 2.2 方案 C「私聊话题式会话」上线 + 收尾修复（2026-12-21，已完成）

调研 → 方案 v2（2 席 qwen 对抗审查吸收）→ 阶段 0 可行性实测全过 → 三阶段实施 → 合并推送 → 部署 101 → 真机 E2E + 收尾修复。提交链：

| 提交 | 内容 |
|------|------|
| `0b87c53` | 阶段 1：client thread 支持、topic-key helpers、topicsMode 配置 |
| `f7348a8` | 阶段 2：convKey 状态迁移、threadId 出站、H4 话题匹配 |
| `24cc52c` | 阶段 3：topics 工作台、总览板、激活/迁移/改名、D14、文档（400 测试） |
| `355be63` | 收尾修复 1：总览内 `/board` 改即时 `refreshBoardNow`；`flushBoard` 编辑失败/板消息丢失降级重发并更新 boardMessageId、not modified 静默；`/sessions`→`sid:` 冲突绑定集成测试 |
| `10af3dd` | 收尾修复 2（当前 tip）：已完成态话题图标 `✅`→`🏁`（U+1F3C1）；activate 时 `normalizeLegacyIcons` 把旧 state icon `✅` 归一化为 `🏁` 并 editForumTopic 改名 + 刷板 |

功能：私聊话题式会话（Bot API 10.5），`topicsMode:true`；每个 DSH 会话对应一个私聊 topic；总览话题「📌 DSH 总览」内含状态板（会话行 + 「打开话题」深链按钮 + ➕ 新话题）。方案/调研/阶段 0/实施/E2E 证据路径见 `01_PROJECTS/DSH-telegram/docs/working/handoff-20261221-2000.md` 与 `docs/reviews/topics-followups_20261221/`。

**状态图标定案**（真机实测，headless Telegram Web K 版）：已完成 **🏁**、闲置 ⚪、运行中 🟢、出错 ⚠️、归档 📁、总览 📌。`✅`(U+2705)/`✔`(U+2714)/`☑️`(U+2611) **不被 Telegram 识别为 topic icon**（API ok 但 Web 降级为文字头像、符号从标题消失）。

**模块结构（Track R 拆分后 + 话题模式）**：`bridge.ts`（公开 API 与装配）+ `update-router.ts`（命令分发）+ `pickers.ts` + `notice-actions.ts` + `questions.ts`/`approvals.ts` + `render.ts` + `polling.ts` + `bindings-store.ts` + `workspace-path.ts` + `session-ops.ts` + `history-page.ts` + `activity-card.ts` + `media.ts` + `event-mirror.ts` + `host-api.ts` + `heartbeat.ts` + `bounded.ts`/`content.ts` + **`topics.ts`**（私聊话题工作台，Bot API 10.5）+ `topic-key.ts`（convKey/ChatRef 纯函数）等。职责详见 README「代码结构」。

---

## 三、尚未完成 / 下一步（均为待用户决策或授权项）

1. **NO_ADAPTER 受阻（环境问题，非话题 bug）**：101 新 web profile 的 `llm-pi-ai.providers` 是 `minimax-cn` + `yijing`，**没有 `diy`**；Greeting 旧绑定会话 provider=diy → 发消息报 `no adapter registered for provider "diy" NO_ADAPTER`。**待用户决策**：① Web UI（3080）手动切 yijing 模型；② 从 `~/.dsh/profiles/web.bak-sync-20261221-1624` 补回 diy provider 配置（需先核对凭据）；③ 插件适配 DSH 0.3 模型目录（见下条）；④ 暂缓挂账。
2. **`/model` 对 DSH 0.3 的兼容缺口**：插件 `src/models.ts` 的 `loadSessionModels` 依赖 `sessionController.modelCatalog`；DSH 0.3.0-rc.4 无该 API（`dsh-api-session-controller` 只有 `selectModel`），0.3 Web UI 改用 `modelDirectories` 服务 + `remote.models` 远程接口。peer 范围虽写支持 `^0.3.0-rc.1`，此项未适配。**属新兼容性任务，须先调研/方案/审查**，与 `10af3dd` 修复无关。
3. **tag 与 npm 首包发布（暂缓）**：npm 账号待解封（`npm whoami` 返回 ENEEDAUTH）；首次发布必须手动 `npm publish --provenance --access public`（Trusted Publisher 只能为「已存在」的包配置），之后绑定 Trusted Publisher，再打 tag `v0.15.0` 走 CI 验证。均需用户授权。见 `docs/PROJECT-NOTES.md` §3。
4. **补测**：E5 广播观察（需非绑定会话完成事件）、深链手机端（仅 Web 实测）、状态流转 🟢→🏁 真机轮询（单测已覆盖替代）、pushMode 三档用户实测反馈。
5. **101 的 hosts 优选 IP 绑定**「有合规风险、无故障转移」：见 `01_PROJECTS/DSH-telegram/STATUS.md` 同名小节（含回滚命令与风险）；去留需用户决策。
6. `.gitattributes` 与 CI `pull_request` 触发——**已评估，本轮均不加**：新增 `* text=auto eol=lf` 会使大量已入库文件（尤其 `lib/` 构建产物与文档）在后续 renormalize/checkout 时出现行尾差异噪音，且 Windows 上 tsc 输出行尾随平台，收益小于风险；给 `publish.yml` 加 `pull_request` 触发会让任意 PR 都跑发布链路，风险大于收益。行尾一致性继续用 `git diff --ignore-cr-at-eol` 判定。

---

## 四、接手后第一步（按顺序）

1. **核查状态**：
   ```powershell
   git -C 01_PROJECTS/DSH-telegram/src log --oneline -3
   git -C 01_PROJECTS/DSH-telegram/src status --porcelain=v1 -b
   ```
   `ssh_list` 查 101 连接；101 上 `systemctl --user is-active dsh-web.service`；`curl -s http://127.0.0.1:3080/plugins/dsh-telegram-channel-zh/settings/info` 确认 `running: true` 与 bot 身份（注意：该路由现有插件门禁，直接 curl 可能因缺 Host/自定义头被 403，属预期）。
2. 读 `01_PROJECTS/DSH-telegram/STATUS.md` 的「当前部署（101）」「方案 C」与「待办」，以及 `docs/working/handoff-20261221-2000.md`，确认用户要做的下一项（当前受阻项 = NO_ADAPTER 替代方案决策）。
3. 若要改代码：先读 `AGENTS.md`（仓库规则）与 `docs/PROJECT-NOTES.md`（发布/维护）；改完 `npm run check`（本机）+ `npm run test:browser`（设 `CHROME_PATH`）。
4. 若要部署：**先征得用户同意推送** `origin/main`；101 上 `GIT_CONFIG_GLOBAL=/dev/null dsh plugin --profile web remove dsh-telegram-channel-zh` 再 `add github:ciskonc/dsh-telegram-channel-ru`；`systemctl --user restart dsh-web.service`（需用户同意）。
5. 若配置里仍有 `cardStyle` 字段：它已从 `Config` Schema 删除，**改为 `pushMode`**（101 已改为 `edit`）；话题模式开关为 `topicsMode`（101 已 `true`）。

---

## 五、环境约束与陷阱（务必遵守）

1. **不得擅自重启现网 DSH**（用户两次纠正）。101 的 DSH 由 systemd user unit `dsh-web.service` 管理；重启前先征得用户同意。本机（GAMER_WORK，Windows）未装该插件，**不要重启本机 DSH**。
2. **101 的 git 全局配置把 `github.com` 重写到 `gitclone.com`（502）**：安装/重装插件必须 `GIT_CONFIG_GLOBAL=/dev/null dsh plugin --profile web add github:ciskonc/dsh-telegram-channel-ru`。
3. **同一个 bot 只能有一个 `getUpdates` 轮询方**：多实例会 409 / 重复推送。当前 101 是唯一 poller；上一台 Windows 电脑若也装了该插件，先停掉。
4. **测试执行位置**：2026-12-19 用户裁决，自动化测试 / 构建 / 门禁可在**本机（GAMER_WORK，Windows）**执行；101 方案已作废（`system_info.md`）。`npm test` 必须看退出码；`npm run test:browser` 在 Windows **必须设 `$env:CHROME_PATH`**，否则静默跳过（退出码 0 但没跑）；若 headless chrome 泄漏占满导致 `spawnSync ETIMEDOUT`，清掉 `HeadlessChrome` 残留进程再跑。
5. **行尾**：仓库无 `.gitattributes`，`core.autocrlf=true` → 检出为 CRLF，`lib/` 有大量 stat 噪音；内容是否一致用 `git hash-object` / `git diff --ignore-cr-at-eol` 判定。提交前如 `lib/` 出现纯行尾改动，用 `git checkout -- lib/` 复位；**只提交目标文件，不要 add 噪声**。
6. **101 hosts 绑定**：`/etc/hosts` 有 `104.21.42.212 tg.tan0.me`（落 SIN）；备份 `/etc/hosts.bak-20261219-2315`；改 hosts 或回滚需 sudo，重启 `dsh-web.service` 后再验证。⚠️ 违反 Cloudflare ToS §2.2.1(b)，账号级风险自担。
7. **101 插件配置**：`~/.dsh/profiles/web/cordis.patch.yml` 的 `dsh-telegram-channel-zh` 条目（token / baseUrl `https://tg.tan0.me` / users `575885664` / `pushMode: edit` / `topicsMode: true`）；备份见 `STATUS.md`「配置备份」。`~/.dsh/telegram-channel-bindings.json` 存 topics 状态（overviewThreadId/bySession/boardMessageId）。
8. **DSH 0.3.0-rc.4 实测事实**：无 `modelCatalog`（`dsh-api-session-controller` 只有 `selectModel`）；0.3 Web UI 模型选择用 `modelDirectories` 服务 + `remote.models`。插件 `/model` 在此宿主存在兼容缺口（见三.2）。历史 0.2.2-rc.5 事实：`assistant/chunk` 运行时存在但不在类型联合里；实时 session 视图只有 `delegationDepth`、没有 `origin`。
9. **`pushMode` 语义**：`stream` 模式回复立刻发送（不经卡片）；`result` / `edit` 在 `turn/end` 才发结果。测试断言「assistant 消息立即出现」时必须显式传 `pushMode: 'stream'`（示例见 `tests/bridge.test.ts`、`tests/reasoning.test.ts`）。
10. **Telegram Web K 版测试方法**：侧栏话题行需**真实指针点击**（evaluate `a.click()` 不生效）；话题切换后 DOM/预览可能滞后；判定必须用当前视图顶部标题 + 侧栏 active + 101 state + 硬证据（href/state/sha256），不能凭推断或过期列表。上一轮「方向 B 冲突检测严重回归」即此因误判，已撤回（见 `docs/reviews/topics-followups_20261221/04-e2e-final-verdict.md`）。
11. **设置路由门禁**：`settings/{info,resolve}` 现有 Host 白名单 + origin 比较 + 自定义头 `x-dsh-telegram-settings: 1`；调试时直接 curl 不带这些头会 403，属预期而非故障。

---

## 六、suggested skills

接手后按需调用：

| 技能 | 何时用 |
|------|--------|
| `ponytail` | 改插件代码时保持最小完整改动 |
| `ponytail-review` | 改动提交后做质量审查（并发 / 节流 / 错误路径） |
| `dsh-doc` | 查 DSH 插件 / slot / `@deepseek-ai/dsh-session` 事件契约（尤其 /model 适配 0.3） |
| `webapp-testing` / `playwright-cli` | 在浏览器里验证设置页与 Telegram Web（headless，勿碰用户 Chrome） |
| `client-doc-guidelines` | 写对外说明文档 |

---

## 七、敏感信息（已脱敏，不要写进任何文件）

- Telegram bot token、npm token、SSH 口令：均在 `04_MEMORY/credentials.json`（AOS 唯一凭据库，**不在仓库同步范围**）与 101 的 `~/.dsh/profiles/web/cordis.patch.yml`（token 明文，DSH 的 `role('secret')` 只保护浏览器读取，不保护磁盘）。
- Cloudflare API Token：同在凭据库；`tg-proxy` 部署见 `02_SANDBOX/DSH-telegram/worker/README.md`（**该文件仅在上游电脑的 AOS 本地**，AOS `.stignore` 排除 `02_SANDBOX`，本机/101 看不到）。
- 任何文档、日志、提交信息中**不得**出现真实 token。

---

## 附：相关产物（路径引用）

- 状态与部署：`01_PROJECTS/DSH-telegram/STATUS.md`；交接：`docs/working/handoff-20261221-2000.md`
- 项目规则（AOS）：`01_PROJECTS/DSH-telegram/AGENTS.md`；仓库规则：`AGENTS.md`
- 发布与维护：`docs/PROJECT-NOTES.md`；构建测试：`BUILD.md`；版本历史：`CHANGELOG.md`
- 方案与证据：`docs/working/20261221_方案C_私聊话题式会话_实施方案.md`、`docs/reviews/topics-followups_20261221/`、`07_EXPORTS/DSH-telegram/`（含 5 高危 / 11 中危 / 行动清单）
- 术语表：`01_PROJECTS/DSH-telegram/solution/术语表.md`