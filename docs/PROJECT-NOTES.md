# tg-bot-dsh 项目笔记

DeepSeek Harness Telegram 机器人的开发项目——`dsh-telegram-channel` 的
分支。

- 插件代码：`/home/alexey/projects/tg-bot-dsh`（本目录，git 仓库）
- 发布位置：<https://github.com/danilinao/dsh-telegram-channel-ru>
- 在 DSH 中的接入：`web` 配置文件，依赖
  `github:danilinao/dsh-telegram-channel-ru`（从 GitHub 在线安装），
  `~/.dsh/profiles/web/cordis.patch.yml` 中的行 `- id: dsh-telegram-channel`

项目记忆（架构、踩坑、决策）：
`/home/alexey/agent-memory/projects/tg-bot-dsh/` —— `MEMORY.md`、
`state.md`、`NOW.md`。

## 2026-10-21 搬迁

此前代码位于 `/home/alexey/dsh-plugins/dsh-telegram-channel`。整个项目目录
（连同 `.git`、`lib/`、`tests/`、`node_modules/`）已搬入新位置，原处留下
符号链接：

```bash
/home/alexey/dsh-plugins/dsh-telegram-channel -> /home/alexey/projects/tg-bot-dsh
```

符号链接是为了不必修改 DSH 配置文件：
`~/.dsh/profiles/web/package.json` 中的依赖写的是
`link:/home/alexey/dsh-plugins/dsh-telegram-channel`，Node/pnpm 经符号链接
解析到新目录。搬迁后的验证：

```bash
readlink -f ~/.dsh/profiles/web/node_modules/dsh-telegram-channel
# → /home/alexey/projects/tg-bot-dsh
```

如果将来要移除符号链接——先把配置文件 `package.json` 中的 `link:` 改写为
`/home/alexey/projects/tg-bot-dsh` 并重装（在 `~/.dsh/profiles/web` 执行
`pnpm install`），否则插件无法挂载，Web 将失去遥控器。

## 在线安装（2026-10-21 晚）

插件从 `link:` 切换为**从 GitHub** 安装：

```bash
dsh plugin --profile web remove dsh-telegram-channel
dsh plugin --profile web add github:danilinao/dsh-telegram-channel-ru
```

pnpm 自己把 `link:` 替换为 `github:`（一条 `add` 命令即可），配置文件中
现在是 `"dsh-telegram-channel": "github:danilinao/dsh-telegram-channel-ru"`，
安装的副本是 `main` 分支的 `0.8.0`（连同构建好的 `lib/`）。
`cordis.patch.yml` 中的令牌配置行未动：`id` 覆写与包的来源彼此独立。

这带来什么变化：

- 对本目录的修改**不再**自动进入机器人——安装的是 git 副本。开发时改回
  `link:`：`dsh plugin --profile web add
  link:/home/alexey/projects/tg-bot-dsh`（旧符号链接
  `/home/alexey/dsh-plugins/dsh-telegram-channel` 已不需要，但仍保留）；
- 更新：推送后执行 `dsh plugin --profile web add
  github:danilinao/dsh-telegram-channel-ru`（或固定到标签/提交：
  `github:danilinao/dsh-telegram-channel-ru#v0.9.0`）；
- 任何依赖变更之后都需要重启 `dsh`——插件在启动时挂载。

## 插件市场（plugin-market）

`dshmarket` 展示的目录是
[awesome-dsh-plugin/awesome-dsh-plugin](https://github.com/awesome-dsh-plugin/awesome-dsh-plugin)
的列表（6254 条记录，`https://awesome-dsh-plugin.com/plugins.json`）。添加
自己的条目只需经 PR 在 `data/plugins/<owner>__<repo>.yml` 放一个 YAML
文件；模板见 `docs/market/danilinao__dsh-telegram-channel.yml`。

目录的要求（来自 `contributing.md`）：

- `package.json` 中声明了 `dsh.bundle` —— 我们有（`cordis.patch.yml`）；
- 仓库存在超过 1 天，有真实代码与持续维护；
- 仓库带 GitHub-topic `dsh-plugin`；
- 类别取自列表 —— 我们是 `remote`；
- 描述为切题的一行文字，不搞营销。

PR 需要对他人仓库的访问权限（fork/PR）：存放在
`~/.dsh/.credentials.yaml`（`refs.GITHUB_TOKEN`）的 fine-grained 令牌只对
`danilinao/dsh-telegram-channel-ru` 授权——fork、topics、PR 它都开不了
（实测：`403 Resource not accessible by personal access token`）。需要带
`public_repo` 的令牌（classic）或手动发 PR。
