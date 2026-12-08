<p align="center">
  <img src="docs/images/banner.jpg" alt="multi-shop DevSecOps Banner" width="100%" />
</p>

# multi-shop

> 面向**生产运维（DevOps）与纵深安全（DevSecOps / AppSec）实践**的多商家外卖平台
> 微信原生小程序 + Node.js (Express 5) + MySQL 8 + Nginx + Docker + GitHub Actions CI

[![DevSecOps CI](https://github.com/mx-m-x/multi-shop/actions/workflows/ci.yml/badge.svg)](https://github.com/mx-m-x/multi-shop/actions/workflows/ci.yml)
![Node.js](https://img.shields.io/badge/Node.js-22%20LTS-339933?logo=node.js&logoColor=white)
![Express](https://img.shields.io/badge/Express-5.x-000000?logo=express&logoColor=white)
![MySQL](https://img.shields.io/badge/MySQL-8.0-4479A1?logo=mysql&logoColor=white)
![Docker](https://img.shields.io/badge/Docker-Compose-2496ED?logo=docker&logoColor=white)
![Security](https://img.shields.io/badge/Security-RBAC%20%2B%20Audit%20%2B%20Hardened-critical)
![Tests](https://img.shields.io/badge/Automated%20Tests-27%20Suites%20%7C%20937%2B%20Assertions-brightgreen)
![License](https://img.shields.io/badge/License-MIT-blue.svg)

`multi-shop` 覆盖**顾客点单、商家接单备餐与售后、骑手审核与抢单配送、管理员/系统所有者治理**四端完整业务闭环，重点围绕**纵深安全防护、资金并发一致性、自动化部署与灾备演练、DevSecOps CI 流水线**进行工程落地。

---

## 核心工程亮点（运维 / 安全视角）

### 1. 纵深安全与权限治理（AppSec）
- **凭据与会话生命周期闭环**：口令使用 `bcryptjs`（12 rounds）哈希；Bearer Token 仅存 **SHA-256 哈希**（拖库不泄露可用会话）；账号禁用或重置密码时事务性**即时吊销**历史 Token；配合 `auth_tokens.expires_at` 索引与后台定时清理任务防止会话表膨胀。
- **数据库实时 RBAC + 只追加审计日志**：每次管理端请求实时查询 `user_roles`/`role_permissions`（不信任不可撤销的静态声明），`super_admin` 禁用前对 `roles` 行加锁防止并发自锁；全部敏感操作写入只追加的 `audit_logs`（记录操作人、目标、原因、真实 IP 与 UA）。
- **多层防越权与防滥用**：所有订单/店铺/商品/骑手读写均绑定 Token 身份与归属校验（防 IDOR / TOCTOU）；内置多维限流（同 IP+用户名、单 IP 撞库、跨 IP 同用户名、管理账号更严阈值、下单/上传/骑手/微信登录限流）；显式 `TRUST_PROXY=1` 单跳信任边界防止伪造 `X-Forwarded-For` 绕过限流。
- **Web 安全基线与上传隔离**：禁用 `X-Powered-By`，全站注入 `X-Content-Type-Options: nosniff`、`X-Frame-Options: DENY`、`Referrer-Policy: no-referrer`、`Permissions-Policy`，API 响应强制 `Cache-Control: no-store`，支持 `CORS_ORIGINS` 白名单；上传图片校验格式/大小并禁止目录浏览。
- **微信支付 v3 密码学验签与资金兜底**：保留原始字节 `req.rawBody` 执行平台证书验签与 `AEAD_AES_256_GCM` 解密，三重核验 `appid`/`mchid`/实付金额；金额全链路采用整数「分」（`INT UNSIGNED`）+ 账务快照；处理“超时取消后晚到支付（`paid_after_cancel`）”场景自动触发全额退款。

### 2. 运维自动化与灾备体系（Ops / DevSecOps）
- **幂等化一键部署（[deploy/deploy.sh](deploy/deploy.sh)）**：面向 Ubuntu 22.04 自动完成 Node/PM2/MySQL 8/Nginx/UFW 初始化，重复执行自动复用既有数据库密码、检测已有表跳过 `schema.sql` 避免误删库，按序执行全部幂等迁移（`001`–`013`），并通过 `MYSQL_PWD` 传密避免密码暴露在 `ps aux`。
- **Nginx TLS/HTTP2 硬化反代（[deploy/nginx.conf](deploy/nginx.conf)）**：强制 HTTP → HTTPS 301 跳转、TLSv1.2/1.3、仅放行 `22/80/443`，Node 后端默认仅监听 `127.0.0.1` 不直接暴露公网。
- **最小权限备份与恢复验证（[deploy/backup.sh](deploy/backup.sh)）**：`umask 077` + `chmod 700/600` 保护本机备份产物，支持 `mysqldump --single-transaction` 一致性快照 + 上传目录打包 + `gzip -t` 完整性校验 + 14 天轮转，并在 CI 中自动执行 `dump → restore → 18 表与 RBAC 种子校验` 恢复演练（生产建议叠加加密与异地容灾，见 [SECURITY.md](SECURITY.md)）。
- **容器化与最小权限运行（[server/Dockerfile](server/Dockerfile) / [docker-compose.yml](docker-compose.yml)）**：非 root 用户运行、Drop `ALL` Linux Capabilities、`no-new-privileges`、Fail-Closed 必填口令校验（拒绝弱默认口令）、内置 `/api/health` 健康检查与 MySQL 自动建表迁移编排。
- **DevSecOps CI 流水线（[.github/workflows/ci.yml](.github/workflows/ci.yml)）**：每次 Push/PR 自动执行 `ShellCheck` 脚本静态审计、`npm audit` 高危依赖扫描、敏感文件/私钥/AppID 防泄露守卫、Docker 构建校验，以及基于 MySQL 8 Service Container 的**迁移幂等演练 ×2 + 备份恢复演练 + 部署演练 + 27 套全量集成测试**。

---

## 系统与部署架构

```mermaid
flowchart LR
    Client["微信小程序端\n(顾客 / 商家 / 骑手 / 管理)"] -->|HTTPS 443| Nginx["Nginx 反向代理\nTLS 1.2/1.3 · HTTP/2\nX-Forwarded-For · 静态资源隔离"]

    subgraph Host["应用主机 (UFW: 仅放行 22 / 80 / 443)"]
        Nginx -->|127.0.0.1:3000| API["Node.js / Express 5\n(非 root · PM2 / Docker)"]
        subgraph AppLayers["安全与业务防线"]
            direction TB
            M1["安全响应头 + CORS 白名单 + Body 限额"]
            M2["分层限流器 + TRUST_PROXY 真实 IP 解析"]
            M3["SHA-256 Token 鉴权 + 实时 DB RBAC + 审计日志"]
            M4["定时任务: 订单超时取消 & 过期 Token 清理"]
        end
        API --- AppLayers
        API -->|mysql2 连接池 + 行锁事务| DB[("MySQL 8.0\n18 张表 · 13 个幂等迁移\nutf8mb4_0900_ai_ci")]
        API -->|读写隔离目录| Uploads[("server/uploads\nnosniff · 禁目录索引")]
        Cron["Cron 每日灾备\ndeploy/backup.sh\numask 077 · chmod 600"] -.->|mysqldump + tar.gz| DB
        Cron -.-> Uploads
    end

    API <-->|"jscode2session & 微信支付 v3\n(RSA 验签 + AEAD_AES_256_GCM)"| WeChat["微信开放平台 / 微信支付 v3"]
```

---

## 订单状态机（含超时与异常退款闭环）

```mermaid
stateDiagram-v2
    [*] --> pending_payment : 顾客下单 (写入支付截止时间)
    pending_payment --> paid_pending_accept : 支付成功 (回调验签/模拟支付)
    pending_payment --> cancelled : 顾客取消 / 定时任务超时取消
    cancelled --> cancelled : 晚到支付回调 → 记 paid_after_cancel 并自动触发全额退款

    paid_pending_accept --> preparing : 商家接单 (FOR UPDATE)
    paid_pending_accept --> cancelled : 商家拒单 / 顾客取消 → 生成全额退款单

    preparing --> ready_for_pickup : 商家出餐
    preparing --> cancelled : 顾客发起售后取消 & 商家同意 → 全额退款

    ready_for_pickup --> rider_accepted : 骑手抢单 (并发锁序校验 6 单上限)
    rider_accepted --> delivering : 骑手取餐 (FOR UPDATE)
    delivering --> delivered : 骑手送达 (FOR UPDATE)
    delivered --> completed : 顾客确认收货

    note right of rider_accepted
      配送中支持骑手上报配送异常 (delivery_issues)
      管理员跟进处置并写入审计日志
    end note
```

---

## 四端功能总览

| 端别 | 核心能力 |
|---|---|
| **顾客端** | 店铺浏览（实时营业时间校验）、商品选购与售罄校验、下单与倒计时支付、未接单取消退款、接单后取消售后申请、收货确认、个人手机号维护与微信绑定 |
| **商家端** | 店铺营业开关与营业时间管理、商品增改/上下架/售罄、图片上传、订单接单/拒单/出餐、顾客取消申请审核、历史订单与退款状态查询 |
| **骑手端** | 骑手资格申请与重新提交、公共抢单池（接单前地址脱敏防蹲点）、并发 6 单上限强约束、取餐/送达状态流转、配送异常上报与历史记录 |
| **管理端（RBAC）** | **普通管理员**：商家入驻审核、骑手审核与暂停/恢复、配送异常处置、运费/抽佣/骑手费配置；**系统所有者（`super_admin`）**：全站概览、手动开店与按手机号绑定商家、用户启禁用（同步吊销 Token）、管理员授权、全站订单排查与审计日志检索 |

---

## 界面预览

> 可在微信开发者工具中截取核心页面放入 `docs/images/` 后取消下方注释即可在 GitHub 主页直接渲染。

<!--
| 顾客点单与支付 | 商家接单与售后 | 骑手抢单与配送 | 超管后台与审计日志 |
| :---: | :---: | :---: | :---: |
| ![顾客端](docs/images/customer.png) | ![商家端](docs/images/merchant.png) | ![骑手端](docs/images/rider.png) | ![管理端](docs/images/admin.png) |
-->

---

## 5 分钟快速启动

### 方式 A：Docker Compose 一键体验（推荐）

自动拉起 MySQL 8、导入 18 张表结构 + 执行全部 13 个幂等迁移，并以非 root 容器启动后端 API：

```bash
# 1. 复制环境变量模板并修改默认口令
cp .env.docker.example .env

# 2. 启动 MySQL 与后端服务
docker compose up -d --build

# 3. 健康检查
curl -sS http://127.0.0.1:3000/api/health
```

初始化系统所有者（`super_admin`）账号（使用隐藏交互输入，避免明文密码进入 shell 历史记录）：

```bash
read -rsp "Enter SUPER_ADMIN_PASSWORD: " SA_PASS && echo
docker compose exec -e SUPER_ADMIN_USERNAME=owner01 -e SUPER_ADMIN_PASSWORD="$SA_PASS" api node init-accounts.js
unset SA_PASS
```

### 方式 B：本地开发与运行 27 套自动化测试

```bash
# 1. 安装后端依赖
cd server
npm install

# 2. 准备配置文件（至少填写 DB_USER / DB_PASSWORD / DB_NAME）
cp .env.example .env

# 3. 导入表结构并按序执行全部迁移（空库）
mysql -u multishop -p multi_shop < ../database/schema.sql
for f in ../database/migrations/*.sql; do mysql -u multishop -p multi_shop < "$f"; done

# 4. 启动后端服务
node index.js

# 5. 运行部署演练与全量回归测试（27 套套件 / 937 断言 + 部署演练）
npm run test:deploy-drill
node tests/seed-test-db.js --confirm-test-db   # 仅测试库使用
npm test
```

> 微信小程序端：用微信开发者工具导入 `miniprogram/` 目录即可联调，详见 [docs/development-and-testing.md](docs/development-and-testing.md)。

---

## 项目目录结构

```text
multi-shop/
├─ .github/workflows/ci.yml    # DevSecOps CI（ShellCheck / npm audit / 密钥扫描 / Docker / MySQL 全量测试）
├─ server/                     # Node.js + Express 5 后端服务
│  ├─ Dockerfile               # 非 root 精简生产镜像 + HEALTHCHECK
│  ├─ index.js                 # 进程入口、定时任务启停与优雅关停
│  ├─ app.js                   # 安全响应头、CORS 白名单、静态隔离、统一错误处理
│  ├─ config.js                # 环境变量严格校验（缺项只报字段名，绝不打印值）
│  ├─ routes/                  # 22 个业务与管理路由模块
│  ├─ services/                # 9 个核心领域服务（状态机、定价、退款、微信支付 v3、审计等）
│  ├─ middleware/              # 认证、实时 RBAC、分层限流、上传校验、商家/骑手鉴权
│  ├─ jobs/                    # 后台定时任务（订单超时取消、过期 Token 清理）
│  └─ tests/                   # 27 套接口/页面/回归测试 + 部署演练脚本
├─ miniprogram/                # 微信原生小程序（顾客 / 商家 / 骑手 / 管理四端页面）
├─ database/
│  ├─ schema.sql               # 18 张表结构定义（纯 DDL，无业务数据）
│  └─ migrations/              # 001 ~ 013 幂等迁移脚本与 RBAC 初始权限种子
├─ deploy/                     # Ubuntu 22.04 一键部署、Nginx TLS 反代、最小权限灾备脚本与手册
├─ scripts/                    # Windows PowerShell 数据库备份与 SQL 运维工具
├─ docs/                       # 分册技术文档（安全与 RBAC、微信支付、本地开发与测试）
├─ SECURITY.md                 # 安全架构、生产安全基线与漏洞披露流程
├─ docker-compose.yml          # MySQL 8 + API 容器编排
└─ LICENSE                     # MIT License
```

---

## 文档导航

| 文档 | 内容说明 |
|---|---|
| [SECURITY.md](SECURITY.md) | 纵深安全架构总览、生产环境安全基线清单、负责任漏洞披露流程 |
| [docs/security-and-rbac.md](docs/security-and-rbac.md) | RBAC 角色与 11 项权限矩阵、审计日志规范、多维限流与防越权/防并发设计 |
| [deploy/DEPLOY.md](deploy/DEPLOY.md) | Ubuntu 22.04 从零到上线手册（Nginx HTTPS、PM2、UFW、证书轮换、每日灾备） |
| [docs/wechat-pay.md](docs/wechat-pay.md) | 微信登录、微信支付 v3 JSAPI、回调验签解密、`paid_after_cancel` 兜底与入驻开关 |
| [docs/development-and-testing.md](docs/development-and-testing.md) | 本地开发环境搭建、数据库迁移、账号初始化、PowerShell 运维脚本与 27 套测试说明 |

---

## License

本项目基于 [MIT License](LICENSE) 开源。
