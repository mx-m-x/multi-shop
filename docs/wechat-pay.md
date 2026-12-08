# 微信登录、微信支付 v3 与入驻开关说明

本文档说明微信小程序登录（`jscode2session`）、微信支付 v3 JSAPI 接入、异步回调安全验签解密，以及商家自助入驻开关的配置方式。

---

## 1. 微信小程序登录与绑定

### 1.1 配置项（`server/.env`）
```ini
WECHAT_APP_ID=your_miniprogram_appid
WECHAT_APP_SECRET=your_miniprogram_appsecret
WECHAT_TIMEOUT_MS=5000
```

### 1.2 安全边界
- `WECHAT_APP_SECRET` 等同于高危密钥，**仅配置在服务端 `.env` 中**，绝不写入小程序前端、日志或 Git。
- 后端只接收前端 `wx.login()` 换取的一次性临时 `code`，**严禁前端直传 `openid` 或 `user_id`**（传入将直接返回 `400`）。
- 服务端向微信换取的 `session_key` 用完即弃，不落库、不下发；`/api/auth/me` 仅返回 `wechat_bound` 布尔值，不暴露明文 `openid`。
- 未配置 `WECHAT_APP_ID` / `WECHAT_APP_SECRET` 时，`/api/auth/wechat/*` 统一返回 `503`，不影响账号密码主登录链路。

---

## 2. 微信支付 v3（JSAPI 下单 + 退款 + 回调）

### 2.1 默认安全策略（Fail-Closed）
- 系统默认 `WECHAT_PAY_ENABLED=false`。
- **绝不静默降级**：当 `WECHAT_PAY_ENABLED=true` 时，`server/config.js` 在启动阶段强制校验全部 8 项支付配置及私钥/平台证书文件可读性（且 `WECHAT_APIV3_KEY` 必须严格为 32 字符）；任意一项缺失或不可读，进程直接报错退出。
- 在 `NODE_ENV=production` 下，开发模拟支付接口（`/api/dev/*`）被代码强制关闭（返回 404）。

### 2.2 必需环境变量
```ini
WECHAT_PAY_ENABLED=true
WECHAT_MCHID=商户号
WECHAT_APPID=支付用AppID（留空自动回落 WECHAT_APP_ID）
WECHAT_APIV3_KEY=32位APIv3密钥
WECHAT_SERIAL_NO=商户API证书序列号
WECHAT_PRIVATE_KEY_PATH=/etc/multi-shop/wechat/apiclient_key.pem
WECHAT_PLATFORM_CERT_PATH=/etc/multi-shop/wechat/wechatpay_platform_cert.pem
WECHAT_NOTIFY_URL=https://api.example.com/api/wechat/notify/pay
WECHAT_REFUND_NOTIFY_URL=https://api.example.com/api/wechat/notify/refund
WECHAT_PAY_TIMEOUT_MS=8000
```

> 证书与私钥必须放在仓库之外（如 `/etc/multi-shop/wechat/`），目录权限 `700`，文件权限 `600`，属主与运行服务的非 root 用户一致。

### 2.3 回调验签与解密流程
1. `server/app.js` 仅为 `/api/wechat/notify/*` 路径保留原始请求字节 `req.rawBody`，避免重新序列化破坏签名原文。
2. 校验请求头 `Wechatpay-Timestamp`、`Wechatpay-Nonce`、`Wechatpay-Signature`、`Wechatpay-Serial`，基于平台证书执行 RSA-SHA256 验签。
3. 使用 `WECHAT_APIV3_KEY` 对密文执行 **`AEAD_AES_256_GCM`** 解密（按微信支付 v3 规范从解码后的 `ciphertext` 末尾拆分 16 字节 Auth Tag）。
4. 严格核验解密报文中的 `appid`、`mchid` 与实付/实退金额，并在数据库行锁事务内幂等入账。

### 2.4 晚到支付兜底（`paid_after_cancel`）
当订单因超时自动取消或用户主动取消的同一时刻，用户恰好完成了微信支付（异步通知晚于取消到达）：
- 回调逻辑不会把已取消订单错误改回“待接单”，而是将对应的 `payment_attempts` 记录状态标记为 `paid_after_cancel`；
- 并在同一链路中自动创建全额退款单（`refund_requests`）向微信发起原路退款，保障资金不悬空。

### 2.5 已知运维注意项
- 当前平台证书采用单文件配置（`WECHAT_PLATFORM_CERT_PATH`），证书轮换操作步骤见 [deploy/DEPLOY.md](../deploy/DEPLOY.md) 第 9 节。

---

## 3. 商家自助入驻开关（`SHOP_SELF_APPLY_ENABLED`）

- `SHOP_SELF_APPLY_ENABLED=false`（默认）：小程序隐藏自助入驻入口，申请接口返回 `403 SHOP_APPLY_CLOSED`，由系统所有者（`super_admin`）在管理后台通过**手动开店 + 按手机号绑定商家**完成接入。
- `SHOP_SELF_APPLY_ENABLED=true`：开放商家自助提交申请，仍须管理员在审核页审批通过后才具备商家权限。
