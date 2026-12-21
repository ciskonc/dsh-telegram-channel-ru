# 版本历史

格式遵循 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，版本号遵循 SemVer。

## 未发布

### 新增

- **私聊话题模式（`topicsMode`，Bot API 10.5）**：开启后私聊变为话题式工作台——
  每个会话一个话题（状态 emoji 话题名 🟢/🏁/⚪/⚠️/📁；Telegram 话题图标
  不识别 ✅，完成态用 🏁）+ 固定「📌 DSH 总览」话题
  （状态板：最多 8 行会话 + 「打开话题」深链按钮 + 「➕ 新话题」）。新模块
  `src/topics.ts`（工作台编排：激活/回退、D8 旧绑定迁移、改名节流、`tb:` 回调）
  与 `src/topic-key.ts`（convKey/ChatRef 纯函数）；所有「会话级」状态键从
  `String(chatId)` 升级为 `chatId:threadId`（convKey），出站发送携带
  `message_thread_id`；H4 nonce 校验升级为 chatId+threadId 双匹配；新增 `/board`
  命令与 `topicsMode` 配置（Web 设置页三语开关）。默认关闭，行为与普通私聊一致。
- **`/model` 仅会话切换适配 DSH 0.3 + 新增 `/model_global`**：`/model` 改走仅会话
  写原语（公开 `sessionController.resolveAgent` + `llm` 校验 + `agent.model.select`），
  仅改当前会话模型、绝不触碰部署全局默认；移除旧 `apiProxy.sessions.models/selectModel`
  与 `sessionController.modelCatalog/selectModel` 路径（旧宿主回「不支持，请升级 0.3」
  提示，零写入、不解绑）。新增 `/model_global`（独立 `src/global-default.ts` /
  `src/global-model.ts`）：二次确认修改部署全局默认模型，含部署级串行队列（超时覆盖
  校验+保存+回读、超时后冻结防倒序覆盖）、基线漂移检测、回读确认、结构化审计；
  `allowAllUsers=true` 时停用。新模块 `src/models.ts`（仅会话写原语 + 错误文案映射）。

### 修复

- **`/history` 陈旧游标**：同一会话第二次及以后发送 `/history`（不带 beforeSeq，
  即要最新页）时，复用首次翻页留下的旧日志游标，导致永远只显示最初那一页旧历史，
  看不到最近回合。现仅「⬅ 更早」翻页（beforeSeq 已知）才复用快照游标，最新页一律
  经 `sessionQuery.observeSession()` 现取当前游标（`src/history-page.ts`）。
- **edit 模式保留推理过程**：`pushMode: edit`（打字机过程卡）下，过程卡在 `turn/end`
  被删除，快回合（无工具调用）的推理块节流编辑来不及显示即随卡消失，用户完全看不到
  思考文字。现过程卡在每回合收集推理折叠块副本，`turn/end` 删卡后先把「🧠 推理过程」
  折叠块作为持久消息逐条发出、再发最终回答（`src/activity-card.ts`、`src/event-mirror.ts`）；
  `stream` 模式与 `result` 模式行为不变，`/reasoning off` 时不发。

## 0.15.0 — 2026-12-21

> 基线：`main` @ `a10bb63`（v0.14.0 之后的全部提交）。版本号经用户决策取
> **0.15.0**（0.14.0 之后累积了未发版的新功能/行为变化与 Track R 重构，
> 按 minor 升）。**tag 与 npm 首包发布暂缓**（npm 账号待解封，见下方
> 「发布说明」）。本轮主线：对抗审查发现的安全缺陷修复（H3–H5、M1–M11）、
> 发布/部署前加固、单元测试补齐、`bridge.ts` 三阶段拆分、DSH 0.3 peer
> 兼容，以及配套文档。

### 安全

- **设置页路由门禁（H3 + M11）**：`settings/{info,resolve}` 两路由增加
  插件层门禁——Host 头白名单（`localhost` / IP 字面量 / 环境变量
  `DSH_TELEGRAM_SETTINGS_HOSTS` 显式主机名，其余一律 403，消除任意域名
  Host 的 DNS rebinding）、完整 origin 比较（Origin/Referer 的
  scheme+host+port 全等；两者皆无时要求自定义头
  `x-dsh-telegram-settings: 1`）、`resolve` 按来源地址令牌桶限速
  （10 次/分钟、突发 10，超限 429）。**边界声明**：插件层只防浏览器跨站
  与任意域名 Host rebinding，不防伪造头直连客户端；0.2 部署必须满足
  「回环绑定 + 禁反代 + 主机防火墙」硬约束（详见 README「安全模型与
  部署」）。两路由**始终**向宿主传 `auth: 'required'`（0.3 读取并做
  会话/Peer 鉴权，0.2 忽略未知字段，不做能力探测）。
- **设置页响应裁剪**：`info` 不再返回 `bindings`（含 sessionId/label）；
  `people` 裁掉 `at` 时间戳，仅保留 `id/name/username`；`users` 保留
  `bound` 徽标字段；响应 `cache-control: no-store`。
- **`resolve` 错误状态（M11）**：上游错误从 200 原样回显改为 **502**，
  body/参数错误 400；错误文本**先脱敏**（token → `***`，正则改前后瞻，
  支持 token 以 `-`/`_` 结尾或后跟字母）**再截断**（≤200 字符）。
