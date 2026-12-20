# 发布与维护笔记

> 本文件记录**本仓库**的发布链路与维护现状。
> 历史沿革见 [UPSTREAM.md](../UPSTREAM.md)；开发规则见 [AGENTS.md](../AGENTS.md)。

---

## 一、身份

| 项 | 值 |
|----|-----|
| npm 包 / 插件 id | `dsh-telegram-channel-zh` |
| 版本 | 0.14.0 |
| GitHub 仓库 | <https://github.com/ciskonc/dsh-telegram-channel-ru> |
| npm 包页面 | <https://www.npmjs.com/package/dsh-telegram-channel-zh> |
| 许可证 | MIT（上游版权声明保留在 [LICENSE](../LICENSE) 末尾） |
| 上游 | [hi-wenw/dsh-telegram-channel](https://github.com/hi-wenw/dsh-telegram-channel)（MIT） |
| 融合来源 | [danilinao/dsh-telegram-channel-ru](https://github.com/danilinao/dsh-telegram-channel-ru)（俄语分支，MIT） |

> **仓库名带 `-ru`、包名带 `-zh`**，这是历史遗留：仓库是俄语分支 fork 时的名字，为避免与上游包混淆改用 `-zh` 作包名。**仓库地址用 `-ru`，npm 包名用 `-zh`**，两者不可混用。

---

## 二、本地开发环境

- 代码副本：本仓库的 git 工作副本，`src/` 为事实来源，`lib/` 为构建产物
- 依赖：`npm install`（peer 依赖 `@deepseek-ai/dsh-*` 为 alpha 系列，与 DSH 0.2.x 兼容，**实测通过**）
- 门禁：`npm run check`（typecheck → build → test → test:lib）
- 浏览器测试：`npm run test:browser`，**Windows 上必须先设 `CHROME_PATH`** 指向 chromium 可执行文件，否则会静默跳过

---

## 三、发布链路

### 3.1 GitHub

```bash
./PUBLISH.sh --dry-run     # 先看要推什么
./PUBLISH.sh               # 推送当前分支 + 标签到 origin
```

令牌取自 `~/.dsh/.credentials.yaml` 的 `refs.GITHUB_TOKEN`，经 `GIT_ASKPASS` 传递，不落在命令行、shell 历史与 `.git/config`。需要对该仓库有写权限：fine-grained 令牌需 Contents: read/write，经典令牌需 repo scope。

### 3.2 npm（主通道：CI + Trusted Publishing）

推标签 `v*` 即触发 `.github/workflows/publish.yml`：

```
checkout → setup-node → npm ci → npm run check → 版本/注册表检查 → tag 与 package.json 版本一致性校验 → npm publish --provenance --access public
```

- 无需任何长期令牌：npm 信任本仓库的这个 workflow，通过 OIDC 换取短时效令牌
- 已发布过的版本会跳过 publish（幂等）
- 带 `--provenance`，证明可回溯到本仓库的这次构建

> ⚠️ **Trusted Publisher 只能为「已存在」的包配置。** 首次发布 `dsh-telegram-channel-zh` 必须先手动发一次：
>
> ```bash
> npm publish --provenance --access public
> ```
>
> 之后到 <https://www.npmjs.com/package/dsh-telegram-channel-zh/access> 配置 trusted publisher（仓库 `ciskonc/dsh-telegram-channel-ru` + workflow 文件名 `publish.yml`），此后推标签即可自动发布。
>
> 若 npm 账号对 granular token 的权限返回 403，可用 `npm trust github` 或在包页面配置。

### 3.3 npm（备用通道：本地令牌）

```bash
./PUBLISH-npm.sh --dry-run   # 只看发布成分
./PUBLISH-npm.sh             # 实际发布
```

令牌取自 `~/.dsh/.credentials.yaml` 的 `refs.NPM_TOKEN`，写入临时 npmrc（0600，退出时清理）。

### 3.4 版本与发版纪律

- **只对重大变更发版**：新功能、模型行为变化、大型重构。小改动直接提交到 `main`。
- 顺序：`npm run check` → `npm version <major|minor|patch> --no-git-tag-version` → 写 `CHANGELOG.md` → 提交 → `git tag vX.Y.Z` → `git push origin main --tags` → GitHub Release（描述取自 CHANGELOG）

---

## 四、插件市场清单

`docs/market/ciskonc__dsh-telegram-channel-zh.yml` 是向社区目录提 PR 用的 YAML 草稿，需放到对方仓库的 `data/plugins/<owner>__<repo>.yml` 位置。

- **不是** DSH 内置 plugin-market 的清单格式
- `name` 字段必须等于 **npm 包名** `dsh-telegram-channel-zh`
- `url` 指向 GitHub 仓库 `ciskonc/dsh-telegram-channel-ru`
- 描述的 `en` / `zh` 两个语种都要填

---

## 五、当前维护状态

### 已完成（0.14.0）

- 全部界面文案译为简体中文（Telegram 侧 344 行 + 客户端 `zh` 字典 54 键），保留 ru / en 作为回退
- 全部 Markdown 文档中文化；README 去掉俄英双份重复（540 → 357 行）并补目录
- 121 处测试断言同步为中文
- 包名 / 插件 id / 路由统一为 `dsh-telegram-channel-zh`
- 修复安装脚本默认源指向错误插件的问题
- 修复 Windows 上的行尾断言失败（`\n` → `\r?\n`）

### 已完成（0.14.0 之后、未发版）

- 修复 Windows 上 `npm run clean`（改为跨平台 `node:fs.rmSync`）
- 新增 `baseUrl` 配置（Cloudflare 反代）
- 长轮询毒丸（一条失败更新卡死后续消息）+ 网络重试
- 子代理识别改用 `delegationDepth`（重复推送根因）
- 历史页 markdown 渲染、表格支持、完成通知去抖
- 磁盘目录加载不再被 `agents.get` 拖垮（125s → <1s）
- 活动卡改造 → **pushMode 三模式**（`result` / `edit` / `stream`，默认 `edit`；`cardStyle` 已删除）
- `markdownToHtml` 补标题与列表渲染

### 待办

- [ ] 给 `settings/info` 加同源校验，裁剪返回体
- [ ] 通知回调加 sessionId 归属校验，默认 `notifyScope` 改为 `bound`
- [ ] 拒绝非私聊（`chat.type !== 'private'`）
- [ ] `/newproject` 加路径约束与二次确认
- [ ] 仓库加 `.gitattributes`（`* text=auto eol=lf`）
- [ ] 为 `catalog.ts` / `status.ts` / `models.ts` 补单元测试
- [ ] CI 增加 `pull_request` 触发
- [ ] 拆分 `bridge.ts`（4319 行，见审查报告的路线图）

完整的缺陷清单与严重级别见项目审查报告。
