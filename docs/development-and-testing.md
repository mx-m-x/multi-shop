# 本地开发、数据库运维与自动化测试指南

本文档面向需要在本地调试代码、管理数据库迁移或运行自动化测试的开发者与运维人员。

---

## 1. 环境要求

| 组件 | 版本建议 | 说明 |
|---|---|---|
| Node.js | 20 LTS 及以上 | 后端运行与测试执行环境 |
| MySQL | 8.0 及以上 | 需要 `mysql` 与 `mysqldump` 客户端 |
| 微信开发者工具 | 最新稳定版 | 仅调试小程序前端时需要 |
| Docker / Compose | 可选 | 用于一键拉起容器化环境 |

---

## 2. 本地环境初始化

### 2.1 安装依赖与配置 `.env`
```bash
cd server
npm install
cp .env.example .env
```
编辑 `server/.env`，至少填好 `DB_HOST`、`DB_PORT`、`DB_USER`、`DB_PASSWORD`、`DB_NAME`、`PORT`。本地联调如需启用模拟支付接口，可设 `NODE_ENV=development` 与 `ENABLE_DEV_PAYMENT=true`。

### 2.2 导入表结构与全部幂等迁移
> ⚠️ `database/schema.sql` 包含 `DROP TABLE IF EXISTS`，**只能对空库执行**，切勿对已有业务数据的库导入！

```sql
CREATE DATABASE multi_shop DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci;
```

```bash
# 1. 导入 18 张表结构（纯 DDL，无业务数据）
mysql -u multishop -p multi_shop < database/schema.sql

# 2. 按编号顺序执行全部 13 个幂等迁移（含 RBAC 初始角色/权限种子与索引加固）
for f in database/migrations/*.sql; do
  mysql -u multishop -p multi_shop < "$f"
done
```

Windows PowerShell 环境下可直接使用内置脚本（密码自动从 `server/.env` 读取，通过 `MYSQL_PWD` 传递）：
```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\run-sql.ps1 -File database\schema.sql
Get-ChildItem database\migrations\*.sql | Sort-Object Name | ForEach-Object {
  powershell -NoProfile -ExecutionPolicy Bypass -File scripts\run-sql.ps1 -File $_.FullName
}
```

### 2.3 初始化系统所有者与管理员账号
`server/init-accounts.js` 全程幂等，密码只从环境变量读取、绝不打印：

```bash
# Linux / macOS
cd server
SUPER_ADMIN_USERNAME=owner01 SUPER_ADMIN_PASSWORD='YourStrongPassword!' node init-accounts.js
ADMIN_USERNAME=admin01 ADMIN_PASSWORD='YourAdminPassword!' node init-accounts.js
```

```powershell
# Windows PowerShell
cd server
$env:SUPER_ADMIN_USERNAME='owner01'; $env:SUPER_ADMIN_PASSWORD='YourStrongPassword!'; node init-accounts.js
Remove-Item Env:SUPER_ADMIN_USERNAME, Env:SUPER_ADMIN_PASSWORD
```

### 2.4 启动后端与小程序端
```bash
cd server
node index.js
# 验证健康检查
curl http://127.0.0.1:3000/api/health
```
打开微信开发者工具，导入 `miniprogram/` 目录：
- 开发阶段 `miniprogram/utils/util.js` 会自动使用 `DEV_API_BASE`（默认 `http://127.1:3000`）；
- 上线前请将 `miniprogram/project.config.json` 中的 `appid` 改为真实小程序 AppID，并将 `miniprogram/utils/util.js` 中的 `PROD_API_BASE` 改为已备案的正式 HTTPS 域名。

---

## 3. Windows PowerShell 数据库运维脚本（`scripts/`）

| 脚本 | 用途 | 示例 |
|---|---|---|
| `scripts/backup-db.ps1` | 使用 `mysqldump --single-transaction` 备份数据库到项目目录之外 | `powershell -NoProfile -ExecutionPolicy Bypass -File scripts\backup-db.ps1` |
| `scripts/export-schema.ps1` | 导出纯结构 `database/schema.sql`（不含任何业务数据） | `powershell -NoProfile -ExecutionPolicy Bypass -File scripts\export-schema.ps1` |
| `scripts/run-sql.ps1` | 安全执行指定 SQL 文件（避免命令行暴露密码） | `powershell -NoProfile -ExecutionPolicy Bypass -File scripts\run-sql.ps1 -File database\migrations\013_security_hardening_and_collation.sql` |

---

## 4. 自动化测试体系（`server/tests/`）

仓库内置 **27 套自动化测试套件（937 项断言）** 与 **部署演练脚本（7 项断言）**，覆盖核心业务、安全防线与页面静态体检：

| 类别 | 覆盖范围 |
|---|---|
| **安全与权限** | RBAC 实时鉴权与越权拦截、审计日志留痕、微信登录防 `openid` 伪造、登录多层限流与 `TRUST_PROXY` 边界、禁用账号吊销会话 |
| **交易与并发** | 订单状态机流转、未支付超时自动取消、金额整型「分」拆分与对账、骑手 6 单上限并发锁序、营业时间与售罄校验 |
| **支付与退款** | 微信支付 v3 签名与 `AEAD_AES_256_GCM` 回调加解密、重放幂等、`paid_after_cancel` 晚到支付自动退款、商家拒单/取消/售后退款 |
| **前端页面与卫生** | 四端核心页面 mock 联调、`wx.showModal` 按钮字数硬限制静态扫描、敏感日志泄漏静态检查 |
| **部署演练** | `test-deploy-drill.js` 验证 18 张表完整性、全部迁移脚本重复执行幂等性、`init-accounts.js` 建号与超管登录后台闭环 |

### 执行测试步骤
```bash
cd server

# 1. 部署演练（验证迁移幂等 ×2 + 超管初始化与登录）
npm run test:deploy-drill

# 2. 初始化测试库基准数据（仅限非生产测试库！）
node tests/seed-test-db.js --confirm-test-db

# 3. 另开终端启动测试模式后端（提高下单限流阈值避免 27 套连续回归触发 429）
# Linux/macOS: ENABLE_DEV_PAYMENT=true RL_CREATE_ORDER_MAX=200 node index.js
# PowerShell:  $env:ENABLE_DEV_PAYMENT='true'; $env:RL_CREATE_ORDER_MAX='200'; node index.js

# 4. 运行全部 27 套测试
npm test
```

查看全部测试套件清单：
```bash
node tests/run-all.js --list
```
