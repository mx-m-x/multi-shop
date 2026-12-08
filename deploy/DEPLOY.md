# multi-shop 部署手册（Ubuntu 22.04 从零到上线）

> 目标读者：拿到这台服务器和源码、但没参与开发的人。
> 全部命令在服务器上以 `sudo` 执行；`<...>` 都是要替换的占位符。

---

## 1. 服务器初始化

**建议配置**：2 核 4G / 40G 系统盘 / Ubuntu 22.04 LTS / 公网 IP。小程序只允许 https，服务器必须能开 443。

```bash
# 1.1 登录并改密码（云厂商控制台通常已提供密钥登录）
ssh root@<SERVER_IP>

# 1.2 系统更新
apt-get update -y && apt-get upgrade -y

# 1.3 安装常用工具
apt-get install -y curl git unzip ufw ca-certificates gnupg lsb-release mysql-client

# 1.4 防火墙：只开 22 / 80 / 443（数据库与 3000 端口不对公网开放）
ufw allow 22/tcp && ufw allow 80/tcp && ufw allow 443/tcp
ufw --force enable && ufw status verbose
```

**放代码**：

```bash
mkdir -p /var/www/multi-shop
cd /var/www/multi-shop
git clone <YOUR_GIT_REPO_URL> .
# 没有 Git 仓库时：本地打包上传后解压到这里
```

---

## 2. 一键部署

```bash
cd /var/www/multi-shop
sudo bash deploy/deploy.sh
```

脚本会依次：装 Node LTS → 装 pm2 → 装 MySQL 8 → 建库建账号 → **导入 `database/schema.sql`** →
**按序执行 `database/migrations/*.sql` 全部迁移**（18 张表，含 `after_sales` / `delivery_issues` / `payment_attempts`）→
装 nginx → 用 pm2 起服务并开机自启 → 配置 ufw。

> **为什么导完结构还要跑迁移？**
> `schema.sql` 只有表结构，没有 RBAC 种子数据（`roles` / `permissions` / `role_permissions` 里的行）。
> 这些种子由迁移 002/005/006/010 等写入；只导结构的话，超管登录后会发现菜单权限全是空的。
> 所有迁移都已改成可重复执行（先查 `information_schema` 再改），重复跑不会报错、也不会改坏数据。

**两次执行**：第一次会停在「还没有 server/.env」，这是正常的——
按第 3 节写好 `.env` 后再执行一次脚本即可。

> ⚠️ `schema.sql` 每张表都会 `DROP TABLE` 后重建，**只能在空库上导入**。
> 已有数据的库请用 `database/migrations/` 里的增量脚本，或把 `SKIP_SCHEMA_IMPORT=1` 传给脚本。

---

## 3. 环境变量

```bash
sudo cp deploy/.env.production.example /var/www/multi-shop/server/.env
sudo nano /var/www/multi-shop/server/.env     # 逐项替换占位符
sudo chmod 600 /var/www/multi-shop/server/.env
sudo chown multi-shop:multi-shop /var/www/multi-shop/server/.env
```

必改项：`DB_PASSWORD`、`NODE_ENV=production`、`ENABLE_DEV_PAYMENT=false`、`WECHAT_APP_ID`、`WECHAT_APP_SECRET`。

首次上线保持 `WECHAT_PAY_ENABLED=false`、`SHOP_SELF_APPLY_ENABLED=false`，先把「下单 → 商家接单 → 骑手配送」跑通，再开支付。

初始化系统所有者账号（只做一次）：

```bash
cd /var/www/multi-shop/server
sudo -u multi-shop env SUPER_ADMIN_USERNAME=owner01 SUPER_ADMIN_PASSWORD='<自己设的强密码>' node init-accounts.js
```

---

## 4. HTTPS 证书（免费 DV）

**方式一：云厂商免费证书**（最省事）
在云厂商「SSL 证书」里申请免费 DV 证书（绑定你的域名）→ 下载 Nginx 格式 → 上传：

```bash
sudo mkdir -p /etc/nginx/ssl
sudo cp <下载的>.pem /etc/nginx/ssl/<YOUR_DOMAIN>.pem
sudo cp <下载的>.key /etc/nginx/ssl/<YOUR_DOMAIN>.key
sudo chmod 600 /etc/nginx/ssl/*
```

**方式二：Let's Encrypt**（90 天自动续）

```bash
sudo apt-get install -y certbot
sudo mkdir -p /var/www/certbot
sudo certbot certonly --webroot -w /var/www/certbot -d <YOUR_DOMAIN> --agree-tos -m <YOUR_EMAIL>
# 证书在 /etc/letsencrypt/live/<YOUR_DOMAIN>/{fullchain.pem,privkey.pem}
# 把 nginx.conf 里的 ssl_certificate 指到 fullchain.pem，ssl_certificate_key 指到 privkey.pem
```

