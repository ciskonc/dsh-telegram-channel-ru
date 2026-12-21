# dsh-telegram-channel-zh —— agent 工作规则

> **DeepSeek Harness 的 Telegram 遥控器（简体中文版）**
> npm 包：`dsh-telegram-channel-zh` ｜ 仓库：<https://github.com/ciskonc/dsh-telegram-channel-ru>
> 插件在 DSH 配置文件中的 `id` **等于包名**，即 `dsh-telegram-channel-zh`。
>
> 本项目是 [hi-wenw/dsh-telegram-channel](https://github.com/hi-wenw/dsh-telegram-channel)
> 的衍生作品（MIT），并融合了俄语分支
> [danilinao/dsh-telegram-channel-ru](https://github.com/danilinao/dsh-telegram-channel-ru)
> 的功能增强。与上游的具体差异见 [UPSTREAM.md](UPSTREAM.md)。

---

## 身份与命名（改动前务必确认）

| 项 | 值 | 说明 |
|----|----|------|
| npm 包名 / 插件 id | `dsh-telegram-channel-zh` | **三处必须一致**：`package.json` 的 `name`、`src/index.ts` 的 `export const name`、`cordis.patch.yml` 的 `id`/`name` |
| GitHub 仓库 | `ciskonc/dsh-telegram-channel-ru` | 仓库名带 `-ru` 是历史遗留（fork 时的名字），**与包名的 `-zh` 不同**，不要混用 |
| 设置页路由 | `/plugins/dsh-telegram-channel-zh/settings/{info,resolve}` | 常量在 `src/settings-api.ts` |
| npm 账号 | 与 GitHub 用户名一致 | 包的归属账号 |

---

## 代码与构建

- **`src/` 是唯一事实来源，`lib/` 是构建产物。** DSH 执行 `lib/index.js`，因此改完 `src/` 必须执行 `npm run build`（或完整执行 `npm run check`）。
- `lib/` **要提交** —— 克隆后不做构建也能运行。构建产物可复现（已实测：删库重建 30/30 文件 hash 与入库版本字节级一致）。
- `npm test` —— 针对 `src/` 的测试；`npm run test:lib` 检查 `lib/` 是否由当前 `src/` 构建；`npm run check` = typecheck → build → 测试 → test:lib（typecheck 串接 `tsconfig.json` 与 `tsconfig.test.json`，tests 也纳入 strict 校验）。当前基线（feat/model-adapter-030）：**454 个测试 = 453 通过 + 1 跳过**（含私聊话题模式工作台 `topics.ts` 单测、bridge 接线集成测、`/model` 仅会话路径 DSH 0.3 适配、`/model_global` 全局默认（含 N2 超时下沉/N3 冻结/并发写状态隔离护栏）、`/status` 会话模型显示、`/model_global` 硬约束（开放模式全回调拒绝/inflight 防重入/漂移/TTL/跨板隔离）与静态零副作用门禁 `model-scope.test.ts`）；`npm run test:browser` 38 项（需 `CHROME_PATH`）。
- **`client/client.js` —— 浏览器端一半（设置页面），不经构建。** 它是面向 `window.__ModuleLoader__` 的传统脚本，`tsc` 不处理它；直接修改、按原样提交。`npm run test:browser` 用真实 React 在 headless Chrome 中渲染它（**不在** `npm run check` 之内）。
  - **Windows 上必须设 `CHROME_PATH`** 才会真正执行，否则会静默跳过：上游的探测逻辑用 `sh -c 'command -v …'`，Windows 没有 `sh`。
- **模块结构（Track R 拆分后）**：`bridge.ts`（1100 行，其中非空行 980）只保留公开 API 与装配；命令分发在 `update-router.ts`、选择器在 `pickers.ts`、通知动作在 `notice-actions.ts`、提问/审批镜像在 `questions.ts`/`approvals.ts`、发送层在 `render.ts`、长轮询在 `polling.ts`、绑定持久化在 `bindings-store.ts`、路径校验在 `workspace-path.ts`、私聊话题工作台（Bot API 10.5）在 `topics.ts`（convKey/ChatRef 纯函数在 `topic-key.ts`）、模型仅会话切换（DSH 0.3 `modelController.catalog` + `agent.model.select`）在 `models.ts`、部署全局默认模型（`/model_global`）在 `global-default.ts`/`global-model.ts` 等。各模块职责见 README「代码结构」一节。**新模块不得反向 import `bridge`**；公共导出键集合保持稳定（`tests/lib/consistency.test.ts` 守护）。
- **DSH 版本兼容（0.15.0 起）**：peer 依赖 `@deepseek-ai/dsh-agent|dsh-llm|dsh-session` 范围为 `^0.2.1-alpha.2 || ^0.3.0-rc.1`；私聊话题模式已部署到 DSH 0.3.0-rc.4 并通过核心验收，`/model` 仅会话与 `/model_global` 已按 0.3 契约实现并通过单测、真机验收待进行；cordis / schemastery 范围不变。详见 README「兼容性」与 [BUILD.md](BUILD.md)。
- 详见 [BUILD.md](BUILD.md)。

---

## Web 设置页（DSH 0.2 契约）

- Config 字段必须标记 `.volatile()`（`tests/config.test.ts` 强制）—— 否则 DSH 不生成表单，写入也会被拒绝（`isVolatilePath`）。插件以 box（`Volatile`）形式接收，经 `readVolatile` 读取（`src/config.ts`）。
- `token` 标记 `.role('secret')`：DSH 会把它从设置文档中剔除，因此页面只显示「已保存」+ `getMe` 状态。
- 表单以**包名**为键注册到 `plugins.bundle.config` 槽位。
- 保存 = `scope.mutate(ops)`（原子操作，只含变化字段）。插件监听 `loader/volatile-update`，停掉桥接（`getUpdates` 里的 `AbortSignal`！）并拉起新桥接；`getUpdates` 偏移随之迁移，更换令牌时重置。
- 非密钥信息（令牌属主、来自 `getChat` 的名称、谁联系过机器人）经两条路由 `/plugins/dsh-telegram-channel-zh/settings/{info,resolve}` 提供（`src/settings-api.ts`）；令牌不会经过它们。
- **这两条路由有插件层门禁**（Host 白名单 + 完整 origin 比较 + 自定义头 `x-dsh-telegram-settings: 1` + resolve 限速），且**始终**向宿主传 `auth: 'required'`（0.3 读取做会话/Peer 鉴权，0.2 忽略）。门禁只防浏览器跨站与任意域名 Host rebinding，**不防伪造头直连客户端**——0.2 部署必须满足回环绑定 + 禁反代 + 主机防火墙（见 README「安全模型与部署」）。`info` 响应做了白名单投影（无 `bindings`、`people` 无 `at`）。改动这两条路由时不得绕过该门禁。
- 不要在客户端引入 Harness 的包：只能 `require('react')`（否则需要 `dsh.client.external` 并构建 bundle）。

---

## 多语言与文案

- 客户端 `client/client.js` 内置 **ru / en / zh 三套字典**，键集合由 `tests/client-bundle.test.ts` 强制要求相等。`zh` 是本项目的主语言；`ru` / `en` 作为回退保留，**不要**随手删除。
- Telegram 侧文案主入口是 `src/commands.ts` 的 `MSG` 对象（98 个键）；Track R 拆分后仍有部分**内联**文案分散在各模块（`bridge.ts`、`update-router.ts`、`pickers.ts`、`questions.ts`、`media.ts` 等）。新增文案**优先加到 `MSG`**，避免同一语义出现多份措辞。
- 改动任何文案都要对照术语表（`solution/术语表.md`，或导出目录中的《术语对照表.md》）：会话 / 工作区 / 绑定 / 归档 / 推理过程 / 折叠块 / 工具调用 / 压缩 / 令牌数。
- **命令名、配置键、环境变量、API 名、回调前缀一律不译**（`/sessions`、`token`、`DSH_TELEGRAM_TOKEN`、`getMe`、`nt:hist:` 等）。

---

## 已知缺陷与安全边界（改动时注意，勿扩大）

审查报告中的高危项**均已修复**（已合入 main，归入 CHANGELOG「0.15.0」）：

- ~~H1 安装源、H2 长轮询毒丸~~（早前已修）；
- **H3 设置路由无门禁 + DNS rebinding** → 已修：Host 白名单 + 完整 origin 比较 + 自定义头 + 限速 + 响应投影（`settings-api.ts`）；
- **H4 通知回调无归属校验** → 已修：`notifyScope` 默认 `bound`、不透明 nonce 按钮、广播收敛（`notice-actions.ts` 等）；话题模式下 nonce 条目携带 threadId，点击校验须 chatId 与 threadId 双匹配（跨话题回放按过期处理，`update-router.ts` routeCallback）；
- **H5 不拒绝群聊** → 已修：仅应答私聊（`update-router.ts` 入口）；
- M1–M7、M10、M11 亦已修复（热重载/超时/绑定文件/选择器 token/分块/路径预检/allowAllUsers/resolve 状态码）。

**仍然有效的安全边界**（不是缺陷，是设计约束）：

1. **插件层门禁只防浏览器跨站与任意域名 Host rebinding**，不防伪造 Host/Origin/自定义头直连端口的客户端。DSH 0.2 部署必须满足：回环绑定（127.0.0.1/::1）+ 禁反代/隧道 + 主机防火墙；端口可达或配置 `DSH_TELEGRAM_SETTINGS_HOSTS` 显式主机名时的残余风险**在插件层无解**。0.3 由宿主 `auth:'required'`/Peer 鉴权解决。
2. **多用户不区分会话访问权**：白名单内每人可见并绑定所有会话——这是既有设计，未在本轮改变。
3. 仓库无 `.gitattributes`，Windows 上 `core.autocrlf=true` 会造成 `lib/` 行尾噪音；判断内容一致性用 `git hash-object` / `git diff --ignore-cr-at-eol`。

> 部署与上线检查单见 README「安全模型与部署」与 `docs/HANDOFF.md`。

---

## 发布

- **当前状态（2026-12-21）**：0.15.0 发版准备完成（版本号 / peer 0.3 兼容 / CHANGELOG / 门禁全绿）；**tag 与 npm 首包发布暂缓**（npm 账号待解封，首包需手动 `npm publish --provenance --access public`）；101 部署 / hosts / pushMode 实测待用户。
- **主通道是 CI，无需 npm 令牌**：推标签 `v*` 触发 `.github/workflows/publish.yml`（Trusted Publishing，OIDC，`--provenance`）。
- ⚠️ **Trusted Publisher 只能为「已存在」的包配置** —— 首次发布 `dsh-telegram-channel-zh` 必须先手动发一次（`npm publish --provenance --access public`），之后才能在 npmjs.com 的包页面绑定 trusted publisher（仓库 + workflow 文件名），此后推标签即可自动发布。
- 备用路径：`./PUBLISH-npm.sh`（令牌 `NPM_TOKEN`，`--dry-run` 只看成分）。
- 推 GitHub 用 `./PUBLISH.sh`（令牌取自 `~/.dsh/.credentials.yaml` 的 `refs.GITHUB_TOKEN`，经 `GIT_ASKPASS` 传递，不落在命令行与 `.git/config`）。
- 发版顺序：`npm run check` → `npm version <major|minor|patch> --no-git-tag-version` → 写 `CHANGELOG.md` → 提交 → `git tag vX.Y.Z` → `git push origin main --tags` → GitHub Release。
- **只对重大变更发版**（新功能、模型行为变化、大型重构）。小改动直接提交到 `main`。

---

## 密钥

机器人令牌、`GITHUB_TOKEN`、`NPM_TOKEN` **只**存放在 `~/.dsh/profiles/web/cordis.patch.yml` 与 `~/.dsh/.credentials.yaml`。不写入仓库、README、`CHANGELOG` 与记忆文件。

---

## 实机验证

由用户本人给机器人发消息（agent 的第二个 poller 会得到 `409 Conflict`）。重启后请用户发 `/status`，并向已绑定会话发一条消息。

**重启 `dsh` 必须先征得用户同意。**
