<#
.SYNOPSIS
  从当前真实的 MySQL 数据库重新导出 database/schema.sql（只导结构，不导数据）。

.DESCRIPTION
  - 连接信息全部来自 server/.env（或同名环境变量），脚本里不写任何密码。
  - 用 mysqldump --no-data --routines --triggers 保证字段、索引、触发器、
    存储过程与线上完全一致，不靠手工维护。
  - 额外的 --skip-masking-policies / --skip-add-drop-masking-policy 是 MySQL 26.x
    新特性导致的坑：不加这两个参数，普通账号会因权限不足报错。
  - 导出的正文前面会替换成本项目的固定说明头，并去掉 AUTO_INCREMENT=NN
    这种随数据变化的噪音，保证「结构没变时重复导出结果一致」。
  - 输出 UTF-8 无 BOM + LF 换行（与仓库里其它 SQL 文件一致）。

.EXAMPLE
  powershell -NoProfile -ExecutionPolicy Bypass -File scripts\export-schema.ps1
#>

param(
  [string]$OutFile = ''
)

$ErrorActionPreference = 'Stop'

# 固定说明头：改这里就等于改 schema.sql 开头的注释
$Header = @'
-- ============================================================================
-- multi_shop 数据库结构（仅表结构，不含任何业务数据）
--
-- 来源：由当前真实运行的 MySQL 数据库用 mysqldump --no-data 导出，
--       未手写、未凭记忆补全；字段、索引、默认值、字符集均与线上一致。
--       表使用 utf8mb4（与线上一致）。
--
-- 重新生成方式（改了表结构之后一定要重跑，别手工改这个文件）：
--   powershell -NoProfile -ExecutionPolicy Bypass -File scripts\export-schema.ps1
--
-- ⚠️ 重要：本文件每张表前都有 DROP TABLE IF EXISTS，会先删后建。
--    只能在【空数据库 / 新建的测试库】上执行，
--    绝对不要对已有真实数据的 multi_shop 执行，否则会清空表。
--
-- 用法（两步，目标库由你自己指定，文件里不写死库名）：
--   1) 先建空库（库名随意；只有全新机器上才叫 multi_shop）：
--        CREATE DATABASE multi_shop DEFAULT CHARACTER SET utf8mb4;
--   2) 再导入（必须在命令里指定目标库名）：
--        mysql -u 用户名 -p multi_shop < database/schema.sql
--    注意：第 2 步会 DROP 后重建所有表，目标库里已有数据时绝不能执行；
--        想试跑请改用临时库名（如 multi_shop_schema_try）。
--
-- 说明：
--   1. 本文件只有 CREATE TABLE，没有 INSERT，不含用户、密码哈希、token、
--      微信 openid、订单等任何真实或测试数据。
--   2. 导入后数据库是空的，需要自己注册账号；管理员与历史商家/顾客登录
--      可用 server/init-accounts.js 创建（见根目录 README.md）。
--   3. 文件里没有 CREATE DATABASE / USE 语句，避免误导入到线上的
--      multi_shop 库。
--   4. 增量结构变更记录在 database/migrations/ 目录，本文件始终是「全量最新」。
-- ============================================================================


'@

function Invoke-Export {

  $repoRoot = Split-Path -Parent $PSScriptRoot
  $envFile = Join-Path $repoRoot 'server\.env'
  if (-not $OutFile) { $OutFile = Join-Path $repoRoot 'database\schema.sql' }

  if (-not (Test-Path $envFile)) { throw "找不到配置文件：$envFile" }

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
  $dbName = if ($env:DB_NAME) { $env:DB_NAME } else { $conf['DB_NAME'] }
  if (-not $dbPort) { $dbPort = '3306' }

  foreach ($pair in @(@('DB_HOST', $dbHost), @('DB_USER', $dbUser), @('DB_NAME', $dbName))) {
    if (-not $pair[1]) { throw "缺少配置项：$($pair[0])（请在 server\.env 里填写）" }
  }

  # ---------- 定位 mysqldump ----------
  $dump = $env:MYSQLDUMP_PATH
  if (-not ($dump -and (Test-Path $dump))) {
    $onPath = Get-Command mysqldump.exe -ErrorAction SilentlyContinue
    if ($onPath) {
      $dump = $onPath.Source
    } else {
      $found = Get-ChildItem 'C:\Program Files\MySQL' -Recurse -Filter 'mysqldump.exe' -ErrorAction SilentlyContinue |
        Sort-Object FullName -Descending |
        Select-Object -First 1
      if ($found) { $dump = $found.FullName }
    }
  }
  if (-not ($dump -and (Test-Path $dump))) {
    throw '找不到 mysqldump.exe，请把 MySQL bin 目录加入 PATH，或设置环境变量 MYSQLDUMP_PATH'
  }

  $tmp = [System.IO.Path]::GetTempFileName()

  try {
    $env:MYSQL_PWD = $dbPass
    Write-Host "导出结构：$dbName -> $OutFile"

    & $dump `
      "--host=$dbHost" `
      "--port=$dbPort" `
      "--user=$dbUser" `
      --no-data `
      --routines `
      --triggers `
      --skip-masking-policies `
      --skip-add-drop-masking-policy `
      --default-character-set=utf8mb4 `
      --skip-dump-date `
      --no-tablespaces `
      --set-gtid-purged=OFF `
      --result-file=$tmp `
      $dbName

    if ($LASTEXITCODE -ne 0) { throw "mysqldump 执行失败，退出码 $LASTEXITCODE" }
    if (-not (Test-Path $tmp) -or (Get-Item $tmp).Length -eq 0) { throw 'mysqldump 没有产生任何内容' }

    $raw = [System.IO.File]::ReadAllText($tmp)

    # 丢掉 mysqldump 自己的版本/时间注释，从第一条 SET 指令开始保留
    $marker = '/*!40101 SET @OLD_CHARACTER_SET_CLIENT'
    $startAt = $raw.IndexOf($marker)
    if ($startAt -lt 0) { throw '导出的内容里找不到标准 SET 指令，可能是 mysqldump 版本差异，请人工检查' }
    $body = $raw.Substring($startAt)

    # 去掉随数据变化的 AUTO_INCREMENT=NN，保证重复导出一致
    $body = [System.Text.RegularExpressions.Regex]::Replace($body, 'AUTO_INCREMENT=\d+ ', '')

    # 去掉 mysqldump 结尾的 "-- Dump completed"（本文件是结构定义，不是备份）
    $body = [System.Text.RegularExpressions.Regex]::Replace($body, '(?m)^-- Dump completed[^\r\n]*\r?\n?', '')

    $text = $Header + $body
    $text = $text.Replace("`r`n", "`n").TrimEnd() + "`n"

    $utf8NoBom = New-Object System.Text.UTF8Encoding($false)
    [System.IO.File]::WriteAllText($OutFile, $text, $utf8NoBom)

    $bytes = (Get-Item $OutFile).Length
    $tables = ([regex]::Matches($text, 'CREATE TABLE ')).Count
    Write-Host "导出成功：$OutFile（$tables 张表，$bytes 字节）"
  }
  finally {
    Remove-Item Env:MYSQL_PWD -ErrorAction SilentlyContinue
    if (Test-Path $tmp) { Remove-Item $tmp -Force -ErrorAction SilentlyContinue }
  }
}

try {
  Invoke-Export
  exit 0
}
catch {
  Write-Host ("导出失败：" + $_.Exception.Message) -ForegroundColor Red
  exit 1
}
