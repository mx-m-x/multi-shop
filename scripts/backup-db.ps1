<#
.SYNOPSIS
  备份 multi_shop 数据库到项目之外的目录。

.DESCRIPTION
  - 数据库连接信息全部来自 server/.env（或同名环境变量），脚本里不写任何密码。
  - 使用 mysqldump --single-transaction 做一致性快照，并包含触发器/存储过程。
  - 备份失败、文件缺失或文件为空都会明确报错，绝不产生「空文件 + 成功」的假象。
  - 密码通过 MYSQL_PWD 环境变量传给子进程，不出现在命令行参数里，
    也不会被打印到控制台。

.PARAMETER BackupDir
  备份输出目录，默认输出到项目同级目录下的 backups\multi-shop（项目目录之外）。

.EXAMPLE
  powershell -NoProfile -ExecutionPolicy Bypass -File scripts\backup-db.ps1
  powershell -NoProfile -ExecutionPolicy Bypass -File scripts\backup-db.ps1 -BackupDir 'E:\db-backups'
#>

param(
  [string]$BackupDir = ''
)

$ErrorActionPreference = 'Stop'

# 用一个函数包住全部逻辑：PowerShell 5.1 在 -File 模式下对未捕获异常
# 不保证返回非 0 退出码，必须在这里显式 exit 1，否则调用方会误判「备份成功」。
function Invoke-Backup {

  # ---------- 1. 定位 mysqldump ----------
  function Resolve-Mysqldump {
    if ($env:MYSQLDUMP_PATH -and (Test-Path $env:MYSQLDUMP_PATH)) {
      return $env:MYSQLDUMP_PATH
    }

    $onPath = Get-Command mysqldump.exe -ErrorAction SilentlyContinue
    if ($onPath) { return $onPath.Source }

    $candidates = Get-ChildItem 'C:\Program Files\MySQL' -Recurse -Filter 'mysqldump.exe' -ErrorAction SilentlyContinue |
      Sort-Object FullName -Descending
    if ($candidates -and $candidates.Count -gt 0) { return $candidates[0].FullName }

    throw '找不到 mysqldump.exe。请安装 MySQL 客户端，或用环境变量 MYSQLDUMP_PATH 指定完整路径。'
  }

  # ---------- 2. 读取配置（server/.env + 环境变量覆盖） ----------
  function Read-DotEnv([string]$path) {
    $map = @{}
    if (-not (Test-Path $path)) { return $map }

    foreach ($line in Get-Content $path -Encoding UTF8) {
      $text = $line.Trim()
      if ($text -eq '' -or $text.StartsWith('#')) { continue }
      $idx = $text.IndexOf('=')
      if ($idx -lt 1) { continue }
      $key = $text.Substring(0, $idx).Trim()
      $value = $text.Substring($idx + 1).Trim()
      # 去掉可能存在的成对引号
      if ($value.Length -ge 2 -and (($value.StartsWith('"') -and $value.EndsWith('"')) -or ($value.StartsWith("'") -and $value.EndsWith("'")))) {
        $value = $value.Substring(1, $value.Length - 2)
      }
      $map[$key] = $value
    }
    return $map
  }

  $projectRoot = Split-Path -Parent $PSScriptRoot
  $envFile = Join-Path $projectRoot 'server\.env'
  $fileConfig = Read-DotEnv $envFile

  function Get-Config([string]$name, [string]$default = '') {
    $fromEnv = [Environment]::GetEnvironmentVariable($name)
    if ($fromEnv -and $fromEnv.Trim() -ne '') { return $fromEnv.Trim() }
    if ($fileConfig.ContainsKey($name) -and $fileConfig[$name] -ne '') { return $fileConfig[$name] }
    return $default
  }

  $dbHost = Get-Config 'DB_HOST' 'localhost'
  $dbPort = Get-Config 'DB_PORT' '3306'
  $dbUser = Get-Config 'DB_USER'
  $dbPass = Get-Config 'DB_PASSWORD'
  $dbName = Get-Config 'DB_NAME'

  $missing = @()
  if (-not $dbUser) { $missing += 'DB_USER' }
  if (-not $dbPass) { $missing += 'DB_PASSWORD' }
  if (-not $dbName) { $missing += 'DB_NAME' }
  if ($missing.Count -gt 0) {
    throw ('缺少数据库配置：' + ($missing -join ', ') + '。请检查 server/.env（可参考 server/.env.example）。')
  }

  if (-not $BackupDir) {
    $defaultBackupDir = Join-Path (Split-Path -Parent $projectRoot) 'backups\multi-shop'
    $BackupDir = Get-Config 'BACKUP_DIR' $defaultBackupDir
  }

  # ---------- 3. 准备输出 ----------
  if (-not (Test-Path $BackupDir)) {
    New-Item -ItemType Directory -Path $BackupDir -Force | Out-Null
  }

  $stamp = Get-Date -Format 'yyyyMMdd_HHmmss'
  $fileName = "${dbName}_${stamp}.sql"
  $outFile = Join-Path $BackupDir $fileName
  $errFile = Join-Path $env:TEMP ("backup_err_" + $stamp + ".txt")

  $dumpExe = Resolve-Mysqldump
  Write-Host "备份开始：$dbName -> $outFile"

  # ---------- 4. 执行 mysqldump ----------
  # 密码走 MYSQL_PWD，不放在命令行参数里，避免被其它进程看到
  $env:MYSQL_PWD = $dbPass
  $dumpArgs = @(
    "--host=$dbHost", "--port=$dbPort", "--user=$dbUser",
    '--single-transaction',
    '--routines',
    '--triggers',
    '--skip-masking-policies',
    '--skip-add-drop-masking-policy',
    '--default-character-set=utf8mb4',
    '--no-tablespaces',
    '--set-gtid-purged=OFF',
    '--hex-blob',
    $dbName
  )

  try {
    $proc = Start-Process -FilePath $dumpExe -ArgumentList $dumpArgs `
      -RedirectStandardOutput $outFile -RedirectStandardError $errFile `
      -NoNewWindow -Wait -PassThru
  } finally {
    Remove-Item Env:MYSQL_PWD -ErrorAction SilentlyContinue
  }

  $stderrText = ''
  if (Test-Path $errFile) { $stderrText = (Get-Content $errFile -Raw -ErrorAction SilentlyContinue) }
  if ($stderrText -eq $null) { $stderrText = '' }

  # ---------- 5. 严格校验 ----------
  if ($proc.ExitCode -ne 0) {
    if (Test-Path $outFile) { Remove-Item $outFile -Force -ErrorAction SilentlyContinue }
    Remove-Item $errFile -Force -ErrorAction SilentlyContinue
    throw ("mysqldump 备份失败（exit=$($proc.ExitCode)）。" + $(if ($stderrText.Trim()) { ' 错误信息：' + $stderrText.Trim() } else { '' }))
  }

  if (-not (Test-Path $outFile)) {
    Remove-Item $errFile -Force -ErrorAction SilentlyContinue
    throw 'mysqldump 返回成功，但没有生成备份文件。'
  }

  $size = (Get-Item $outFile).Length
  if ($size -le 0) {
    Remove-Item $outFile -Force -ErrorAction SilentlyContinue
    Remove-Item $errFile -Force -ErrorAction SilentlyContinue
    throw '备份文件大小为 0，判定为失败（已删除该空文件）。'
  }

  # mysqldump 正常结束时会写 "-- Dump completed"，缺失说明是被中断的残缺文件
  $tail = Get-Content $outFile -Tail 5 -Encoding UTF8
  if (-not ($tail -match 'Dump completed')) {
    Remove-Item $outFile -Force -ErrorAction SilentlyContinue
    Remove-Item $errFile -Force -ErrorAction SilentlyContinue
    throw '备份文件不完整（缺少 Dump completed 结束标记），已删除该文件。'
  }

  Remove-Item $errFile -Force -ErrorAction SilentlyContinue

  $sizeMb = [math]::Round($size / 1MB, 2)
  Write-Host "备份成功：$outFile"
  Write-Host "文件大小：$sizeMb MB（$size 字节）"
  Write-Host '恢复示例（不要对正在运行的库执行）：'
  Write-Host "  mysql -u $dbUser -p 目标库名 < `"$outFile`""
}

try {
  Invoke-Backup
  exit 0
} catch {
  Write-Host ''
  Write-Host ('备份失败：' + $_.Exception.Message) -ForegroundColor Red
  exit 1
}
