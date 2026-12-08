<#
.SYNOPSIS
  用 server/.env 里的连接信息执行一段 SQL 或一个 .sql 文件。

.DESCRIPTION
  - 连接信息全部来自 server/.env（或同名环境变量），脚本里不写任何密码。
  - 密码通过 MYSQL_PWD 环境变量传给 mysql 子进程，不出现在命令行参数里，
    也不打印到控制台。
  - 数据库名默认取 DB_NAME，可用 -Database 覆盖（例如临时库演练）。
  - 失败时返回非 0 退出码，脚本内部 try/catch 显式 exit 1。

.PARAMETER File
  要执行的 .sql 文件路径。

.PARAMETER Query
  要执行的 SQL 文本（与 -File 二选一）。

.PARAMETER Database
  目标库名，默认取 .env 里的 DB_NAME。

.EXAMPLE
  powershell -NoProfile -ExecutionPolicy Bypass -File scripts\run-sql.ps1 -File database\migrations\001_add_wechat_bind.sql

.EXAMPLE
  powershell -NoProfile -ExecutionPolicy Bypass -File scripts\run-sql.ps1 -Query "SELECT COUNT(*) FROM users"
#>

param(
  [string]$File = '',
  [string]$Query = '',
  [string]$Database = ''
)

$ErrorActionPreference = 'Stop'

function Invoke-Sql {

  $repoRoot = Split-Path -Parent $PSScriptRoot
  $envFile = Join-Path $repoRoot 'server\.env'

  if (-not (Test-Path $envFile)) {
    throw "找不到配置文件：$envFile"
  }

  # ---------- 解析 .env（只取需要的键，忽略注释与空行） ----------
  $conf = @{}
  foreach ($line in Get-Content -Path $envFile -Encoding UTF8) {
    $trimmed = $line.Trim()
    if ($trimmed -eq '' -or $trimmed.StartsWith('#')) { continue }
    $idx = $trimmed.IndexOf('=')
    if ($idx -lt 1) { continue }
    $key = $trimmed.Substring(0, $idx).Trim()
    $value = $trimmed.Substring($idx + 1).Trim()
    if ($value.Length -ge 2 -and (($value.StartsWith('"') -and $value.EndsWith('"')) -or ($value.StartsWith("'") -and $value.EndsWith("'")))) {
      $value = $value.Substring(1, $value.Length - 2)
    }
    $conf[$key] = $value
  }

  $dbHost = if ($env:DB_HOST) { $env:DB_HOST } else { $conf['DB_HOST'] }
  $dbPort = if ($env:DB_PORT) { $env:DB_PORT } else { $conf['DB_PORT'] }
  $dbUser = if ($env:DB_USER) { $env:DB_USER } else { $conf['DB_USER'] }
  $dbPass = if ($env:DB_PASSWORD) { $env:DB_PASSWORD } else { $conf['DB_PASSWORD'] }
  $dbName = if ($Database) { $Database }
            elseif ($env:DB_NAME) { $env:DB_NAME }
            else { $conf['DB_NAME'] }

  foreach ($pair in @(@('DB_HOST', $dbHost), @('DB_USER', $dbUser), @('DB_NAME', $dbName))) {
    if (-not $pair[1]) { throw "缺少配置项：$($pair[0])（请在 server\.env 里填写）" }
  }
  if (-not $dbPort) { $dbPort = '3306' }

  # ---------- 定位 mysql.exe ----------
  $mysql = $env:MYSQL_CLIENT_PATH
  if (-not ($mysql -and (Test-Path $mysql))) {
    $onPath = Get-Command mysql.exe -ErrorAction SilentlyContinue
    if ($onPath) {
      $mysql = $onPath.Source
    } else {
      $found = Get-ChildItem 'C:\Program Files\MySQL' -Recurse -Filter 'mysql.exe' -ErrorAction SilentlyContinue |
        Where-Object { $_.FullName -notlike '*mysqldump*' } |
        Sort-Object FullName -Descending |
        Select-Object -First 1
      if ($found) { $mysql = $found.FullName }
    }
  }
  if (-not ($mysql -and (Test-Path $mysql))) {
    throw '找不到 mysql.exe，请把 MySQL bin 目录加入 PATH，或设置环境变量 MYSQL_CLIENT_PATH'
  }

  # ---------- 组装命令 ----------
  $common = @(
    "--host=$dbHost"
    "--port=$dbPort"
    "--user=$dbUser"
    '--default-character-set=utf8mb4'
    $dbName
  )

  $env:MYSQL_PWD = $dbPass
  try {
    if ($File) {
      if (-not (Test-Path $File)) { throw "找不到 SQL 文件：$File" }
      $full = (Resolve-Path $File).Path
      Write-Host "执行 SQL 文件：$full -> $dbName"
      $proc = Start-Process -FilePath $mysql -ArgumentList $common `
        -RedirectStandardInput $full -NoNewWindow -Wait -PassThru
      $code = $proc.ExitCode
    }
    elseif ($Query) {
      & $mysql @common --batch --raw -e $Query
      $code = $LASTEXITCODE
    }
    else {
      throw '必须提供 -File 或 -Query 其中之一'
    }
  }
  finally {
    Remove-Item Env:MYSQL_PWD -ErrorAction SilentlyContinue
  }

  if ($code -ne 0) {
    throw "mysql 执行失败，退出码 $code"
  }

  Write-Host '执行成功。'
}

try {
  Invoke-Sql
  exit 0
}
catch {
  Write-Host ("执行失败：" + $_.Exception.Message) -ForegroundColor Red
  exit 1
}