- **通知归属校验与不透明 nonce（H4）**：通知范围默认改为 **`bound`**
  （仅已绑定会话；`/notify every` 显式开启）；通知操作按钮改发
  `nt:act:<nonce>`（12 位不透明 token，24h 过期、表上限 500），不再携带
  裸 sessionId；跨聊天回放、过期、重启/热重载后查表失败一律按
  「列表已过期」处理，不执行任何动作。可操作按钮（重试/继续/历史）只
  发给绑定聊天；`/notify every` 广播观察者只收只读通知。agent 提问
  广播收敛为仅绑定聊天（保留 `/notify off` 跳过）；工具审批仅绑定聊天，
  **有意不做** `/notify off` 过滤（审批属安全交互，`off` 只静默通知类
  消息）。legacy `nt:retry:`/`nt:continue:`/`nt:hist:` 仅绑定聊天可用。
- **仅应答私聊（H5）**：群聊/超级群/频道的消息与回调一律静默丢弃；
  绑定文件加载忽略非正 chatId。历史群绑定随之失效（预期）。
- **`allowAllUsers` 加固（M10）**：无有效用户 id 的匿名消息在
  `allowAllUsers` 下仍拒绝；设置页勾选开启时弹出应用内二次确认
  （三语），开启状态下显示红色警示横幅（`role="alert"`）。
- **热重载与超时加固（M1 + M2）**：bridge 增加 stopped 守卫与有界停止
  等待，杜绝热重载期间绑定文件被写截断；Telegram 调用加独立超时
  （普通请求 30s、`getUpdates` 为轮询超时 +15s、文件 120s），外部 abort
  不再触发重试；文件下载加相对路径校验、`content-length` 预检与流式
  累计上限（20 MB）、并发信号量（默认 2）；bridge 侧 `file_size` 预检
  与 base64 二次上限。
- **绑定文件与 people（M5）**：`saveBindings` 原子写（临时文件 +
  rename）并保留 `.bak`；损坏文件自动从 `.bak` 恢复、两者皆坏时改名
  `.corrupt-<ts>` 空状态启动；POSIX 下权限 0600（失败仅告警）；people
  列表加 30 天 TTL 与 200 条上限。
- **发布门槛源码项**：`configSignature` 不再含明文 token（改 SHA-256
  指纹参与签名，行为契约不变）；`spoilerBlock` 内部统一转义 title
  （调用点去重，防双重转义）；bridge/catalog 的无界缓存 Map 统一加
  TTL 与上限。
- **发布/部署脚本加固（Track F）**：`PUBLISH.sh` 令牌变量统一为
  `DSH_PUSH_TOKEN` 并在执行前关闭 xtrace 防回显；`publish.yml` 的
  actions 固定为完整 commit SHA；安装/管理脚本不再默认把 token 明文写入
  注册表/shell profile（Windows 改 DPAPI 当前用户加密，POSIX 改 0600
  凭据文件，并引导在 Web 设置页填写）；`install.sh` 改用私有运行目录、
  pid 文件拒绝符号链接并在停止前校验进程归属；`Invoke-Stop` 仅停止目标
  profile 的 dsh web 进程（新增确认提示与 `-WhatIf`）。

### 新增

- **pushMode 三模式**（取代 `cardStyle`）：`edit`（默认）——过程用静音消息就地编辑，
  回合结束发结果通知并删除过程消息；`result`——过程卡只挂一行状态；`stream`——
  每个工具调用 / 推理各一条独立消息。设置页「外观」新增「推送方式」下拉。
- `markdownToHtml` 补标题（粗体）与列表（圆点）渲染。
- `baseUrl` 配置：Bot API 反向代理地址（默认官方 `api.telegram.org`）。
- 活动卡（一轮一条消息、打字机、工具摘要、指标行）——已演进为上述三模式。
- **`DSH_TELEGRAM_SETTINGS_HOSTS` 环境变量**：设置页 Host 白名单的显式
  主机名（逗号分隔；用法与风险见 README）。
- **选择器回调 token 守护测试**（`tests/callbacks.test.ts`）：遍历全部
  inline keyboard，断言 `callback_data` ≤64 字节、有状态按钮必带
  token/nonce、不出现裸 sessionId 与 legacy 前缀。
- **单元测试补齐（Track C）**：`status.ts` / `models.ts` /
  `catalog.ts` 磁盘路径（zstd JSONL 会话日志、缓存、标题解析）。
- **版本一致性测试（Track E）**：`tests/version-sync.test.ts` 断言
  `package.json` 与 `package-lock.json` 版本一致；package-lock 版本号
  同步至 0.15.0；并新增 peer 范围兼容断言（0.15.0，见下）。

### 变更（行为变化）

- **`/notify` 默认范围改为 `bound`**：此前默认关注所有会话；现在默认只
  收已绑定会话的通知，`/notify every` 显式订阅全部（只读，不含可操作
  按钮）。已持久化的 `notifyScope` 偏好不变。
