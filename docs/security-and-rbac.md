# 安全设计与 RBAC 权限体系

本文档详细说明 `multi-shop` 的权限模型、会话安全、审计追踪、限流策略及高并发一致性防线。

---

## 1. 认证与会话安全

### 1.1 口令存储与初始化
- 用户注册、管理员初始化均采用 `bcryptjs`（12 rounds）加盐哈希存储。
- 管理员与系统所有者账号仅通过 `server/init-accounts.js` 读取环境变量初始化，不提供默认密码、不写死在源码中，且密码绝不输出到终端或日志。
- 重置已有账号密码时，`init-accounts.js` 会同步执行 `DELETE FROM auth_tokens WHERE user_id = ?`，确保历史会话立即失效。

### 1.2 Bearer Token 哈希入库与生命周期
- 登录生成的随机 Bearer Token 仅在响应中下发一次，数据库 `auth_tokens.token_hash` 仅保存其 **SHA-256 哈希值**。即使数据库发生只读泄露，攻击者也无法直接换取可用会话。
- 管理员禁用任意用户时，服务端在同一事务内删除该用户所有 `auth_tokens`，防止重新启用后旧令牌“复活”。
- 迁移 `013_security_hardening_and_collation.sql` 为 `auth_tokens(expires_at)` 建立专用索引，后台定时任务 `server/jobs/token-cleanup.js` 定期分批清理过期会话记录。

---

## 2. 数据库实时 RBAC 权限模型

### 2.1 设计原则
- **唯一权限来源**：所有管理端接口统一通过 `server/middleware/rbac.js` 实时查询 `user_roles` → `role_permissions` → `permissions`，不再依赖历史上不可细粒度控制的 `users.is_admin` 字段，也不存在按用户名硬编码的旁路。
- **权限即时生效**：角色撤销或账号禁用在下一次请求立即生效，无需等待 Token 过期。
- **防 `super_admin` 并发自锁**：禁用账号接口（`PATCH /api/super-admin/users/:id/status`）在事务开始前对 `roles` 表中 `code = 'super_admin'` 记录执行 `SELECT ... FOR UPDATE`，杜绝两名超管并发互相禁用导致系统失去全部所有者的竞态问题。

### 2.2 角色与 11 项权限矩阵

| 权限码（`permissions.code`） | 权限说明 | `admin`（普通管理员） | `super_admin`（系统所有者） |
|---|---|:---:|:---:|
| `merchant:review` | 商家入驻申请审核（通过/拒绝） | ✅ | ✅ |
| `rider:manage` | 骑手资格审核、暂停与恢复接单 | ✅ | ✅ |
| `order:issue:manage` | 配送异常列表查看、跟进与结案 | ✅ | ✅ |
| `order:fee:manage` | 店铺配送费、平台抽佣比例、骑手配送费配置 | ✅ | ✅ |
| `system:overview` | 全站经营与账号概览统计 | ❌ | ✅ |
| `system:users:read` | 全站用户列表查看与筛选 | ❌ | ✅ |
| `system:users:manage` | 启用/禁用用户（同步吊销会话） | ❌ | ✅ |
| `system:admins:manage` | 授予/撤销普通管理员角色 | ❌ | ✅ |
| `system:shops:manage` | 平台后台手动开店及按手机号绑定商家 | ❌ | ✅ |
| `system:orders:read` | 全站订单检索与状态/账务/退款排查 | ❌ | ✅ |
| `system:audit:read` | 全站审计日志查询与按时间/动作过滤 | ❌ | ✅ |

---

## 3. 审计日志（`audit_logs`）

- **只追加设计**：系统不提供任何删除或篡改 `audit_logs` 的 API。
- **记录要素**：`actor_user_id`（操作人）、`action`（动作码，如 `merchant:approve`、`user:disable`、`admin:grant`、`rider:suspend`、`shop:fee:update`、`issue:resolve` 等）、`target_type`、`target_id`、`reason`、`ip`（经 `TRUST_PROXY` 策略解析的真实客户端 IP）、`user_agent`、`detail_json`、`created_at`。
- **隐私脱敏**：面向管理端的配送异常及审计明细对收货人手机号、敏感地址做脱敏处理，禁止将密码、Token、完整密钥写入 `detail_json`。

