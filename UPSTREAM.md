# 出处、构建与同步

`dsh-telegram-channel` 是 **[hi-wenw/dsh-telegram-channel](https://github.com/hi-wenw/dsh-telegram-channel)
的俄语克隆版，并带有增强**（原版为 MIT）。基础是提交 `7af6cef`（版本
`0.3.5`）；我们的提交叠加在其上，因此历史中既能看到原作者，也能看到我们的
改动。`upstream` 是与原版同步用的普通 remote。

```
origin    https://github.com/ciskonc/dsh-telegram-channel-ru.git
upstream  https://github.com/hi-wenw/dsh-telegram-channel.git
```

> 注：本文档描述的是上游作者（danilinao）的原始仓库布局；本副本（ciskonc
> fork）的 `origin` 为 <https://github.com/ciskonc/dsh-telegram-channel-ru.git>。

## 在基础之上做了什么

1. **俄语界面。** 所有面向用户的文案：`/start`、`/help`、Telegram 命令菜单、
   `/status`、`/compact`、`/model`、`/rich`、选择器、通知、错误文本。外加
   机器人资料卡（`setMyDescription`、`setMyShortDescription`）——之前是空的。
2. **归档会话从选择菜单隐藏。** 比较两种 id 写法（`session-<uuid>` 与
   `<uuid>`），遵循投影标志 `archived`/`archivedAt` 与 `archivedSessionIds`。
   没有存活会话的工作区同样消失。
3. **会话按钮上显示名称：** `N. <名称> ▶/▷`，名称取自会话标题 → 首条消息
   （`titleInput.first.text`）→ `工作区 · 日期`。冷会话的名称经宿主投影
   拉取（按 `updatedAt` 缓存）。
4. **适配 DSH 0.2.x。** 0.3.5 插件依赖 `apiProxy` 服务，0.2 中已不存在：菜单
   曾降级为「仅运行中的会话」。现在目录、模型与会话创建走 Web UI 自己使用的
   宿主服务：`workspaceRegistry`（工作区排序 + 归档）、
   `sessionController.list()`（带投影的全部会话）、
   `sessionController.modelCatalog()` / `selectModel()`（模型）、`create()`
   （`/new`）与 `prompt()`（图片）。`apiProxy` 路径为旧宿主保留，服务可用时
   仍会使用。
5. **手机上管理项目与会话。** 工作区列表显示全部项目，包括空项目；空工作区
   可创建会话。`/newproject` 经 `workspaceRegistry.create` 添加文件夹，
   🗄/`/archive` 经 `workspaceRegistry.archiveSession(id,
   { stopActivity: true })` 归档会话。
6. **折叠块输出与历史。** 工具调用带完整参数发送，推理过程为独立块，两者都
   放在 `<blockquote expandable>` 里（点击前折叠）。绑定时经
   `sessionController.page` 显示最后一页历史（提问、回答、折叠的工具调用），
   「⬅ 更早」按钮按 `beforeSeq` 翻页，`/history` 手动翻页。
7. **可恢复的归档。** `/archived` + 按钮「↩」→
   `workspaceRegistry.unarchiveSession(id)`。
8. **状态通知。** `turn/end` 按原因分类：`completed`（✅）、`error`（文本 +
   按代码/文本给出的提示）、`max-tokens`、`blocked`、`aborted`、
   `interrupted`；agent 提问以「❓ 会话提问，等待回答」+ 会话名与项目名送达
   （项目取自工作区注册表，否则取 cwd 的 basename）。通知通道与绑定无关：
   默认机器人关注所有会话（`/notify every`），`/notify bound` 收窄到已绑定
   会话，`/notify on | errors | off` 选择事件集合。状态存于
   `telegram-channel-bindings.json`（`notifyPrefs`、`notifyScope`、
   `knownChats`）；对机器人的任何操作都会记住该聊天。

相关代码：`src/catalog.ts`（`normalizeSessionId`、`isArchived`、
`loadCatalogFromHost`、`resolveSessionTitle`）、`src/bridge.ts`
（`sessionButtonText`、`ensureSessionNames`）、`src/client.ts` +
`src/bridge.ts`（机器人资料卡）。

## 构建

`src/` 是唯一事实来源，`lib/` 是构建产物（`npm run build`，tsc）。0.8.0
之前宿主上没有可用的构建链，`lib/` 与 `src/` 靠手工并行维护；这导致了不一致
（例如 `lib/*.d.ts` 仍是中文的）。现在构建可用，无需再手工复制代码：

```bash
npm install      # tsc、tsx、@types/node + 用于类型的 DSH peer 包
npm run check    # typecheck → build → 测试 → 构建新鲜度检查
```

细节与发布见 [BUILD.md](BUILD.md)。

## 安装与版本

```bash
# 从 GitHub 在线安装（当前所用的方式）
dsh plugin --profile web add github:ciskonc/dsh-telegram-channel-ru
# 从本目录开发
dsh plugin --profile web add link:/home/alexey/projects/tg-bot-dsh
systemctl restart dsh        # 插件仅在启动时挂载
```

> 2026-10-21 搬迁：代码位于 `/home/alexey/projects/tg-bot-dsh`。当晚配置
> 文件改用在线安装——`github:danilinao/dsh-telegram-channel-ru`（0.8.0）；
> 符号链接 `/home/alexey/dsh-plugins/dsh-telegram-channel` 不再使用，仅在
> 开发时需要回到 `link:` 时有用。

自 0.8.0 起，peer 范围 `@deepseek-ai/dsh*` 以 0.2.x 运行时为准
（`^0.2.1-alpha.2`），因此 0.2.x 宿主不再需要 `allow-version` 豁免。
**DSH 0.3.0-rc.1 不满足该范围**（`dsh-agent` / `dsh-llm` / `dsh-session`
的 semver 上限 `<0.3.0` 不匹配预发布版），在 0.3 宿主上会被拒绝加载——
此时签发豁免（放宽 peer 范围属发版决策，另行评估）：

```bash
dsh plugin --profile web allow-version dsh-telegram-channel-zh@<version> \
  --dsh-version <dsh version> --accept-risk
```

豁免累积在 `~/.dsh/profiles/web/compatibility.json`。插件以 `link:` 接入
时——仓库里的修改在 `dsh` 重启后生效。

## 与原版同步

```bash
git fetch upstream
git log --oneline upstream/master..HEAD        # 我们叠加了什么
git rebase upstream/master                     # 把我们的提交移到最新原版之上
```

rebase 之后必做：`npm run check`，并翻译新增文案
（`python3 -c "import re,sys;..."` 或 ripgrep 的
`git grep -nP '[\x{4e00}-\x{9fff}]' src/`）。俄语文案在 `src/commands.ts`
中，经构建进入 `lib/`。

## 发布

```bash
./PUBLISH.sh              # push main + 标签
./PUBLISH.sh --dry-run    # 查看将推送的内容
```

令牌从 `~/.dsh/.credentials.yaml`（`refs.GITHUB_TOKEN`）读取，经
`GIT_ASKPASS` 传给 git——不会出现在 `.git/config`、shell 历史或仓库中。
需要 `Contents: write` 权限；通过 API 修改仓库描述与主题还需
`Administration: write`（否则在 Web 界面手动操作）。