- **旧版按钮一次性失效**：选择器回调全面 token 化（M6）后，不带 token
  的旧格式按钮（`ws:0`、`sid:0`、`me:0`、`bind:<sessionId>` 等）与
  legacy `bind:` 绑定回调一律提示「列表已过期」；`/find`、归档、模型、
  推理深度、历史翻页同理。重发 `/sessions` 即可。
- **HTML 回复先渲染后分块（M7）**：长消息按保守预算切分后逐段渲染、
  超限递归二分，不再因先切分后渲染膨胀而丢内容。范围说明：`/history`
  历史页与活动卡/spoiler 沿用既有缓冲/截断策略，不在本轮改造内。
- **`/newproject` 路径预检（M3）**：拒绝非绝对路径、`..` 段、NUL/控制
  字符、根路径与超长路径，并预检目录存在性；符号链接、尾部空格/点、
  Windows 保留设备名等仍由宿主 `workspaceRegistry` 最终把关。用法示例
  改为中性路径（去除私人路径）。
- 设置页「用户」区提示文案更新（三语）：准确描述通知与操作按钮的默认
  归属范围。

### 修复

- 无 `turn/start` 时工具调用与推理被丢弃；`tool/call` 分支未 `await` 建卡。
- 修复重复推送（正文既进卡片又单独发送）、工具调用排在答案之后、卡片内 Markdown 原样显示。
- 长轮询毒丸（一条失败更新卡死后续消息）+ 网络重试。
- 子代理识别改用 `delegationDepth`（重复推送根因）。
- 历史页 markdown 渲染、表格支持、完成通知去抖。
- 磁盘目录加载不再被 `agents.get` 拖垮（125s → <1s）。
- `npm run clean` 跨平台写法（Windows）。
- **abort 监听器泄漏**（Track R 阶段 3）：提问/审批的 abort 监听器随
  settle 与清理移除，修复 signal 复用时监听器累积。

### 终审小修（P2，merge `edbf436`）

- **限速桶有界（安全席 F-1）**：`settings/resolve` 的来源令牌桶表改经
  `boundedSet` 按 `CACHE_LIMIT` 裁剪（淘汰最久未用的桶），消除只增不删的
  内存增长；限速语义不变。桶构造抽为公开纯函数 `createResolveRateLimiter`
  （`settings-api.ts`）。
- **群聊丢弃日志（安全席 F-2）**：H5 的群聊更新仍静默丢弃（不暴露机器人、
  不写持久化），但改为按 chatId 记一次性去重 warn 日志（去重集合按
  `CACHE_LIMIT` 封顶；只记 chatId 与类型，不记群标题），便于排查
  「机器人怎么不回群消息」。
- **approvals 清理对齐（设计席 P2-2）**：工具审批的 GUI 失败分支补 abort
  监听器 detach，与 questions 的清理路径对齐。
- **tests 纳入 strict typecheck（设计席 P2-1）**：新增 `tsconfig.test.json`，
  `npm run typecheck` 串接 `tsconfig.json` 与 `tsconfig.test.json`，测试
  夹具的类型债务一并清偿。
- **H4 测试固定 sleep 改轮询（设计席 P2-4）**：`h4Scenario.emit` 的固定
  30ms sleep 改为 sink 静默轮询，消除「H4 nonce replayed from another
  chat」flaky 的根因。
- **README `/notify` 措辞（设计席 P2-3）**：命令表行与问答/审批的实际
  过滤行为对齐（问答对 off 聊天不送达，审批不受 off 影响）。
- **CHANGELOG 基线随 main tip 更新（设计席 P2-6 及后续）**：本节基线 SHA
  始终指向当前 `main` tip。

### 架构（Track R：bridge.ts 三阶段拆分）

`bridge.ts` 由 4319 行拆至 **1100 行**（其中非空行 980；只保留公开 API 与装配），行为
不变、公共导出键集合不变。拆出模块：

- 阶段 1：`host-api.ts`（宿主服务解析与类型化接口）、
  `bindings-store.ts`（绑定持久化）、`render.ts`（Telegram 发送层）、
  `polling.ts`（长轮询循环）；
- 阶段 2：`bounded.ts`/`content.ts`（支撑）、`activity-card.ts`、
  `media.ts`、`pickers.ts`、`history-page.ts`、`event-mirror.ts`；
- 阶段 3：`notice-actions.ts`、`questions.ts`、`approvals.ts`、
  `workspace-path.ts`、`session-ops.ts`、`update-router.ts`（显式前缀
  路由表）、`heartbeat.ts`（typing 心跳）。

每阶段独立提交、可单独回滚；新模块不得反向 import bridge。

公共导出键：Track R 拆分本身不改变键集；P2 新增公开纯函数
`createResolveRateLimiter`（`settings-api.ts`）后，入口导出共 **50 键**
（`tests/lib/consistency.test.ts` 守护 `lib/` 与 `src/` 键集一致）。

### 兼容（DSH 0.3 peer）

- **peer 范围放宽兼容 DSH 0.3**：`@deepseek-ai/dsh-agent|dsh-llm|dsh-session`
  的 peerDependencies 由 `^0.2.1-alpha.2` 放宽为
  `^0.2.1-alpha.2 || ^0.3.0-rc.1`（`tests/version-sync.test.ts` 静态断言；
  仓库无 semver 包，运行时满足性待 0.3 宿主实测，见「发布说明」）。
  cordis / schemastery 范围不变（两版宿主均满足）；devDependencies 保持
  0.2 精确版本（测试 / 类型检查环境基于 0.2）。0.2.x 仍为当前部署基线。

