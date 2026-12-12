# publish-npm.ps1 — 在 Windows 上发布到 npm（DSH-telegram-channel-zh）
#
# 为什么需要这个脚本：
#   npm 的 web-OTP 发布流程要求 **stdin 和 stdout 都是真 TTY**
#   （见 npm/lib/utils/auth.js: `if (!process.stdin.isTTY || !process.stdout.isTTY) throw err`）。
#   在 PowerShell 里直接 `npm publish | Tee-Object ...` 或 `> file` 会让 stdout 变成管道，
#   npm 便判定为非交互，直接抛 EOTP 并退出 —— 即使账号已登录、2FA 也已通过。
#   所以必须让 node **直接继承控制台**，不能用 PowerShell 的 -Command 管道。
#
# 用法：
#   .\scripts\publish-npm.ps1              # 发布（会开新控制台窗口跑 npm publish）
#   .\scripts\publish-npm.ps1 -DryRun      # 只看发布成分
#   .\scripts\publish-npm.ps1 -Login       # 先做一次 web 登录（浏览器 2FA）
#
# 发布流程（npm 12 + 2FA 账号）：
#   1) 首次需 `npm login --auth-type=web`：浏览器会要求安全密钥 2FA，验证通过即写入 web session
#   2) `npm publish` 会自动打开浏览器到 npm 的 CLI 授权页，**在该页点确认/批准**
#      npm CLI 随后轮询拿到一次性 token 并完成上传
#   3) 配好 Trusted Publishing 后，CI（推 v* 标签）即可自动发布，**不再需要任何 token**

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

# 注意：不要用 $args —— 它是 PowerShell 的自动变量，赋值会覆盖脚本实参。
$npmArgs = @($npmCli, 'publish', '--access', 'public')
if ($DryRun) { $npmArgs = @($npmCli, 'publish', '--dry-run') }

Write-Host '=== 即将在真实控制台中运行 npm publish ===' -ForegroundColor Cyan
Write-Host "工作目录：$RepoDir"
Write-Host '浏览器会打开 npm CLI 授权页 —— 请在该页点确认/批准。' -ForegroundColor Yellow
Write-Host ''

# 关键：以 node 直接启动并继承当前控制台，stdin/stdout 才是 TTY。
# 不能用 `npm publish *> file` 或 `| Tee-Object`，那会让 npm 失去 TTY。
& $node @npmArgs
$code = $LASTEXITCODE

if ($code -eq 0) {
  Write-Host ''
  if ($DryRun) {
    Write-Host 'DryRun 通过（**未**真正发布，registry 上还没有这个包）。' -ForegroundColor Green
    Write-Host '去掉 -DryRun 再跑一次即正式发布：.\scripts\publish-npm.ps1' -ForegroundColor DarkGray
  } else {
    $pkgName = (Get-Content (Join-Path $RepoDir 'package.json') -Raw | ConvertFrom-Json).name
    Write-Host "发布成功：$(& $node $npmCli view $pkgName version)" -ForegroundColor Green
  }
} else {
  Write-Host ''
  Write-Host "发布失败（退出码 $code）。常见原因：" -ForegroundColor Red
  Write-Host '  · EOTP 且未打开授权页 → 先跑 .\scripts\publish-npm.ps1 -Login 做一次 web 登录'
  Write-Host '  · 账号启用了安全密钥 2FA → 浏览器授权页需要插安全密钥并触摸确认'
  Write-Host "  · 注册表核验：& $node $npmCli view dsh-telegram-channel-zh version" -ForegroundColor DarkGray
}
exit $code
