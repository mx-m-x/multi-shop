# Security Policy & Architecture

## 1. 安全设计概览（Security Architecture）

`multi-shop` 在设计与实现中遵循**最小权限（Least Privilege）、纵深防御（Defense in Depth）与默认安全（Secure by Default）**原则：

| 防护域 | 已落地安全机制 | 核心实现位置 |
|---|---|---|
| **口令与凭据安全** | `bcryptjs`（12 rounds）加盐哈希；所有密钥/密码/AppSecret 仅由环境变量注入，启动缺项只打印字段名、绝不回显值 | `server/config.js`, `server/routes/auth.js`, `server/init-accounts.js` |
| **会话与令牌生命周期** | Bearer Token 仅以 **SHA-256 哈希**入库（拖库不泄露可用会话）；禁用账号与密码重置时事务性即时吊销全量旧令牌；内置 `auth_tokens.expires_at` 索引与后台定时清理 | `server/services/session.js`, `server/jobs/token-cleanup.js`, `server/routes/super-admin.js` |
| **实时 RBAC 与审计留痕** | 每次管理端请求实时查库校验 `user_roles`/`role_permissions`（不信任不可撤销的客户端声明）；防并发禁用导致 `super_admin` 全员锁死（行锁 `roles`）；全部敏感操作写入 `audit_logs`（含真实 IP 与原因） | `server/middleware/rbac.js`, `server/services/audit.js`, `server/routes/super-admin.js` |
| **防越权（IDOR / TOCTOU）** | 顾客订单归属、商家店铺/商品归属、骑手任务归属均以 Token 身份为唯一依据，更新语句附带 `merchant_id` / `user_id` 归属条件与 `SELECT ... FOR UPDATE` 行锁 | `server/services/ownership.js`, `server/routes/products.js`, `server/routes/orders.js` |
| **资金与并发一致性** | 金额全链路采用整数「分」（`INT UNSIGNED`）+ 账务快照；状态机严格校验合法流转；骑手 6 单并发上限采用固定锁序防止死锁与超接 | `server/services/pricing.js`, `server/services/order-status.js`, `server/routes/rider.js` |
| **微信支付 v3 密码学防护** | 保留原始报文 `req.rawBody` 执行平台证书验签与 `AEAD_AES_256_GCM` 解密；三重校验 `appid`/`mchid`/实付金额；取消后晚到支付（`paid_after_cancel`）自动触发全额退款兜底 | `server/services/wechat-pay.js`, `server/routes/wechat-pay-notify.js`, `server/services/refunds.js` |
| **抗滥用与反代信任边界** | 分级限流（按 IP+用户名、单 IP、单用户名、管理账号更严阈值、下单/上传/骑手/微信登录限流）；仅显式 `TRUST_PROXY=1` 时信任单跳 Nginx `X-Forwarded-For`，防止伪造 XFF 绕过限流 | `server/middleware/rate-limiters.js`, `server/lib/client-ip.js`, `server/app.js` |
| **HTTP 安全头与 CORS** | 禁用 `X-Powered-By`；全站附加 `X-Content-Type-Options: nosniff`、`X-Frame-Options: DENY`、`Referrer-Policy: no-referrer`、`Permissions-Policy`；API 响应强制 `Cache-Control: no-store`；支持 `CORS_ORIGINS` 白名单 | `server/app.js`, `deploy/nginx.conf` |
| **输入校验与文件上传** | 100% 参数化 SQL 查询；安全整数与严格参数校验；JSON 请求体上限（默认 100KB）；图片上传校验扩展名/大小并禁止目录索引与 MIME 嗅探 | `server/lib/ids.js`, `server/middleware/upload.js`, `server/routes/uploads.js` |
| **运维与灾备硬化** | 非 root 专用系统用户运行（PM2 & Docker）；生产默认监听 `127.0.0.1` 仅由 Nginx 反代暴露；数据库密码经 `MYSQL_PWD` 传递避免暴露在 `ps aux`；`backup.sh` 强制 `umask 077` 与 `chmod 700/600` 保护备份 | `deploy/deploy.sh`, `deploy/backup.sh`, `deploy/nginx.conf`, `server/Dockerfile` |

---

## 2. 生产环境安全基线清单（Pre-Production Security Baseline）

在公网部署本系统前，请逐项核对：

- [ ] `NODE_ENV=production` 且 `ENABLE_DEV_PAYMENT=false`（生产模式下开发模拟接口会被代码强制关闭）
- [ ] `TRUST_PROXY=1`（当服务部署在 Nginx 等反向代理之后时必须开启）
- [ ] `server/.env` 权限为 `600`，属主为运行服务专用非 root 用户，绝不提交到 Git
- [ ] 微信商户私钥与平台证书存放于项目目录之外（如 `/etc/multi-shop/wechat/`），权限 `600`
- [ ] 系统所有者（`super_admin`）使用独立强口令，通过环境变量一次性初始化，且不与普通账号复用密码
- [ ] 主机防火墙（`ufw` / 安全组）仅放行 `22`（建议改源 IP 白名单或密钥登录）、`80`、`443`，MySQL `3306` 与 Node `3000` 不对公网开放
- [ ] 如后续新增 Web 管理后台，配置 `CORS_ORIGINS` 为明确的 HTTPS 域名白名单
- [ ] 定期执行 `deploy/backup.sh` 并做异地/离线恢复演练

---

## 3. 漏洞报告流程（Reporting a Vulnerability）

如果你在本项目中发现了潜在的安全漏洞或配置风险：

1. **请勿**直接在公开 Issue 中披露未修复的高危漏洞细节或 PoC。
2. 请通过 GitHub 仓库的 **Security Advisories（Private vulnerability reporting）** 或联系维护者私下提交报告，并尽量附带：
   - 漏洞类型与影响范围
   - 最小复现步骤
   - 可能的修复建议
3. 维护者将在确认后尽快评估影响、发布修复并在更新日志中致谢（如报告者愿意公开署名）。