启用站点：

```bash
sudo cp /var/www/multi-shop/deploy/nginx.conf /etc/nginx/sites-available/multi-shop.conf
sudo nano /etc/nginx/sites-available/multi-shop.conf   # 替换 <YOUR_DOMAIN> 与证书路径
sudo ln -sf /etc/nginx/sites-available/multi-shop.conf /etc/nginx/sites-enabled/multi-shop.conf
sudo rm -f /etc/nginx/sites-enabled/default
sudo nginx -t && sudo systemctl reload nginx
```

自检：

```bash
curl -sS http://127.0.0.1:3000/api/health      # 本机后端
curl -sS https://<YOUR_DOMAIN>/api/health      # 经 nginx + 证书
```

---

## 5. 小程序后台配置（合法域名）

在「微信公众平台 → 开发 → 开发管理 → 开发设置 → 服务器域名」填写：

| 类型 | 填什么 | 说明 |
| --- | --- | --- |
| request 合法域名 | `https://<YOUR_DOMAIN>` | 后端 API，必须 https 且已备案域名 |
| uploadFile 合法域名 | `https://<YOUR_DOMAIN>` | 商品图片上传 |
| downloadFile 合法域名 | `https://<YOUR_DOMAIN>` | 图片展示（如用 `wx.downloadFile`） |

**注意**：
1. 域名必须**已备案**（国内服务器），否则小程序后台会拒绝保存。
2. 每次改完域名，需在小程序里「重新编译」或重启开发者工具才生效。
3. 本地联调阶段可在开发者工具勾选「不校验合法域名」，**但上线前必须关掉这个勾**。

---

## 6. 微信支付平台证书下载指引（商户号下来后）

