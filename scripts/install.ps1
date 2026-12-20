#Requires -Version 5.1
# Safe for: irm .../install.ps1 | iex
# Also: powershell -File install.ps1 -Action start
& {
<#
.SYNOPSIS
  dsh-telegram-channel-zh manager menu: install / start / stop / status.

.EXAMPLE
  irm https://raw.githubusercontent.com/ciskonc/dsh-telegram-channel-ru/main/scripts/install.ps1 | iex

.EXAMPLE
  .\scripts\install.ps1 -Action start
  .\scripts\install.ps1 -Action install -Token '...' -UserId '123'
#>
[CmdletBinding()]
param(
  [ValidateSet('', 'menu', 'install', 'start', 'stop', 'status', 'open')]
  [string] $Action = '',
  [string] $Token = $env:DSH_TELEGRAM_TOKEN,
  [string] $UserId = $env:DSH_TELEGRAM_ALLOWED_USER_IDS,
  [string] $ProfileName = 'web',
  [string] $Source = 'github:ciskonc/dsh-telegram-channel-ru',
  [int] $Port = 3080,
  [switch] $Local,
  [switch] $NoPersist
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

function Write-Step([string] $Message) {
  Write-Host ""
  Write-Host ("==> " + $Message) -ForegroundColor Cyan
}

function Write-Ok([string] $Message) {
  Write-Host $Message -ForegroundColor Green
}

function Write-Warn2([string] $Message) {
  Write-Host $Message -ForegroundColor Yellow
}

function Ensure-Command([string] $Name) {
  if (-not (Get-Command $Name -ErrorAction SilentlyContinue)) {
    throw ("Command not found: " + $Name + ". Install DeepSeek Harness CLI (dsh) and add it to PATH.")
  }
}

function Get-DshHome {
  if ($env:DSH_HOME) { return $env:DSH_HOME }
  return (Join-Path $env:USERPROFILE '.dsh')
}

function Get-ProfileDir {
  $dir = Join-Path (Get-DshHome) ('profiles\' + $ProfileName)
  if (-not (Test-Path -LiteralPath $dir)) {
    throw ("Profile directory not found: " + $dir + "`nRun dsh web once first.")
  }
  return $dir
}

function Set-UserEnv([string] $Name, [string] $Value) {
  Set-Item -Path ("Env:" + $Name) -Value $Value
  if (-not $NoPersist) {
    [Environment]::SetEnvironmentVariable($Name, $Value, 'User')
  }
}

function Get-UserEnv([string] $Name) {
  $v = [Environment]::GetEnvironmentVariable($Name, 'User')
  if ($v) { return $v }
  return [Environment]::GetEnvironmentVariable($Name, 'Process')
}

# ---- 凭据保护（§7 部署前加固）----
# token 不再写注册表明文用户环境：用 DPAPI(CurrentUser) 加密存到用户私有文件，
# 仅当前用户账户可解密；脚本全程不回显 token 值。
function Get-TelegramTokenProtectedFile {
  return (Join-Path (Join-Path (Get-DshHome) 'credentials') 'telegram-token.protected')
}

function Save-TelegramTokenProtected([string] $TokenValue) {
  $file = Get-TelegramTokenProtectedFile
  $dir = Split-Path -Parent $file
  if (-not (Test-Path -LiteralPath $dir)) {
    New-Item -ItemType Directory -Path $dir -Force | Out-Null
  }
  Add-Type -AssemblyName System.Security -ErrorAction SilentlyContinue
  $plain = [System.Text.Encoding]::UTF8.GetBytes($TokenValue)
  try {
    $protected = [System.Security.Cryptography.ProtectedData]::Protect(
      $plain, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser)
    $tmp = $file + '.' + [guid]::NewGuid().ToString('N') + '.tmp'
    [System.IO.File]::WriteAllBytes($tmp, $protected)
    Move-Item -LiteralPath $tmp -Destination $file -Force
  } finally {
    [Array]::Clear($plain, 0, $plain.Length)
  }
}

function Get-TelegramTokenProtected {
  $file = Get-TelegramTokenProtectedFile
  if (-not (Test-Path -LiteralPath $file)) { return $null }
  Add-Type -AssemblyName System.Security -ErrorAction SilentlyContinue
  $plain = $null
  try {
    $protected = [System.IO.File]::ReadAllBytes($file)
    $plain = [System.Security.Cryptography.ProtectedData]::Unprotect(
      $protected, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser)
    return [System.Text.Encoding]::UTF8.GetString($plain)
  } catch {
    return $null
  } finally {
    if ($null -ne $plain) { [Array]::Clear($plain, 0, $plain.Length) }
  }
}

# pnpm 10+/11: package-name alone does NOT approve git/tarball installs.
# Need the stable repo key (works across commits). See: https://pnpm.io/settings/build
function Get-AllowBuildsEntries {
  return @(
    '  dsh-telegram-channel-zh: true'
    "  'dsh-telegram-channel-zh@git+https://github.com/ciskonc/dsh-telegram-channel-ru.git': true"
  )
}

function Ensure-AllowBuilds([string] $ProfileDir) {
  $path = Join-Path $ProfileDir 'pnpm-workspace.yaml'
  $entries = Get-AllowBuildsEntries
  $block = (@('allowBuilds:') + $entries) -join "`r`n"

  if (-not (Test-Path -LiteralPath $path)) {
    $content = @(
      'packages:'
      '  - .'
      ''
      'nodeLinker: hoisted'
      'autoInstallPeers: false'
      ''
      $block
    ) -join "`r`n"
    Set-Content -LiteralPath $path -Value $content -Encoding utf8
    Write-Host ("Created " + $path + " (allowBuilds)")
    return
  }

  $raw = Get-Content -LiteralPath $path -Raw
  # Drop pnpm auto-placeholders ("set this to true or false") for this package.
  $raw = [regex]::Replace(
    $raw,
    '(?m)^\s*[''"]?dsh-telegram-channel-zh@https://codeload\.github\.com/[^\r\n]+:\s*set this to true or false\s*\r?\n?',
    ''
  )

  $repoKeyPresent = $raw -match 'dsh-telegram-channel-zh@git\+https://github\.com/ciskonc/dsh-telegram-channel-ru\.git'
  $nameKeyPresent = $raw -match '(?m)^\s*dsh-telegram-channel-zh\s*:\s*true\s*$'
  if ($repoKeyPresent -and $nameKeyPresent) {
    Write-Host 'allowBuilds already present (git repo + package name), skip'
    return
  }

  $toInsert = @()
  if (-not $nameKeyPresent) { $toInsert += '  dsh-telegram-channel-zh: true' }
  if (-not $repoKeyPresent) {
    $toInsert += "  'dsh-telegram-channel-zh@git+https://github.com/ciskonc/dsh-telegram-channel-ru.git': true"
  }
  $insertText = ($toInsert -join "`r`n")

  if ($raw -match '(?m)^allowBuilds\s*:') {
    $raw = $raw -replace '(?m)^(allowBuilds\s*:)', ('$1' + "`r`n" + $insertText)
    Set-Content -LiteralPath $path -Value ($raw.TrimEnd() + "`r`n") -Encoding utf8
    Write-Host ("Updated allowBuilds (git repo approval) -> " + $path)
    return
  }

  Add-Content -LiteralPath $path -Value ("`r`n" + $block + "`r`n") -Encoding utf8
  Write-Host ("Appended allowBuilds -> " + $path)
}

function Get-ListenPids([int] $ListenPort) {
  $pids = @()
  try {
    $pids = @(
      Get-NetTCPConnection -LocalPort $ListenPort -State Listen -ErrorAction SilentlyContinue |
        Select-Object -ExpandProperty OwningProcess -Unique
    )
  } catch {
    $pids = @()
  }
  if ($pids.Count -eq 0) {
    $lines = netstat -ano | Select-String -Pattern 'LISTENING' | Select-String -Pattern (':' + $ListenPort + '\s')
    foreach ($line in $lines) {
      if ($line -match '\s(\d+)\s*$') {
        $pids += [int]$Matches[1]
      }
    }
    $pids = @($pids | Select-Object -Unique)
  }
  return $pids
}

function Get-DshWebPids {
  $found = @()
  Get-CimInstance Win32_Process -Filter "Name='node.exe'" -ErrorAction SilentlyContinue | ForEach-Object {
    $cmd = [string]$_.CommandLine
    if ($cmd -match 'bin\.js' -and $cmd -match '\bweb\b' -and $cmd -match 'deepseek-ai') {
      $found += [int]$_.ProcessId
    } elseif ($cmd -match 'dsh\\lib\\bin\.js' -and $cmd -match '\bweb\b') {
      $found += [int]$_.ProcessId
    }
  }
  return @($found | Select-Object -Unique)
}

# ---- 进程归属校验（§7 部署前加固：Invoke-Stop 仅停目标 profile）----
function Test-ProcessIsDshWeb {
  param([int] $ProcessId)
  $proc = Get-CimInstance Win32_Process -Filter ('ProcessId=' + $ProcessId) -ErrorAction SilentlyContinue
  if (-not $proc) { return $false }
  $name = [string]$proc.Name
  $cmd = [string]$proc.CommandLine
  if ($name -notmatch '^(node|dsh)') { return $false }
  if ($cmd -notmatch 'bin\.js' -or $cmd -notmatch '\bweb\b') { return $false }
  return $true
}

function Test-ProcessBelongsToProfile {
  param([int] $ProcessId, [string] $ProfileDir)
  if (-not (Test-ProcessIsDshWeb $ProcessId)) { return $false }
  $proc = Get-CimInstance Win32_Process -Filter ('ProcessId=' + $ProcessId) -ErrorAction SilentlyContinue
  if (-not $proc) { return $false }
  $cmd = [string]$proc.CommandLine
  if ($ProfileDir -and $cmd.IndexOf($ProfileDir, [System.StringComparison]::OrdinalIgnoreCase) -ge 0) { return $true }
  if ($cmd -match ('--profile\s+' + [regex]::Escape($ProfileName))) { return $true }
  return $false
}

function Show-Status {
  Write-Step ('Status (profile=' + $ProfileName + ', port=' + $Port + ')')

  $token = Get-TelegramTokenProtected
  if (-not $token) { $token = Get-UserEnv 'DSH_TELEGRAM_TOKEN' }
  $allow = Get-UserEnv 'DSH_TELEGRAM_ALLOWED_USER_IDS'
  if ($token) { Write-Ok ('Token: set (length ' + $token.Length + ')') } else { Write-Warn2 'Token: NOT set (DSH_TELEGRAM_TOKEN)' }
  if ($allow) { Write-Ok ('Allowlist: ' + $allow) } else { Write-Warn2 'Allowlist: NOT set (DSH_TELEGRAM_ALLOWED_USER_IDS)' }

  $profileDir = $null
  try { $profileDir = Get-ProfileDir } catch { Write-Warn2 $_.Exception.Message }
  if ($profileDir) {
    $pkg = Join-Path $profileDir 'package.json'
    if (Test-Path -LiteralPath $pkg) {
      $raw = Get-Content -LiteralPath $pkg -Raw
      if ($raw -match 'dsh-telegram-channel') {
        Write-Ok ('Plugin: found in ' + $pkg)
      } else {
        Write-Warn2 'Plugin: not in package.json yet (choose 1 to install)'
      }
    }
  }

  $listen = @(Get-ListenPids $Port)
  if ($listen.Count -gt 0) {
    Write-Ok ('dsh web: RUNNING  http://127.0.0.1:' + $Port + '  (PID ' + ($listen -join ', ') + ')')
  } else {
    Write-Warn2 ('dsh web: not listening on port ' + $Port + ' (choose 2 to start)')
  }
}

function Invoke-Install {
  Ensure-Command 'dsh'

  $useToken = $Token
  $useUserId = $UserId
  if (-not $useToken) { $useToken = Get-UserEnv 'DSH_TELEGRAM_TOKEN' }
  if (-not $useUserId) { $useUserId = Get-UserEnv 'DSH_TELEGRAM_ALLOWED_USER_IDS' }

  if (-not $useToken) {
    $useToken = Read-Host 'Paste BotFather Bot Token'
  }
  $useToken = ([string]$useToken).Trim()
  if (-not $useToken) { throw 'Missing Bot Token.' }

  if (-not $useUserId) {
    $useUserId = Read-Host 'Paste Telegram numeric User ID (@userinfobot)'
  }
  $useUserId = ([string]$useUserId).Trim()
  if ($useUserId -notmatch '^[0-9]+(,[0-9]+)*$') {
    throw ("User ID must be numeric (comma-separated ok), got: '" + $useUserId + "'")
  }
  $useUserId = ($useUserId -replace '\s+', '')

  Write-Step 'Save credentials (no plaintext token in registry / shell profile)'
  # token 仅写入当前进程环境 + DPAPI(CurrentUser) 加密落盘；不写注册表明文用户环境
  Set-Item -Path 'Env:DSH_TELEGRAM_TOKEN' -Value $useToken
  if ($NoPersist) {
    Write-Warn2 '(-NoPersist: token not persisted; set it in the DSH Web settings page instead)'
  } else {
    try {
      Save-TelegramTokenProtected $useToken
      Write-Host ('DSH_TELEGRAM_TOKEN = (saved via DPAPI CurrentUser, length ' + $useToken.Length + ')')
    } catch {
      Write-Warn2 ('Token could not be persisted: ' + $_.Exception.Message)
    }
  }
  # USER_ID 非敏感，仍写用户环境（注册表）
  Set-UserEnv 'DSH_TELEGRAM_ALLOWED_USER_IDS' $useUserId
  Write-Host ('DSH_TELEGRAM_ALLOWED_USER_IDS = ' + $useUserId)
  Write-Host 'Recommended: set the bot token in the DSH Web settings page (config.token, secret channel).'

  $profileDir = Get-ProfileDir
  Write-Step 'Ensure pnpm allowBuilds'
  Ensure-AllowBuilds $profileDir

  $installSource = $Source
  if ($Local) {
    $scriptRoot = $PSScriptRoot
    if (-not $scriptRoot -and $MyInvocation.MyCommand.Path) {
      $scriptRoot = Split-Path -Parent $MyInvocation.MyCommand.Path
    }
    if (-not $scriptRoot) {
      throw 'Cannot use -Local with remote irm|iex. git clone first, then run local script.'
    }
    $installSource = (Resolve-Path (Join-Path $scriptRoot '..')).Path
  }

  Write-Step ('Install plugin: dsh plugin --profile ' + $ProfileName + ' add ' + $installSource)
  & dsh plugin --profile $ProfileName add $installSource
  if ($LASTEXITCODE -ne 0) {
    throw ('dsh plugin add failed (exit=' + $LASTEXITCODE + '). Try: dsh plugin --profile ' + $ProfileName + ' remove dsh-telegram-channel-zh')
  }

  Write-Ok 'Install complete.'
  Write-Host 'Next: choose 2 to start dsh web -> open a Web chat -> phone /sessions'
}

function Invoke-Start {
  Ensure-Command 'dsh'
  $listen = @(Get-ListenPids $Port)
  if ($listen.Count -gt 0) {
    Write-Warn2 ('Already running: http://127.0.0.1:' + $Port + ' (PID ' + ($listen -join ', ') + ')')
    Write-Host 'To restart: choose 3 (stop), then 2 (start).'
    return
  }

  $token = Get-TelegramTokenProtected
  if (-not $token) { $token = Get-UserEnv 'DSH_TELEGRAM_TOKEN' }
  $allow = Get-UserEnv 'DSH_TELEGRAM_ALLOWED_USER_IDS'
  if (-not $token) { Write-Warn2 'Warning: DSH_TELEGRAM_TOKEN not set; bot may not poll.' }
  if (-not $allow) { Write-Warn2 'Warning: DSH_TELEGRAM_ALLOWED_USER_IDS not set; all users denied.' }

  Write-Step 'Start dsh web in a new window (close that window to stop)'
  # 当前进程先解密 token 供新窗口继承；新窗口命令再做「继承环境 -> DPAPI 文件 -> 用户环境」兜底
  if ($token) { Set-Item -Path 'Env:DSH_TELEGRAM_TOKEN' -Value $token }
  $lines = @(
    "`$h = `$env:DSH_HOME; if (-not `$h) { `$h = Join-Path `$env:USERPROFILE '.dsh' }"
    "`$f = Join-Path (Join-Path `$h 'credentials') 'telegram-token.protected'"
    "if (-not `$env:DSH_TELEGRAM_TOKEN -and (Test-Path -LiteralPath `$f)) { try { Add-Type -AssemblyName System.Security -ErrorAction SilentlyContinue; `$env:DSH_TELEGRAM_TOKEN = [System.Text.Encoding]::UTF8.GetString([System.Security.Cryptography.ProtectedData]::Unprotect([System.IO.File]::ReadAllBytes(`$f), `$null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser)) } catch { } }"
    "if (-not `$env:DSH_TELEGRAM_TOKEN) { `$env:DSH_TELEGRAM_TOKEN = [Environment]::GetEnvironmentVariable('DSH_TELEGRAM_TOKEN','User') }"
    "`$env:DSH_TELEGRAM_ALLOWED_USER_IDS = [Environment]::GetEnvironmentVariable('DSH_TELEGRAM_ALLOWED_USER_IDS','User')"
    "if (-not `$env:DSH_TELEGRAM_ALLOWED_USER_IDS) { `$env:DSH_TELEGRAM_ALLOWED_USER_IDS = [Environment]::GetEnvironmentVariable('DSH_TELEGRAM_ALLOWED_USER_IDS','Process') }"
    "Write-Host 'dsh-telegram-channel-zh: starting dsh web ...' -ForegroundColor Cyan"
    "Write-Host ('Token length: ' + (`$env:DSH_TELEGRAM_TOKEN + '').Length)"
    "Write-Host ('Allow IDs: ' + `$env:DSH_TELEGRAM_ALLOWED_USER_IDS)"
    "dsh web"
  )
  $psCommand = $lines -join '; '
  Start-Process -FilePath 'powershell.exe' -ArgumentList @(
    '-NoExit',
    '-NoProfile',
    '-ExecutionPolicy', 'Bypass',
    '-Command', $psCommand
  ) | Out-Null

  Write-Host 'New window opened. Waiting for port...'
  $ok = $false
  for ($i = 0; $i -lt 40; $i++) {
    Start-Sleep -Milliseconds 500
    if ((Get-ListenPids $Port).Count -gt 0) {
      $ok = $true
      break
    }
  }
  if ($ok) {
    Write-Ok ('Started: http://127.0.0.1:' + $Port)
  } else {
    Write-Warn2 'Port not listening yet. Check the new window for errors.'
  }
}

function Invoke-Stop {
  [CmdletBinding(SupportsShouldProcess)]
  param()

  Write-Step ('Stop dsh web (profile=' + $ProfileName + ', port=' + $Port + ')')

  $profileDir = $null
  try { $profileDir = Get-ProfileDir } catch { Write-Warn2 $_.Exception.Message }

  $listenPids = @(Get-ListenPids $Port)
  # 进程扫描仅取命令行含目标 profile 的 dsh web 进程，避免误杀其他 profile
  $profilePids = @(Get-DshWebPids | Where-Object { Test-ProcessBelongsToProfile $_ $profileDir })

  $candidates = @($listenPids + $profilePids | Where-Object { $_ -gt 0 } | Select-Object -Unique)
  if ($candidates.Count -eq 0) {
    Write-Warn2 'No running dsh web found for this profile/port.'
    return
  }

  if (-not $WhatIfPreference) {
    $answer = Read-Host ('Kill ' + $candidates.Count + ' process(es) for profile ''' + $ProfileName + ''' on port ' + $Port + '? [y/N]')
    if ($answer -notmatch '^[yY]') { Write-Host 'Cancelled.'; return }
  }

  foreach ($procId in $candidates) {
    # 归属判定：命令行含 profile 直接确认；端口监听 PID 若为 dsh web 且占用目标端口，按端口归属确认
    $confirmed = $false
    $via = ''
    if (Test-ProcessBelongsToProfile $procId $profileDir) { $confirmed = $true; $via = 'profile' }
    elseif (($listenPids -contains $procId) -and (Test-ProcessIsDshWeb $procId)) { $confirmed = $true; $via = 'port' }

    if (-not $confirmed) {
      Write-Warn2 ('Skip PID ' + $procId + ': cannot confirm it belongs to profile ''' + $ProfileName + ''' (not killing).')
      continue
    }

    if ($PSCmdlet.ShouldProcess(('PID ' + $procId + ' via ' + $via), 'Stop dsh web process')) {
      try {
        Stop-Process -Id $procId -Force -ErrorAction Stop
        Write-Host ('Stopped PID ' + $procId + ' (via ' + $via + ')')
      } catch {
        Write-Warn2 ('Cannot kill PID ' + $procId + ': ' + $_.Exception.Message)
      }
    }
  }

  Start-Sleep -Seconds 1
  $left = @(Get-ListenPids $Port)
  if ($left.Count -eq 0) {
    Write-Ok 'Stopped.'
  } else {
    Write-Warn2 ('Port still in use: PID ' + ($left -join ', '))
  }
}

function Invoke-Open {
  $url = ('http://127.0.0.1:' + $Port)
  $listen = @(Get-ListenPids $Port)
  if ($listen.Count -eq 0) {
    Write-Warn2 'Service not running. Choose 2 to start first.'
    return
  }
  Start-Process $url
  Write-Ok ('Opened ' + $url)
}

function Show-Menu {
  Write-Host ''
  Write-Host '========================================' -ForegroundColor Green
  Write-Host '  dsh-telegram-channel  manager' -ForegroundColor Green
  Write-Host '========================================' -ForegroundColor Green
  Write-Host ('  profile = ' + $ProfileName + '    port = ' + $Port)
  Write-Host ''
  Write-Host '  1) Install / reinstall plugin (Token + allowlist)'
  Write-Host '  2) Start dsh web (new window)'
  Write-Host '  3) Stop dsh web'
  Write-Host '  4) Status'
  Write-Host '  5) Open browser'
  Write-Host '  0) Exit'
  Write-Host ''
}

function Invoke-MenuLoop {
  while ($true) {
    Show-Menu
    $choice = Read-Host 'Enter number'
    switch ($choice.Trim()) {
      '1' { try { Invoke-Install } catch { Write-Host $_.Exception.Message -ForegroundColor Red } }
      '2' { try { Invoke-Start } catch { Write-Host $_.Exception.Message -ForegroundColor Red } }
      '3' { try { Invoke-Stop } catch { Write-Host $_.Exception.Message -ForegroundColor Red } }
      '4' { try { Show-Status } catch { Write-Host $_.Exception.Message -ForegroundColor Red } }
      '5' { try { Invoke-Open } catch { Write-Host $_.Exception.Message -ForegroundColor Red } }
      '0' { Write-Host 'Bye.'; return }
      ''  { continue }
      default { Write-Warn2 ('Invalid option: ' + $choice) }
    }
  }
}

if (-not $Action) {
  if ($PSBoundParameters.ContainsKey('Token') -or $PSBoundParameters.ContainsKey('UserId') -or $Local) {
    $Action = 'install'
  } else {
    $Action = 'menu'
  }
}

switch ($Action) {
  'menu' { Invoke-MenuLoop }
  'install' { Invoke-Install }
  'start' { Invoke-Start }
  'stop' { Invoke-Stop }
  'status' { Show-Status }
  'open' { Invoke-Open }
  default { throw ('Unknown Action: ' + $Action) }
}
} @args
