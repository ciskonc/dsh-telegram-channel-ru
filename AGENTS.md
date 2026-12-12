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
- `npm test` —— 针对 `src/` 的 **128** 个测试；`npm run test:lib` 检查 `lib/` 是否由当前 `src/` 构建；`npm run check` = typecheck → build → 测试 → test:lib。
- **`client/client.js` —— 浏览器端一半（设置页面），不经构建。** 它是面向 `window.__ModuleLoader__` 的传统脚本，`tsc` 不处理它；直接修改、按原样提交。`npm run test:browser` 用真实 React 在 headless Chrome 中渲染它（**不在** `npm run check` 之内）。
  - **Windows 上必须设 `CHROME_PATH`** 才会真正执行，否则会静默跳过：上游的探测逻辑用 `sh -c 'command -v …'`，Windows 没有 `sh`。
- 详见 [BUILD.md](BUILD.md)。

---

## Web 设置页（DSH 0.2 契约）

- Config 字段必须标记 `.volatile()` —— 否则 DSH 不生成表单，写入也会被拒绝（`isVolatilePath`）。插件以 box（`Volatile`）形式接收，经 `readVolatile` 读取（`src/config.ts`）。
- `token` 标记 `.role('secret')`：DSH 会把它从设置文档中剔除，因此页面只显示「已保存」+ `getMe` 状态。
- 表单以**包名**为键注册到 `plugins.bundle.config` 槽位。
- 保存 = `scope.mutate(ops)`（原子操作，只含变化字段）。插件监听 `loader/volatile-update`，停掉桥接（`getUpdates` 里的 `AbortSignal`！）并拉起新桥接；`getUpdates` 偏移随之迁移，更换令牌时重置。
- 非密钥信息（令牌属主、来自 `getChat` 的名称、谁联系过机器人）经两条路由 `/plugins/dsh-telegram-channel-zh/settings/{info,resolve}` 提供（`src/settings-api.ts`）；令牌不会经过它们。
- 不要在客户端引入 Harness 的包：只能 `require('react')`（否则需要 `dsh.client.external` 并构建 bundle）。

---

## 多语言与文案

- 客户端 `client/client.js` 内置 **ru / en / zh 三套字典**，键集合必须**严格相等**（当前各 54 键），`tests/client-bundle.test.ts` 会强制校验。
- `zh` 是本项目的主语言；`ru` / `en` 作为回退保留，**不要**随手删除。
- Telegram 侧文案主入口是 `src/commands.ts` 的 `MSG` 对象（97 个键）；`src/bridge.ts` 中还有约 158 处**内联**文案。新增文案**优先加到 `MSG`**，避免同一语义出现多份措辞。
- 改动任何文案都要对照术语表（`solution/术语表.md`，或导出目录中的《术语对照表.md》）：会话 / 工作区 / 绑定 / 归档 / 推理过程 / 折叠块 / 工具调用 / 压缩 / 令牌数。
- **命令名、配置键、环境变量、API 名、回调前缀一律不译**（`/sessions`、`token`、`DSH_TELEGRAM_TOKEN`、`getMe`、`nt:hist:` 等）。

---

## 已知缺陷（改动时注意，勿扩大）

完整清单见项目审查报告。当前**未修复**的高危项：

1. **`scripts/install.ps1` / `install.sh` / `manage.ps1` 已修好默认源**（原指向原版 `hi-wenw/dsh-telegram-channel`，与本包 id 不匹配，装完必然拿不到令牌）。
2. **长轮询毒丸** —— 一条更新处理抛错会让 offset 不推进并无限重试，后续消息全部卡死（`src/bridge.ts` 的轮询循环）。
3. **`settings/info` 无鉴权** —— 宿主路由分发对插件路由不经过会话门禁，任何能连到 DSH 端口的人可读到白名单与绑定会话。
4. **通知回调无归属校验** —— 按钮携带裸 `sessionId` 广播给所有聊天，多用户可跨用户读历史、重放 prompt、注入消息。
5. **不拒绝群聊** —— 从不检查 `chat.type`，白名单用户在群里交互会让会话内容发进整个群。

> 因此本插件**只建议按「单用户 + 仅绑定回环 + 不进群」的方式使用**，多用户或对外暴露前必须先修上面 2–5 条。

其他已知问题：`npm run clean` 在 Windows 失败（脚本是 Unix 的 `rm -rf lib`）；仓库无 `.gitattributes`，Windows 上 `core.autocrlf=true` 会造成行尾噪音。

---

## 发布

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
