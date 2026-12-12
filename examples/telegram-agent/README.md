# Telegram 遥控 —— 示例

把 Telegram 接入**运行中**的 DSH Web 会话（同一条对话轨迹）。

## 推荐：一键安装

参见根目录 [README](../../README.md#一键安装脚本)：

```powershell
irm https://raw.githubusercontent.com/ciskonc/dsh-telegram-channel-ru/main/scripts/install.ps1 | iex
```

注意：脚本默认安装源指向原版仓库，安装本 fork 需带 `-Source
'github:ciskonc/dsh-telegram-channel-ru'` 覆盖（见根 README 的
[关于本 fork](../../README.md#关于本-fork)）。

或从本地克隆执行：

```powershell
..\..\scripts\install.ps1 -Source 'github:ciskonc/dsh-telegram-channel-ru' -Token '...' -UserId '123456789'
```

## 手动安装

```powershell
$env:DSH_TELEGRAM_TOKEN = '123456:ABC...'
$env:DSH_TELEGRAM_ALLOWED_USER_IDS = '123456789'
dsh plugin --profile web add github:ciskonc/dsh-telegram-channel-ru
```

可选的 YAML 白名单（仅按 `id` 覆写——**不要**重复 insert）：
[`cordis.patch.example.yml`](cordis.patch.example.yml)

然后：`dsh web` → 手机上 `/sessions` → 工作区 → 会话 → 绑定。可选 `/model`。
`/unbind` 只断开手机，会话在电脑上继续运行。