### 测试

- **331 个测试：330 通过 + 1 跳过**（zstd 原生模块不可用时的回退用例；
  含 0.15.0 新增的 peer 范围兼容断言）；`npm run check`（typecheck →
  build → test → test:lib）全绿；`npm run test:browser` 38/38（Windows
  需设 `CHROME_PATH`）。
- 新增测试文件：`bindings-store.test.ts`、`callbacks.test.ts`、
  `status.test.ts`、`models.test.ts`、`catalog.disk.test.ts`、
  `version-sync.test.ts`、`track-r-modules.test.ts`、
  `track-r3-abort.test.ts`。
- 原已知 flaky「H4 nonce replayed from another chat」已由 P2-4 消除根因
  （固定 sleep 改为 sink 静默轮询）；如仍偶发时序失败，先重跑再判断。

### 发布说明（0.15.0 决策记录，2026-12-21）

- **版本号 = 0.15.0**：0.14.0 之后累积了未发版的新功能与行为变化
  （pushMode 三模式、`/notify` 默认 `bound`、旧按钮一次性失效、
  `settings/resolve` 上游错误 502 等）与 Track R 大型重构，按 SemVer 取
  minor。`package.json` 与 `package-lock.json` 已同步，`tests/version-sync.test.ts`
  守护一致性。
- **DSH 0.3 peer 兼容**：peer 范围放宽为 `^0.2.1-alpha.2 || ^0.3.0-rc.1`
  （见上「兼容」节）。**0.3 运行时实际加载冒烟未做**——本会话无 101 SSH
  凭据、本机 0.3 DSH 的 profile 不宜改动；待部署到 0.3 宿主（101 或隔离
  实例）时验证。旧版本 0.14.x 加载到 0.3 宿主仍需 `allow-version` 豁免。
- **tag 与 npm 首包发布暂缓**：本机 `npm whoami` 未登录（ENEEDAUTH），且
  npm 账号自 2026-12-12 起不可发布新包；Trusted Publishing 只能为「已存在」
  的包配置，首次发布必须手动 `npm publish --provenance --access public`。
  因此本轮**不打 tag、不推 tag、不触发 publish workflow**；待 npm 账号解封
  后按 `docs/PROJECT-NOTES.md` §3 流程：手动首包 → 绑定 Trusted Publisher →
  打 tag `v0.15.0` → CI 验证。
- **101 部署待办**：部署 0.15.0、复核 hosts 绑定去留、pushMode 三档实测
  均待用户在可访问 101 时执行（本会话无 101 凭据，未触碰 101）。

## 0.14.0 — 2026-12-12

**独立发布的简体中文版。** 包名、插件 id、仓库元数据与发布链路全部转向本项目；
全部界面文案中文化。

### 变更

- **包名与插件 id 更名为 `dsh-telegram-channel-zh`**。原 `dsh-telegram-channel-ru`
  的 npm 包归属在俄语分支作者名下，无法独立发布。插件在 DSH 配置文件中的 `id`
  等于包名，因此**从旧版迁移需要改 `cordis.patch.yml` 的 `id` 行**（详见
  README 的「配置」一节）；设置页的两个路由随之改为
  `/plugins/dsh-telegram-channel-zh/settings/{info,resolve}`。
- **全部界面文案中文化**：Telegram 侧 344 处（`src/commands.ts` 的 `MSG` 97 个键
  + `src/bridge.ts` 的 158 处内联文案 + `src/status.ts` 等 7 个文件），
  设置页新增 `zh` 字典（54 键，与 `ru`/`en` 键集合严格相等）。ru / en 保留为
  回退语言。
- **全部 Markdown 文档中文化**；README 去掉原本「俄语 256 行 + 英语 282 行」的
  双份重复，合并为 357 行中文正文并补目录。
- **安装脚本默认源修正**：`scripts/install.ps1` / `install.sh` / `manage.ps1`
  原本指向原版 `hi-wenw/dsh-telegram-channel`（包名与本插件 id 不匹配，照脚本
  安装必然装错插件、机器人拿不到令牌），现指向本仓库。
- **发布链路转向本项目**：`package.json` 的 `repository` / `bugs` / `homepage`、
  `PUBLISH.sh` 的令牌变量名、`docs/market/` 清单文件名与内容均已更新；npm 走
  CI + Trusted Publishing（OIDC）。
- 移除上游遗留的「`lib/` 不得含中文字面量」断言，改为校验 `lib` 与 `src` 的
  `MSG` 键集合与值逐字一致（强度更高，且不会被中文化打破）。

### 修复

- `tests/smoke-config.test.ts` 的行尾断言改用 `\r?\n`：仓库无 `.gitattributes`，
  Windows 上 `core.autocrlf=true` 会把 `cordis.patch.yml` 检出为 CRLF，导致该
  用例在 Windows 上失败（上游 CI 跑 Linux，未曾暴露）。