---

## 4. 分层限流与反代边界

### 4.1 `TRUST_PROXY` 信任边界
- 仅当服务部署在受控反向代理（如本机 Nginx）之后时，配置 `TRUST_PROXY=1`（对应 Express `trust proxy = 1`）。
- 禁止盲目设置 `trust proxy = true`：否则攻击者可通过伪造任意 `X-Forwarded-For` 头绕过 IP 限流并污染审计日志。

### 4.2 限流策略一览（可通过环境变量调优）

| 保护目标 | 维度 | 默认阈值 | 对应环境变量 |
|---|---|---|---|
| 账号密码登录（精细） | IP + 用户名 | 5 次失败 / 10 分钟 | `RL_LOGIN_MAX_FAILURES`, `RL_LOGIN_WINDOW_MINUTES` |
| 账号密码登录（防单 IP 撞库） | 单 IP | 30 次失败 / 10 分钟 | `RL_LOGIN_IP_MAX_FAILURES`, `RL_LOGIN_IP_WINDOW_MINUTES` |
| 账号密码登录（防分布式撞库） | 单用户名（跨 IP） | 10 次失败 / 30 分钟 | `RL_LOGIN_USER_MAX_FAILURES`, `RL_LOGIN_USER_WINDOW_MINUTES` |
| 管理/超管账号登录 | 管理用户名 | 3 次失败 / 30 分钟 | `RL_LOGIN_ADMIN_MAX_FAILURES` |
| 用户注册 | 单 IP | 10 次 / 30 分钟 | `RL_REGISTER_MAX`, `RL_REGISTER_WINDOW_MINUTES` |
| 顾客下单 | 单用户 | 20 次 / 1 分钟 | `RL_CREATE_ORDER_MAX`, `RL_CREATE_ORDER_WINDOW_MINUTES` |
| 商家上传图片 | 单商家 | 30 次 / 10 分钟 | `RL_UPLOAD_MAX`, `RL_UPLOAD_WINDOW_MINUTES` |
| 骑手抢单 | 单骑手 | 30 次 / 1 分钟 | `RL_RIDER_ACCEPT_MAX`, `RL_RIDER_ACCEPT_WINDOW_MINUTES` |
| 微信登录 / 绑定 | 单 IP / 单账号 | 20 次 / 10 分钟；10 次 / 10 分钟 | `RL_WECHAT_LOGIN_*`, `RL_WECHAT_BIND_*` |

---

## 5. 防越权、防并发超接与资金一致性

1. **资源归属隔离（Anti-IDOR / Anti-TOCTOU）**：
   - 顾客订单接口强制校验 `orders.user_id === req.user.id`。
   - 商家店铺/商品修改 SQL 通过 `JOIN shops` 校验 `shops.merchant_id = req.merchant.id`，避免检查与更新之间的 TOCTOU 竞态。
   - 骑手在未接单的公共池仅可见脱敏后的区域级地址，防止未接单窥探精确门牌。
2. **骑手 6 单并发上限与防死锁**：
   - 抢单接口在事务中按固定锁序对骑手档案行与订单行加 `SELECT ... FOR UPDATE`，统计进行中订单数并原子更新 `orders.rider_id`，彻底杜绝高并发下超接或死锁。
3. **整型「分」与账务快照**：
   - 商品单价、包装费、配送费、平台抽佣（万分比 `commission_rate_bp`）、骑手配送费全部采用整型「分」计算与存储，下单瞬间固化进订单账务快照，后续改价不影响历史订单对账。
4. **安全响应头与输入边界**：
   - `server/app.js` 禁用 `X-Powered-By`，默认下发 `X-Content-Type-Options: nosniff`、`X-Frame-Options: DENY`、`Referrer-Policy: no-referrer`、`Permissions-Policy`，API 接口强制 `Cache-Control: no-store`。
   - 请求体大小由 `JSON_BODY_LIMIT`（默认 `100kb`）限制；列表接口设置安全上限（`LIMIT 200` 或分页上限），降低大查询 DoS 风险。
