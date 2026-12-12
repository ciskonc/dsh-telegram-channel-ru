# tg-bot-dsh —— agent 工作规则

> 注：本文档描述的是上游作者的原始开发环境（Linux，`/home/alexey/...`、
> `systemd-run`），与本仓库（Windows / ciskonc fork）不完全对应；路径与命令
> 按原文保留，仅作参考。

DeepSeek Harness 的 Telegram 遥控器：插件 `dsh-telegram-channel-ru`（npm 包；
`hi-wenw/dsh-telegram-channel` 的分支，仓库也已更名为
`danilinao/dsh-telegram-channel-ru`，旧地址会被重定向）。插件运行在
`dsh web` 进程**内部**。在 `web` 配置文件中它以在线方式安装——
`github:danilinao/dsh-telegram-channel-ru`（`main` 快照），因此对本目录的
修改不会自动进入机器人：开发时切换到
`link:/home/alexey/projects/tg-bot-dsh`，之后改回 `github:` 并重装。记住：
插件在配置文件中的 `id` 等于包名（`dsh-telegram-channel-ru`），因此
`cordis.patch.yml` 里的令牌行必须使用该 `id`。

## 先读记忆

1. `/home/alexey/agent-memory/projects/tg-bot-dsh/MEMORY.md` —— 架构、踩坑、
   决策（最先读）；
2. `state.md` —— 当前进度；
3. `NOW.md` —— 最近的压缩记录（自动写入）。

## 代码与构建

- **`src/` 是唯一事实来源，`lib/` 是构建产物。** DSH 执行 `lib/index.js`，
  因此改完 `src/` 必须执行 `npm run build`（或完整执行 `npm run check`）。
  `lib/` 要提交——克隆后不做构建也能运行。
- `npm test` —— 针对 `src/` 的 128 个测试；`npm run test:lib` 检查 `lib/`
  是否由当前 `src/` 构建；`npm run check` = typecheck → build → 测试。
- **`client/client.js` —— 浏览器端一半（设置页面），不经构建。** 这是面向
  `window.__ModuleLoader__` 的传统脚本，`tsc` 不处理它；直接修改、按原样
  提交。`npm run test:browser` 用真实 React 在 headless Chrome 中渲染它
  （不在 `npm run check` 之内）。
- 详细内容见 [BUILD.md](BUILD.md)。

## Web 设置页面（DSH 0.2 契约）

- Config 字段必须标记 `.volatile()`——否则 DSH 不生成表单，写入也会被拒绝
  （`isVolatilePath`）。插件以 box（`Volatile`）形式接收，经 `readVolatile`
  读取（`src/config.ts`）。
- `token` 标记 `.role('secret')`：DSH 会把它从设置文档中剔除，因此页面只
  显示「已保存」+ `getMe` 状态。
- 表单以**包名**为键注册到 `plugins.bundle.config` 槽位（我们的配置行
  `id` 与包名一致）。
- 保存 = `scope.mutate(ops)`（原子操作，只含变化字段）。插件监听
  `loader/volatile-update`，停掉桥接（`getUpdates` 里的 `AbortSignal`！）
  并拉起新桥接；`getUpdates` 偏移随之迁移，更换令牌时重置。
- 非密钥信息（令牌属主、来自 `getChat` 的名称、谁联系过机器人）经两条路由
  `/plugins/dsh-telegram-channel-ru/settings/{info,resolve}` 提供
  （`src/settings-api.ts`）；令牌不会经过它们。
- 不要在客户端引入 Harness 的包：只能 `require('react')`（否则需要
  `dsh.client.external` 并构建 bundle）。
- `lib/` 中不应有中文文案（upstream 遗留）：`test:lib` 能查出来，但最好
  直接在 `src/commands.ts` 中翻译字符串。

## 与运行中的 DSH 共事

- **插件只在 `dsh` 启动时挂载。** 不重启就看不到对 `lib/` 的修改。
- **重启 `dsh` 必须先征得所有者同意。** 他要求事先询问。安全方式：
  `sudo systemd-run --on-active=45
  --unit=dsh-tg-reload-$(date +%H%M%S) /home/alexey/dsh-tg-reload.sh` ——
  定时器在消息送达后触发，Web 没能起来时脚本会把插件从配置文件回滚。
  日志：`/var/log/dsh-tg-reload.log`，成功标志是
  `OK - telegram channel plugin mounted, no rollback`。
- `package.json` 中的版本参与兼容性检查：peer 范围 `@deepseek-ai/dsh*`
  以宿主运行时为准。宿主升级到不兼容版本时——要么调整范围，要么签发豁免
  `dsh plugin --profile web allow-version ... --accept-risk`。

## 发布与推送

- **推送与发布由 agent 自行完成**，无需单独请求。
- **发布只针对大型改动**（新功能、工作方式变化、大型重构）。小改动直接
  提交到 `main`。
- 流程：`npm run check` → `npm version <major|minor|patch>
  --no-git-tag-version` → 写入 `CHANGELOG.md` → 提交 → `git tag vX.Y.Z` →
  `git push origin main --tags`（或 `./PUBLISH.sh`，它从 DSH 凭据库取令牌）
  → 发布带 `CHANGELOG.md` 描述的 GitHub Release。
- npm 发布：包 `dsh-telegram-channel-ru`（所有者 `lex1133`）。**主通道是
  CI，无需令牌且已可用：** 推送 `v*` 标签触发
  `.github/workflows/publish.yml`（Trusted Publishing，OIDC，
  `--provenance`）；首次运行是 `v0.8.2`，成功，provenance 已送入 sigstore。
  信任绑定在 `danilinao/dsh-telegram-channel-ru` + `publish.yml` 上（由
  所有者经 `npm trust github` 或包页面配置——granular 令牌对这两个请求都
  得到 403）。向 `.github/workflows/*` 推送改动要求 `GITHUB_TOKEN` 带
  `workflow` scope。备用路径是 `./PUBLISH-npm.sh`（令牌 `NPM_TOKEN`，
  `--dry-run` 只看内容）。手动发布的坑（staged publishing、占位版本
  `0.0.0-stage`、「cannot publish over」）见 [BUILD.md](BUILD.md)。

## 密钥

机器人令牌、`GITHUB_TOKEN`、`NPM_TOKEN` 只存放在
`~/.dsh/profiles/web/cordis.patch.yml` 与 `~/.dsh/.credentials.yaml`。
不写入仓库、README、`CHANGELOG` 与记忆文件。

## 实机验证

由所有者本人给机器人发消息（agent 的第二个 poller 会得到
`409 Conflict`）。重启后向他索要 `/status`，并向已绑定会话发一条消息。