- `examples/telegram-agent/cordis.patch.example.yml` 的示例 `id` 补上后缀
  （原为 `dsh-telegram-channel`，照抄会因 id 不匹配而失效）。
- 修正文档中的过期信息：测试数量（99 / 62 → 128）、`allow-version` 示例的包名、
  一处指向不存在文件的引用、README 的死链。

### 测试

- 121 处俄语断言同步为中文，逐字取自 `src/` 的实际文案。
- 全量门禁通过：typecheck、build、128 个测试、3 个 lib 一致性测试、24 项浏览器
  设置页检查。

### 已知问题（未修复）

见项目审查报告。高危项：长轮询「毒丸」可让机器人假死；`settings/info` 路由
未鉴权；通知回调未校验 sessionId 归属（多用户可跨用户读取会话）；不拒绝群聊。
**建议按「单用户 + 仅绑定回环 + 不进群」的方式使用。**

## 0.13.2 — 2026-11-05

子 agent 在 Telegram 中不再可见：聊天里只收到对话本身，而不是内部助手的
工作汇报。

### 变更

- **子 agent 的状态不再送入聊天。** 宿主的子会话（标题带
  `origin: 'subagent'`）是子 agent 的工作日志，不是对话：机器人现在完全
  忽略它们。此前开启 `/notify every`（默认模式）的聊天会为每个子会话收到
  「✅ 会话已完成工作」「⏹ 回合被中断」、回合错误与进度——每个子 agent
  好几条消息。判定依据先取自存活的 `session.header.origin`，再取自目录
  （`sessionController.list()`），结果按 id 记忆。
- **子 agent 的提问不再发到手机。** 子 agent 的 `ask_user_question` 留在
  宿主侧（`next()`）：向所有者提问是父 agent 的事。
- **子 agent 的工具调用不再镜像为折叠块**：`subagent`、`subagent_fork`、
  `send_message`、`list_agents`、`interrupt_agent` 不再写 `🛠 …`，也不再
  发送错误通知。子 agent 的完整 prompt 也不再进入聊天。其余工具（包括
  `job_*` 与 `workflow`）照旧显示——`/history tools off` 以前只在历史里
  隐藏它们，现在历史与实时聊天保持一致。
- 回退目录（`catalogFromLiveAgents`，宿主未提供会话列表时使用）不再把子
  会话显示为可绑定：`isSubagentSession` 按标题将其剔除。

### 测试

- 128 个测试（+7）：子会话在 `turn/end`/`turn/start` 时保持沉默（包括目录
  尚不知道它、只有标题知道真相的情况），普通会话照常通知；普通工具调用可见
  时子 agent 工具调用及其错误被隐藏；子 agent 的提问不进 Telegram；回退目录
  与 `readSessionOrigin`/`isSubagentSession`。

## 0.13.1 — 2026-10-24

### 修复

- **`/history` 返回了空页——这不是 0.13.0 的回归，而是更早的 bug。** 页面
  之前经 `sessionController.page({throughSeq: -1})` 读取，而 DSH 0.2 宿主
  按字面理解 `-1`：`paginate()` 计算 `end = min(throughSeq + 1, …) = 0`，
  返回**空**列表。于是机器人对任何会话都回答「会话里暂时还没有消息」
  （0.12.1 只「修好」了 `AbortSignal`，页面仍是空的）。
  现在日志游标取自 `sessionQuery.observeSession(id,
  {projectionMode:'none'})`——与 `page()` 自己相同的非激活 Agent 读取；
  `page(throughSeq: cursor)` 返回真实页面，「⬅ 更早」也按同一游标以
  `beforeSeq` 翻页。
- 备用路径是 `follow()` 快照（首帧 `{cursor, records, hasMore}`），在
  `sessionQuery` 不可用时使用。它排在第二位：`follow()` 会激活冷会话。旧的
  `page(-1)` 调用保留为第三重回退。

### 测试

- 121 个测试：来自 `observeSession` 的游标（含观察的 `dispose`）、对
  「新鲜」页面禁止 `throughSeq: -1`、带游标翻「更早」、follow 快照作为
  回退。

## 0.13.0 — 2026-10-24

历史变得完整：能看到 agent **如何**思考，还可以把技术性调用从历史中隐藏。

### 新增

- **`/history` 中的推理过程。** 页面由 Web 所读的同一批持久化事件组装，但
  `contentToText` 之前只取 `text` 块，`assistant/message` 里的 `reasoning`
  被丢弃。现在它以「🧠 推理过程」折叠块的形式出现在回答**之前**——与实时
  聊天一致。此前「思考 → 调用工具 → 回答」在历史里呈现为空白加一个调用
  折叠块。
- **`/history tools on|off` 与页面下方的「🛠 工具调用」按钮。** 工具调用
  （带完整参数的折叠块）可以隐藏；选择按聊天记忆（`historyTools`，存于
  `telegram-channel-bindings.json`，默认 `on`——与之前一致）。按钮重绘的
  是**同一**页面，而不是回到第一页。
- `/history` 接受整个尾段（`/history tools on`）；页码（`/history 42`）
  行为不变。

### 变更

- 历史页面下方始终有一行控制条：「⬅ 更早」（有内容可翻时）与工具调用
  开关。空页也提供开关，以便从「全部隐藏」状态里走出来。