1. 登录 [微信支付商户平台](https://pay.weixin.qq.com) → 账户中心 → API 安全。
2. **设置 APIv3 密钥**：自己生成 32 位字符串（大小写字母 + 数字），填到 `WECHAT_APIV3_KEY`，**只存密码管理器 + 服务器 .env**。
3. **申请 API 证书**：按页面指引下载证书工具，生成 `apiclient_key.pem`（商户私钥）与证书 `apiclient_cert.pem`。
4. **记录商户证书序列号**：在「API 证书」列表里能看到，填到 `WECHAT_SERIAL_NO`。
5. **下载平台证书**（用于验证微信回调签名）：
   - 方式 A：在商户平台「API 安全 → 平台证书」页面直接下载；
   - 方式 B：用官方 `wechatpay-tools` / SDK 的「下载平台证书」命令拉取。
   文件名形如 `wechatpay_<序列号>.pem`，重命名后放到服务器：

```bash
sudo mkdir -p /etc/multi-shop/wechat
sudo chmod 700 /etc/multi-shop/wechat
sudo cp apiclient_key.pem /etc/multi-shop/wechat/
sudo cp wechatpay_platform_cert.pem /etc/multi-shop/wechat/
sudo chown -R root:root /etc/multi-shop/wechat
sudo chmod 600 /etc/multi-shop/wechat/*
```

6. 在 `.env` 里填：

```
WECHAT_PRIVATE_KEY_PATH=/etc/multi-shop/wechat/apiclient_key.pem
WECHAT_PLATFORM_CERT_PATH=/etc/multi-shop/wechat/wechatpay_platform_cert.pem
```

7. **确认服务进程能读到这两个文件**：pm2 以 `multi-shop` 用户运行，若文件属主是 root 且 600，需要给该用户读权限（推荐做法是把 `wechat` 目录属主改成 `multi-shop`）。

```bash
sudo chown -R multi-shop:multi-shop /etc/multi-shop/wechat
```

---

## 7. 商户号下来后的配置清单

按顺序做，每步都能独立验证：

| # | 操作 | 验证方式 |
| --- | --- | --- |
| 1 | 填入 `WECHAT_MCHID` / `WECHAT_APPID` / `WECHAT_APIV3_KEY` / `WECHAT_SERIAL_NO` | `pm2 logs` 无配置报错 |
| 2 | 放好 `apiclient_key.pem` 与平台证书，填两个 `*_PATH` | 文件存在且服务进程可读 |
| 3 | 填 `WECHAT_NOTIFY_URL` / `WECHAT_REFUND_NOTIFY_URL`（必须是公网 https） | `curl -s -o /dev/null -w '%{http_code}\n' -X POST https://<域名>/api/wechat/notify/pay` 返回 401（验签失败），而不是 404 |
| 4 | 打开 `WECHAT_PAY_ENABLED=true` 并重启：`pm2 restart multi-shop-api --update-env` | 启动不退出；`curl https://<域名>/api/app/config` 里 `payment_mode` 变成 `wechat` |
| 5 | 用几分钱下一笔真实测试单并支付 | 微信收到回调；订单变「待商家接单」；`payment_attempts` 有一条 `paid` |
| 6 | 商家拒单触发真实退款 | `refund_requests.channel='wechat'`、`status` 从 `pending` 变 `success`；商户平台能看到退款单 |
| 7 | 重复回调演练（商户平台「重发通知」） | 订单与退款记录都不重复入账 |

---

## 8. 每日备份

```bash
sudo mkdir -p /etc/multi-shop && sudo chmod 750 /etc/multi-shop
sudo tee /etc/multi-shop/backup.env >/dev/null <<'EOF'
DB_USER=multishop
DB_PASSWORD=<DB_PASSWORD>
DB_NAME=multi_shop
EOF
sudo chmod 600 /etc/multi-shop/backup.env

sudo chmod 755 /var/www/multi-shop/deploy/backup.sh
sudo /var/www/multi-shop/deploy/backup.sh          # 先手动跑一次确认成功

# 每天 03:10 自动备份，保留 14 天
sudo crontab -e
# 追加：
# 10 3 * * * /var/www/multi-shop/deploy/backup.sh >> /var/log/multi-shop-backup.log 2>&1
```

恢复备份：

```bash
gunzip -c /var/backups/multi-shop/multi_shop-YYYYMMDD-HHMMSS.sql.gz | mysql -u multishop -p multi_shop
```

---

## 9. 日常运维命令

```bash
pm2 ls                              # 进程列表
pm2 logs multi-shop-api --lines 100 # 看日志
pm2 restart multi-shop-api --update-env   # 改完 .env 后重启
sudo systemctl reload nginx         # 改完 nginx 配置后重载
sudo nginx -t                       # 检查 nginx 配置
curl -sS https://<YOUR_DOMAIN>/api/health
```

**改 `.env` 后一定要 `pm2 restart --update-env`**，否则进程还在用旧的环境变量（这是最常见的「改了没生效」原因）。

### 平台证书轮换处理（微信每 5 年换一次，或临时吊销时）

1. **看日志确认是哪张证书**：验签失败时服务会打印
   `微信支付回调验签失败：BAD_SIGNATURE serial=收到的序列号 local=<本地已加载证书序列号>`
   - `serial` 是微信这次用的证书序列号
   - `local` 是本地 `WECHAT_PLATFORM_CERT_PATH` 那张证书的序列号
   两者不一致就说明需要换证书。
2. **下载新平台证书**：商户平台「API 安全 → 平台证书」下载最新证书（文件名含序列号）。
3. **放文件**：`sudo cp wechatpay_<新序列号>.pem /etc/multi-shop/wechat/wechatpay_platform_cert.pem`
   （直接覆盖同名文件，属主 `multi-shop`、权限 600）
4. **重启生效**：`pm2 restart multi-shop-api --update-env`
5. **验证**：商户平台对一笔订单「重发通知」→ 日志里应不再出现验签失败；订单状态不变（幂等）。
6. **过渡期**：证书一般有重叠期，旧证书仍可验签；**不做多证书目录自动轮换**（见 `docs/wechat-pay.md`），
   因此请在旧证书过期前完成替换。

---

## 10. 上线前检查清单

- [ ] `NODE_ENV=production`
- [ ] `ENABLE_DEV_PAYMENT=false`，且 `https://<域名>/api/dev/orders/1/pay` 返回 404
- [ ] `server/.env` 权限 600、属主 `multi-shop`
- [ ] `https` 证书有效期正常，`http` 会 301 到 `https`
- [ ] 小程序后台 request/uploadFile 合法域名已填，开发者工具「不校验合法域名」已取消勾选
- [ ] `WECHAT_APP_SECRET`、`WECHAT_APIV3_KEY`、私钥均未出现在 Git、日志、截图里
- [ ] 每日备份已跑通一次，且能恢复到测试库
- [ ] **生产模式下关闭 `WECHAT_PAY_ENABLED` 时，支付接口必须 404/拒绝，绝不降级为模拟支付**：
      `NODE_ENV=production` 下 `POST /api/dev/orders/:id/pay` 与 `POST /api/orders/:id/pay` 都应拿不到模拟支付能力
- [ ] `TRUST_PROXY=1`（经 Nginx 反代时必开），否则限流与审计日志里全是 127.0.0.1
