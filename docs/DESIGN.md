# 设计：面向运行中 DSH 会话的 Telegram 遥控

日期：2026-08-14
状态：已批准（交付 MVP）

## 目标

用手机 Telegram 遥控**运行中**的 DeepSeek Harness agent，处于同一个
`dsh web` 进程内（Codex 风格）。Web 会话是唯一事实来源；Telegram 只做接入
——**不**创建并行 agent。

## MVP

- 白名单鉴权 + long poll
- `/sessions` 以 inline 键盘列出 `ctx.agents.list()` / `roots()`
- 绑定聊天 → 存活 `Agent`；纯文本 → `agent.followup`
- 将 `session/event`（`turn/start`、`assistant/message`）镜像到绑定该会话 id
  的所有 Telegram 聊天
- `/unbind` 只解除绑定（绝不 dispose 宿主 agent）
- 存活列表为空 → 提示先在 Web 中打开一个对话

## 非目标（留待后续）

- 磁盘恢复 / 历史搜索
- 自动创建并行 agent
- 流式原位编辑、媒体、webhook

## 绑定规则

- 一个 Telegram 聊天 → 至多绑定一个 agent；重新选择即替换
- 多个聊天可绑定同一存活 agent（全部接收镜像）
- `stop()` 时：只清除绑定；不 dispose 存活 agent