### 测试

- 119 个测试（+4）：页面上的推理过程及「推理 → 回答」顺序、调用隐藏、按钮
  重绘、无参数的 `/history tools`。

## 0.12.1 — 2026-10-24

### 修复

- **`/history`（以及「📖 历史」按钮）回答「历史不可用：宿主未提供会话
  页面」。** 宿主调用 `sessionController.page(request, signal)` 并首先执行
  `signal.throwIfAborted()`，而插件只传了 `request`——`TypeError` 被
  `catch` 吞掉，页面看起来不存在。现在传入 `AbortSignal.timeout(20s)`。
- **来自 Telegram 的图片因同样原因失败：** `sessionController.prompt` 同样
  要求信号（开头就有 `signal.throwIfAborted()`）——现已传入。
- 历史/页面的失败原因现在会写入调试日志
  （`~/.dsh/telegram-channel-debug.log`）：`ctx.logger` 进不了服务日志，
  之前诊断无从证实。

### 新增（测试）

- `tests/bridge.test.ts`：两条宿主契约检查——`/history` 渲染页面并**必须**
  传入 `AbortSignal`；无 `page()` 的宿主仍给出友好消息。共 115 个测试。

## 0.12.0 — 2026-10-23

遥控器不再「只能发文本」：通知变成了动作，文件成了对话的一部分。

### 新增

- **通知下方的按钮。** 出错后的「🔁 重试」（重发最后发到该会话的文本）、输出
  令牌达到上限后的「▶ 继续」（发送「从停下的地方继续」），以及「📜 上次
  回答」与「📖 历史」。callback 携带会话 id，因此对非绑定的他人会话的通知
  同样有效。
- **`/retry`** —— 重发最后一个请求（provider 出错后），命令与按钮皆可。
- **`/find <文本>`** —— 按名称或文件夹搜索会话；结果为绑定按钮。
- **文本文档** —— `txt`、`md`、`json`、`yaml`、`csv`、代码（`.gd`、`.ts`、
  `.py` 等）最大 128 KB，连同说明文字以文本进入会话；二进制文件明确拒绝。
- **未回答提问的提醒** —— 5 分钟后机器人写一次「⏳ 提问仍在等待回答」；
  计时不驻留进程，任何回答、`/cancel` 或 Web 端作答都会撤销。

### 变更

- `enqueueNotice` 接受 inline 键盘；通知仍按聊天以串行队列发送。
- `followupBound` 提取出公共的 `deliverPrompt`——重试与继续向具体会话发送
  文本，不要求绑定。

## 0.11.0 — 2026-10-23

agent 的提问与权限请求现在用按钮关闭——不必在手机上回忆选项字母。

### 新增

- **`ask_user_question` 的 inline 按钮。** 每个提问以单独消息送达，带选项
  按钮（`A. Fast`）、「✏️ 自定义回答」，多选时还有「✅ 完成」。所选选项直接
  在键盘上打勾；回答后消息变为「✅ 提问 / 回答：…」，键盘撤下。
- **「✏️ 自定义回答」** —— 之后来自聊天的文本作为该提问的 `custom`；
  没有选项时（开放提问）普通文本输入照常可用。
- **「✅ 允许」/「⛔ 拒绝」按钮**出现在工具权限请求旁，替代 [A]/[B]。
- 文本回答保留：选项字母、自由文本、逐行格式 `1:/2:`——向后兼容，旧消息
  照常工作。

### 变更

- `TelegramClient` 支持 `editMessageText` / `editMessageReplyMarkup`——
  键盘原位撤下或更新，不再发新消息。
- `/help` 提及按钮式回答。

## 0.10.0 — 2026-10-22

插件设置搬到了人们找得到的地方：「设置」里的标签页，与 cost-meter、
plugin-market 一致。

### 新增

- **「设置」中的「Telegram」标签页** —— 表单注册到 `settings.section`
  槽位（`id` = 包名，`order` = 40），不再只有插件卡片。标签标题是插件词典的
  thunk 函数，因此跟随当前语言（`ru` / `en`），无需重新注册槽位。
- **页面标题**（「Telegram 遥控」+ 说明文字）——之前 Plugins 卡片自带标题，
  标签页没有。

### 变更

- 卡片 **Plugins → dsh-telegram-channel-ru** 保留为同一 `configForms`
  作用域的第二个入口：两处渲染同一组件，行为与保存完全一致。

## 0.9.1 — 2026-10-22

模型推理过程现在能到达 Telegram——与工具调用一样，以折叠块形式。

### 修复

- **命令能到达，推理过程却到不了聊天。** 机器人等待流式 `assistant/chunk`，
  而 DSH 0.2 的 `session/event` 里没有：模型的思考以现成块
  `{type:'reasoning'}` 的形式放在最终 `assistant/message` 里。现在「🧠 推理
  过程」折叠块由该块组装并在回答前发送；流式路径保留为回退，且不产生重复
  （消息里有推理时丢弃流式缓冲）。

### 新增

- **`/reasoning on|off`** —— 是否向该聊天发送推理过程（默认 `on`，选择保存在
  机器人状态里）。无参数的 `/reasoning` 显示当前状态。
