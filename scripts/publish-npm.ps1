# publish-npm.ps1 — 在 Windows 上发布到 npm（DSH-telegram-channel-zh）
#
# 用法：
#   $env:NPM_TOKEN = 'npm_xxxxxxxx'     # 一次性发布令牌（见下方说明）
#   .\scripts\publish-npm.ps1
#   .\scripts\publish-npm.ps1 -DryRun
#   .\scripts\publish-npm.ps1 -Login      # 重新做一次 web 登录（浏览器 2FA）
#
# ── 为什么需要「对全包有写权限」的 granular token ──────────────────────────
#   npm 账号 ciskonc2 的两个既有令牌都是**包级授权**（仅 dsh-context-imports /
#   modsearch-plus），对**从未存在过的新包**没有写权限。此时 npm publish 会返回
#   403 "Your account has been temporarily suspended due to a recent
#   security-sensitive action" —— 这是 npm 的**误导性措辞**，并非账号被封。
#   正确做法：在 https://www.npmjs.com/settings/ciskonc2/tokens/granular-access-tokens/new
#   新建一个 Package Access = "Read and write for all packages"（或仅指定
#   dsh-telegram-channel-zh）的 granular token。
#
# ── 为什么不能直接 `npm publish` ────────────────────────────────────────
#   npm 的 web-OTP 流程要求 stdin/stdout 都是**真 TTY**
#   （npm/lib/utils/auth.js: `if (!process.stdin.isTTY || !process.stdout.isTTY) throw err`）。
#   在 PowerShell 里 `npm publish | Tee-Object ...` 或 `> file` 会让 stdout 变成管道，
#   npm 便判定为非交互、直接抛 EOTP。本脚本让 node **直接继承控制台**。
#
# ── 长期方案 ────────────────────────────────────────────────────────────
#   配好 Trusted Publishing（仓库 ciskonc/dsh-telegram-channel-ru + workflow publish.yml）后，
#   推 v* 标签即由 CI 自动发布，**不再需要任何 token**。

[CmdletBinding()]
param(
  [switch]$DryRun,
  [switch]$Login
)

$ErrorActionPreference = 'Stop'

# scripts/ 的父目录就是仓库根（src/）。不要多套一层 Parent。
$RepoDir = Split-Path $PSScriptRoot -Parent
$npmCli = Join-Path $env:APPDATA 'npm\node_modules\npm\bin\npm-cli.js'
$node = 'C:\Program Files\nodejs\node.exe'

if (-not (Test-Path -LiteralPath $npmCli)) {
  throw "找不到 npm-cli.js：$npmCli"
}
if (-not (Test-Path -LiteralPath $node)) {
  $node = (Get-Command node -ErrorAction SilentlyContinue).Source
  if (-not $node) { throw '找不到 node 可执行文件' }
}
if (-not (Test-Path -LiteralPath (Join-Path $RepoDir 'package.json'))) {
  throw "仓库根目录不对（找不到 package.json）：$RepoDir"
}

Set-Location $RepoDir

if ($Login) {
  Write-Host '=== npm web 登录（浏览器会要求安全密钥 2FA）===' -ForegroundColor Cyan
  & $node $npmCli login --auth-type=web --registry=https://registry.npmjs.org/
  Write-Host "登录完成。账号：$(& $node $npmCli whoami)" -ForegroundColor Green
  return
}

# 临时 userconfig：只在本次发布使用，不改动 ~/.npmrc
$tmpUserConfig = $null
$npmArgs = @($npmCli, 'publish', '--access', 'public')

if ($env:NPM_TOKEN) {
  $tmpDir = Join-Path $env:TEMP ("npmrc-pub-{0}" -f ([guid]::NewGuid().ToString('N').Substring(0, 8)))
  New-Item -ItemType Directory -Path $tmpDir -Force | Out-Null
  $tmpUserConfig = Join-Path $tmpDir '.npmrc'
  Set-Content -Path $tmpUserConfig -Value ("//registry.npmjs.org/:_authToken={0}" -f $env:NPM_TOKEN) -Encoding utf8 -NoNewline
  $npmArgs += @('--userconfig', $tmpUserConfig)
  Write-Host '使用环境变量 NPM_TOKEN 中的令牌（临时 userconfig，不改动 ~/.npmrc）' -ForegroundColor Cyan
} else {
  Write-Host '未设置 $env:NPM_TOKEN —— 将使用 ~/.npmrc 中的令牌。' -ForegroundColor DarkGray
  Write-Host '提示：包级授权的令牌无法发布新包，需要一个 Package Access = 全部包读写的 granular token。' -ForegroundColor DarkGray
}

if ($DryRun) {
  $npmArgs = @($npmArgs[0], 'publish', '--dry-run')
  if ($tmpUserConfig) { $npmArgs += @('--userconfig', $tmpUserConfig) }
}

Write-Host ''
Write-Host '=== 即将在真实控制台中运行 npm publish ===' -ForegroundColor Cyan
Write-Host "工作目录：$RepoDir"
if (-not $DryRun) {
  Write-Host '若浏览器打开 npm CLI 授权页，请点确认/批准。' -ForegroundColor Yellow
}
Write-Host ''

try {
  # 关键：以 node 直接启动并继承当前控制台，stdin/stdout 才是 TTY。
  # 不能用 `npm publish *> file` 或 `| Tee-Object`，那会让 npm 失去 TTY。
  & $node @npmArgs
  $code = $LASTEXITCODE
} finally {
  if ($tmpUserConfig) {
    Remove-Item -LiteralPath (Split-Path $tmpUserConfig -Parent) -Recurse -Force -ErrorAction SilentlyContinue
  }
}

Write-Host ''
if ($code -eq 0) {
  if ($DryRun) {
    Write-Host 'DryRun 通过（**未**真正发布，registry 上还没有这个包）。' -ForegroundColor Green
    Write-Host '去掉 -DryRun 再跑一次即正式发布：.\scripts\publish-npm.ps1' -ForegroundColor DarkGray
  } else {
    $pkgName = (Get-Content (Join-Path $RepoDir 'package.json') -Raw | ConvertFrom-Json).name
    Write-Host "发布成功：$(& $node $npmCli view $pkgName version)" -ForegroundColor Green
  }
} else {
  Write-Host "发布失败（退出码 $code）。" -ForegroundColor Red
  Write-Host '  · 403 "temporarily suspended" → 令牌是包级授权，对新包无写权；需新建 Package Access = 全部包读写的 granular token' -ForegroundColor Yellow
  Write-Host '  · EOTP / 未弹授权页 → 先跑 .\scripts\publish-npm.ps1 -Login 做一次 web 登录' -ForegroundColor Yellow
  Write-Host '  · 账号启用了安全密钥 2FA → 浏览器授权页需要插安全密钥并触摸确认' -ForegroundColor Yellow
}
exit $code