- 测试：`tests/reasoning.test.ts` —— 6 个用例（回答前的折叠块、无文本
  消息、按聊天关闭、命令状态、流式回退、无重复）。共 106 个测试，
  `npm run check` 全绿。

## 0.9.0 — 2026-10-22

设置搬进 Web 界面，用户也可以有多人了。

### 新增

- **GUI 中的设置页面。** `Plugins → dsh-telegram-channel-ru`：令牌、用户
  列表、访问、消息格式、限制。浏览器端（`client/client.js`，槽位
  `plugins.bundle.config`）把改动汇成一次原子配置写入，只写变化字段。
- **无需重启 `dsh` 的热生效。** 所有 Config 字段标记 `.volatile()`；插件
  监听 `loader/volatile-update`，停掉旧桥接（long-poll 现在经 `AbortSignal`
  中断，而不是等超时）并以新值拉起新桥接。`getUpdates` 偏移保留，已处理的
  消息不会重复处理；更换令牌（另一台机器人）时偏移重置。
- **多个用户。** `users: [{ id, name?, enabled? }]` —— 来自 GUI 的列表，每人
  有自己的「回答」勾选。0.8.x 的平铺 `allowedUserIds` 在 `users` 为空时仍是
  回退；从 GUI 首次保存会迁移列表并移除旧键，避免留下第二份隐形白名单。
- **按 `@username` 添加。** 页面调用 `/settings/resolve`，宿主经 `getChat`
  解析；旁边是「近期联系过机器人」快捷片，来自已记住的名称。
- **令牌作为密钥。** `.role('secret')` —— DSH 从设置文档中剔除令牌，页面
  只显示「已保存」与实时状态「机器人已连接：@名称」（经 `getMe`），而不是
  令牌本身。
- **两条宿主路由** `/plugins/dsh-telegram-channel-ru/settings/{info,resolve}`
  （只提供非密钥信息；`no-store`，POST 有同源校验）。
- **机器人状态中的人名** 与 `getUpdates` 偏移保存于
  `telegram-channel-bindings.json`。
- **页面的浏览器测试** —— `npm run test:browser`：真实 React 与 headless
  Chrome，19 项检查（渲染、状态、按 `@username` 添加、批量写入、取消勾选、
  删除、「允许所有人」警告）。不在 `npm run check` 之内（需要 Chrome）。

### 变更

- `npm test` —— 99 个测试（此前 62 个）：配置/白名单、设置路由、多用户、
  浏览器端接线。
- `apply` 拆分为 `apply` + `applyWith(ctx, config, options)`：测试中注入
  Telegram 客户端，测试不再需要网络。

### 已知限制

- 机器人仍不区分用户对会话的访问权限：列表中的每个人都能看到所有工作区，
  并能绑定任意会话。
- 设置页面要求 DSH 0.2.x（0.1.x 的 Plugins 没有表单）。

## 0.8.3 — 2026-10-22

经实机运行验证：npm 发布由 CI 完成，仓库中没有任何令牌。

### 变更

- **Actions 升级到当前主版本** —— `actions/checkout@v7`、
  `actions/setup-node@v7`（v4 在 runner 上警告 Node 20 deprecation）。
- **`BUILD.md`**：CI 发布被写成可用的路径，并附首次运行的事实（`v0.8.2`、
  provenance 已送入 sigstore、版本约 1.5 分钟后公开）；新增「向
  `.github/workflows/*` 推送改动要求 GitHub 令牌带 `workflow` scope」的坑。

## 0.8.2 — 2026-10-22

第一个由 CI（而非工作机）发到 npm 的版本。

### 新增

- **仓库中的 `.github/workflows/publish.yml`。** 标签 `v*` 触发发布：
  `npm ci` → `npm run check` → `npm publish --provenance`，经 Trusted
  Publishing（OIDC）。仓库中没有令牌与密钥；版本已在注册表时跳过发布步骤，
  标签与 `package.json` 版本不一致时构建失败。
- **Provenance。** npm 上的版本附带出处证明：可见它由哪个提交、哪个
  workflow 构建。

### 变更

- 旧包 `dsh-telegram-channel@0.8.0` 已从注册表删除——只剩
  `dsh-telegram-channel-ru`。

## 0.8.1 — 2026-10-22

包与仓库更名，发布迁入 CI。

### 变更

- **包名与仓库名：`dsh-telegram-channel` → `dsh-telegram-channel-ru`。**
  后缀让俄语分支与原版（`hi-wenw/dsh-telegram-channel`）在 npm 的同一命名
  空间中区分开。GitHub 重定向旧地址，`npm i dsh-telegram-channel@0.8.0`
  仍然可用（旧名保留在注册表中）。随包一起，插件在 DSH 配置文件中的 `id`
  也变了——`~/.dsh/profiles/web/cordis.patch.yml` 里的令牌行必须是
  `- id: dsh-telegram-channel-ru`（迁移步骤见 README）。
- **npm 发布改由 GitHub Actions 完成。** workflow
  `.github/workflows/publish.yml` 在标签 `v*` 上执行：`npm ci` →
  `npm run check` → `npm publish --provenance`，经 Trusted Publishing
  （OIDC），仓库中没有令牌、没有密钥。版本已在注册表时跳过发布步骤；标签
  与 `package.json` 版本不一致时构建失败。本地 `./PUBLISH-npm.sh` 保留为
  备用路径（无 provenance）。

### 新增

- 校验包名、插件的 `export const name` 与 `cordis.patch.yml` 中 `id` 三者
  一致的测试——名字不一致会破坏带令牌的 `id` 覆写。

## 0.8.0 — 2026-10-21

项目变得自成一体：就地构建、测试、打包。

### 新增

- **从源码构建。** `npm install && npm run build` 把 `src/*.ts` 编译为
  `lib/*.js` + `.d.ts`（tsc、`strict`、NodeNext）。不再需要在 `src/` 与
  `lib/` 之间手工复制代码。
- **`npm run check`** —— typecheck → build → 测试 → 构建新鲜度检查。
- **`npm run test:lib`** —— 两个测试：`lib/` 不是由当前 `src/` 构建时失败
  （导出与命令文案的一致性）。
- `BUILD.md` —— 构建、检查、打包、安装、发布流程。
- `CHANGELOG.md`（本文件）。
- **发布到 npm** ——
  [`dsh-telegram-channel@0.8.0`](https://www.npmjs.com/package/dsh-telegram-channel)：
  无需克隆即可安装插件（`dsh plugin --profile web add
  dsh-telegram-channel`）。发布经 `./PUBLISH-npm.sh`，令牌 `NPM_TOKEN`
  取自 DSH 凭据库。

### 修复

- **存活会话不再被当作空会话。** 来自 `catalogFromLiveAgents` 的会话被标记
  为已命名，日志尚未落盘时不再隐藏；`ensureSessionNames` 中只有「冷」会话
  且无消息才算空。此前只在内存中启动的会话可能从选择列表中消失。
- **启动不再因残缺客户端而失败。** 机器人资料卡
  （`setMyShortDescription` / `setMyDescription`）只在客户端支持相应方法时
  调用。
- 类型整理完毕：13 个 `tsc` 错误（`assistant/chunk` / `todo/write` 事件的
  union 收窄、`contentToText`、`projectionTitle`、
  `resolveSessionTitleFromHost` 中未定义的 `cwd`——它曾导致冷会话名称静默
  丢失）。

### 变更

- **测试：62/62。** 与真实宿主隔离（`DSH_HOME` 与
  `DSH_TELEGRAM_BINDINGS_FILE` 指向 temp），断言从 upstream 的中文文案改为
  俄语文案，并按当前行为更新（「新建项目」按钮、绑定时的历史、`/status` 与
  `/compact` 格式）。
- **peer 依赖** `@deepseek-ai/dsh-agent|dsh-llm|dsh-session` ——
  `^0.2.1-alpha.2`，`cordis` `^4.0.5-alpha.1`，`schemastery`
  `^3.18.5-alpha.1`：运行时 `0.2.1-alpha.2` 满足它们，因此不需要
  `allow-version` 豁免。
- `devDependencies` —— 宿主实际运行的精确版本（按真实类型而非占位声明做
  类型检查）。
- `npm test` 使用 `tsx`；`npm run test:native` —— 在 Node 26 原生类型剥离上
  运行同样内容。
- `.gitignore` 重写（无 BOM），新增 `.tmp/`、`*.tgz`、`coverage/`。

## 0.7.2 — 2026-10-21

### 修复

- 空会话从菜单隐藏；会话日志同时按两种文件夹写法（`<uuid>/` 与
  `session-<uuid>/`）在 `~/.dsh/sessions/*` 的所有目录中查找。

## 0.7.1 — 2026-10-21

### 修复

- 列表中的真实会话名称（标题 → 首条消息 → 日志），归档改为独立按钮。

## 0.7.0 — 2026-10-21

### 新增

- 从归档恢复会话（`/archived`，按钮「↩」）。
- 工具调用与推理过程收进折叠块，带完整参数。
- 绑定时显示对话历史，「⬅ 更早」按钮，`/history [seq]`。

## 0.6.2 — 2026-10-21

### 修复

- 通知中的会话名称无需先手动 `/sessions` 即可代入。

## 0.6.1 — 2026-10-21

### 新增

- 通知中带会话名称与项目。

## 0.6.0 — 2026-10-21

### 新增

- 无绑定也可通知：默认机器人关注所有会话
  （`/notify every|bound`、`/notify on|errors|off`）。

## 0.5.0 — 2026-10-21

### 新增

- 手机上管理项目与会话：显示全部工作区、空工作区中创建会话、`/newproject`、
  按钮 🗄 与 `/archive` 归档。
- 会话状态通知：成功、带提示的错误、令牌上限、中断、agent 提问。
- 图片经宿主服务发送（`sessionController.prompt`）。

## 0.4.0 — 2026-10-21

### 变更

- 独立分支化：自己的 README（RU + EN）、`UPSTREAM.md`。
- 经宿主服务与 DSH 0.2.x 协作（`workspaceRegistry`、`sessionController`）
  ——不依赖远程 `apiProxy`。

## 0.3.5 — upstream 基础版本

俄语界面、隐藏归档会话、按钮上的会话名称、俄语机器人资料卡（历史中的提交
`7af6cef`）。
