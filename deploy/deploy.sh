#!/usr/bin/env bash
# ============================================================================
# multi-shop 一键部署脚本（Ubuntu 22.04 LTS）
#
# 做四件事：装运行环境（Node LTS / MySQL 8 / pm2 / nginx）、建库导结构、
#          用 pm2 起服务并开机自启、配置防火墙（只开 22/80/443）。
#
# 用法（先看 DEPLOY.md，脚本里的变量都要按你的环境改）：
#   sudo bash deploy/deploy.sh
#
# 注意：
#   - 全程不写任何真实密码；数据库密码请用交互方式或环境变量传入
#   - 脚本可重复执行：已装好的软件会跳过
#   - 证书与 server/.env 不在本脚本里生成，按 DEPLOY.md 手动放好
# ============================================================================

set -euo pipefail

# ---------- 可按需修改的变量 ----------
APP_DIR="/var/www/multi-shop"          # 仓库部署目录
APP_USER="multi-shop"                  # 运行服务的系统用户
DB_NAME="multi_shop"                   # 数据库名
DB_USER="multishop"                    # 数据库账号
NODE_MAJOR="22"                        # Node LTS 主版本
APP_PORT="3000"                        # 后端监听端口（只监听 127.0.0.1）
APP_NAME="multi-shop-api"              # pm2 进程名

log() { echo -e "\n==> $1"; }

# ---------- 0. 基础检查 ----------
if [[ "${EUID}" -ne 0 ]]; then
  echo "请用 root 或 sudo 执行：sudo bash deploy/deploy.sh" >&2
  exit 1
fi

# shellcheck disable=SC1091
. /etc/os-release
if [[ "${ID}" != "ubuntu" ]]; then
  echo "本脚本只针对 Ubuntu（当前：${ID}），其它发行版请手动装环境" >&2
  exit 1
fi

# ---------- 1. 系统更新与常用工具 ----------
log "更新 apt 索引并安装基础工具"
apt-get update -y
apt-get install -y curl ca-certificates gnupg lsb-release ufw git unzip

# ---------- 2. Node.js LTS ----------
if ! command -v node >/dev/null 2>&1; then
  log "安装 Node.js ${NODE_MAJOR}.x LTS"
  curl -fsSL "https://deb.nodesource.com/setup_${NODE_MAJOR}.x" | bash -
  apt-get install -y nodejs
else
  log "已检测到 Node.js $(node -v)，跳过安装"
fi

# ---------- 3. pm2 进程守护 ----------
if ! command -v pm2 >/dev/null 2>&1; then
  log "安装 pm2"
  npm install -g pm2
else
  log "已安装 pm2 $(pm2 -v)，跳过"
fi

# ---------- 4. MySQL 8 ----------
if ! command -v mysql >/dev/null 2>&1; then
  log "安装 MySQL 8"
  apt-get install -y mysql-server
  systemctl enable --now mysql
else
  log "已安装 MySQL，跳过安装步骤"
fi

# ---------- 5. 建库 + 建账号 + 导结构 ----------
# 若 server/.env 已存在且未显式传 DB_PASSWORD，优先复用其中的密码，避免二次运行覆盖密码
if [[ -z "${DB_PASSWORD:-}" && -f "${APP_DIR}/server/.env" ]]; then
  ENV_DB_PASSWORD="$(grep -E '^DB_PASSWORD=' "${APP_DIR}/server/.env" | tail -n 1 | cut -d'=' -f2- | sed -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//' -e 's/^"//' -e 's/"$//' -e "s/^'//" -e "s/'$//")"
  if [[ -n "${ENV_DB_PASSWORD}" && "${ENV_DB_PASSWORD}" != "<DB_PASSWORD>" ]]; then
    DB_PASSWORD="${ENV_DB_PASSWORD}"
  fi
fi

# 密码仍为空就用随机密码并在最后提示你保存
if [[ -z "${DB_PASSWORD:-}" ]]; then
  DB_PASSWORD="$(openssl rand -hex 12)"
  GENERATED_DB_PASSWORD=1
fi

DB_PASSWORD_SQL="${DB_PASSWORD//\'/\'\'}"

log "创建数据库与账号（已存在则跳过）"
mysql -uroot <<SQL
CREATE DATABASE IF NOT EXISTS \`${DB_NAME}\` DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci;
CREATE USER IF NOT EXISTS '${DB_USER}'@'localhost' IDENTIFIED BY '${DB_PASSWORD_SQL}';
ALTER USER '${DB_USER}'@'localhost' IDENTIFIED BY '${DB_PASSWORD_SQL}';
GRANT ALL PRIVILEGES ON \`${DB_NAME}\`.* TO '${DB_USER}'@'localhost';
FLUSH PRIVILEGES;
SQL

# ---------- 6. 部署代码 ----------
log "准备部署目录 ${APP_DIR}"
if [[ ! -d "${APP_DIR}" ]]; then
  echo "把仓库放到 ${APP_DIR} 后重新执行（或修改脚本里的 APP_DIR）" >&2
  exit 1
fi

cd "${APP_DIR}"

log "安装后端依赖（npm ci 优先，失败退回 npm install）"
( cd server && { npm ci --omit=dev || npm install --omit=dev; } )

log "导入数据库结构（schema.sql 会先 DROP 再建，只在空库上执行）"
if [[ "${SKIP_SCHEMA_IMPORT:-0}" != "1" ]]; then
  EXISTING_TABLES="$(MYSQL_PWD="${DB_PASSWORD}" mysql -N -B -u"${DB_USER}" -e "SELECT COUNT(*) FROM information_schema.TABLES WHERE TABLE_SCHEMA = '${DB_NAME}';" "${DB_NAME}")"
  if [[ "${EXISTING_TABLES:-0}" == "0" ]]; then
    MYSQL_PWD="${DB_PASSWORD}" mysql -u"${DB_USER}" "${DB_NAME}" < database/schema.sql
  else
    echo "检测到 ${DB_NAME} 已有 ${EXISTING_TABLES} 张表，跳过 schema.sql 以免覆盖数据（仅执行幂等迁移）"
  fi

  # schema.sql 导出的是当前最新表结构，不含 RBAC 角色/权限种子数据，
  # 导入结构后必须按序执行全部幂等迁移脚本，确保权限表与约束完整。
  log "按序执行全部数据库迁移（幂等）"
  MIGRATION_FAILED=0

  for migration in database/migrations/*.sql; do
    [[ -f "${migration}" ]] || continue
    echo "  -> ${migration}"
    if ! MYSQL_PWD="${DB_PASSWORD}" mysql -u"${DB_USER}" "${DB_NAME}" < "${migration}"; then
      echo "迁移执行失败：${migration}" >&2
      MIGRATION_FAILED=1
      break
    fi
  done

  if [[ "${MIGRATION_FAILED}" != "0" ]]; then
    echo "数据库迁移未全部成功，已中止部署。请修复后重跑（迁移可重复执行）。" >&2
    exit 1
  fi

  echo "迁移全部执行完成"
else
  echo "SKIP_SCHEMA_IMPORT=1，跳过结构导入与迁移（已有数据时请务必这样跳过）"
fi

# ---------- 7. 运行用户与目录权限 ----------
if ! id -u "${APP_USER}" >/dev/null 2>&1; then
  log "创建运行用户 ${APP_USER}"
  useradd --system --create-home --shell /usr/sbin/nologin "${APP_USER}"
fi

mkdir -p "${APP_DIR}/server/uploads"
chown -R "${APP_USER}:${APP_USER}" "${APP_DIR}/server/uploads"

# ---------- 8. server/.env 检查 ----------
if [[ ! -f "${APP_DIR}/server/.env" ]]; then
  echo
  echo "还没有 ${APP_DIR}/server/.env"
  echo "请先照 deploy/.env.production.example 填写（尤其是数据库密码与 NODE_ENV=production），chmod 600 后重新执行本脚本。"
  if [[ "${GENERATED_DB_PASSWORD:-0}" == "1" ]]; then
    CRED_FILE="$(mktemp /root/multi-shop-db-cred.XXXXXX)"
    chmod 600 "${CRED_FILE}"
    printf 'DB_PASSWORD=%s\n' "${DB_PASSWORD}" > "${CRED_FILE}"
    echo "本次生成的数据库密码已写入权限为 600 的临时文件：${CRED_FILE}（填入 server/.env 后请立即删除该文件）"
  fi
  exit 1
fi

# 确保 server/.env 权限收紧（600）且运行用户可读
chmod 600 "${APP_DIR}/server/.env"
chown "${APP_USER}:${APP_USER}" "${APP_DIR}/server/.env"

# ---------- 9. pm2 起服务 + 开机自启 ----------
log "用 pm2 启动后端（${APP_NAME}，以 ${APP_USER} 身份运行）"
# 统一用 app 用户跑 pm2，PM2_HOME 固定，避免 root 与普通用户各有一份进程表
PM2_HOME_DIR="/home/${APP_USER}/.pm2"
mkdir -p "${PM2_HOME_DIR}"
chown -R "${APP_USER}:${APP_USER}" "${PM2_HOME_DIR}"

sudo -u "${APP_USER}" env HOME="/home/${APP_USER}" PM2_HOME="${PM2_HOME_DIR}" PATH="${PATH}" \
  bash -c "cd '${APP_DIR}/server' && (pm2 reload '${APP_NAME}' --update-env || pm2 start index.js --name '${APP_NAME}' --update-env) && pm2 save"

log "注册 pm2 开机自启（systemd）"
# 生成 systemd 单元（root 执行），之后每次开机以 app 用户身份拉起
PM2_STARTUP_FILE="$(mktemp)"
env PATH="${PATH}" pm2 startup systemd -u "${APP_USER}" --hp "/home/${APP_USER}" >"${PM2_STARTUP_FILE}" 2>/dev/null || true
if grep -q '^env PATH' "${PM2_STARTUP_FILE}" 2>/dev/null; then
  bash "${PM2_STARTUP_FILE}" || echo "pm2 startup 注册失败，可稍后手动执行：pm2 startup"
else
  echo "未生成 pm2 startup 脚本，可稍后手动执行：pm2 startup"
fi
rm -f "${PM2_STARTUP_FILE}"

# ---------- 10. nginx ----------
if ! command -v nginx >/dev/null 2>&1; then
  log "安装 nginx"
  apt-get install -y nginx
fi

log "启用站点配置（deploy/nginx.conf 需要先按实际域名与证书路径改好）"
if [[ -f "${APP_DIR}/deploy/nginx.conf" ]]; then
  cp "${APP_DIR}/deploy/nginx.conf" /etc/nginx/sites-available/multi-shop.conf
  ln -sf /etc/nginx/sites-available/multi-shop.conf /etc/nginx/sites-enabled/multi-shop.conf
  if nginx -t; then
    systemctl reload nginx
  else
    echo "nginx 配置检查未通过：请先把证书与域名占位符替换成真实值再 reload" >&2
  fi
fi

# ---------- 11. 防火墙：只开 22 / 80 / 443 ----------
log "配置 ufw（只放行 22 / 80 / 443）"
ufw allow 22/tcp   || true
ufw allow 80/tcp   || true
ufw allow 443/tcp  || true
ufw --force enable || true
ufw status verbose

# ---------- 12. 自检（失败即返回非零，避免假成功） ----------
log "自检"
echo "后端健康检查："
HEALTH_OK=0
for _ in $(seq 1 10); do
  if curl -fsS "http://127.0.0.1:${APP_PORT}/api/health"; then
    HEALTH_OK=1
    break
  fi
  sleep 1
done
echo
if [[ "${HEALTH_OK}" -ne 1 ]]; then
  echo "健康检查失败：请查看 pm2 logs ${APP_NAME}" >&2
  exit 1
fi
pm2 ls || true

cat <<'TIPS'

================ 部署完成后的检查清单 ================
1) curl -sS http://127.0.0.1:3000/api/health           应返回 {"code":0,...}
2) systemctl status nginx                              应为 active
3) pm2 logs multi-shop-api                             看有没有启动报错
4) 浏览器访问 https://<你的域名>/api/health             应能通（说明证书与反代正常）
5) 小程序后台配置 request / uploadFile 合法域名         见 DEPLOY.md 第 5 节
6) 微信支付商户号下来后按 docs/wechat-pay.md 配置         见 docs/wechat-pay.md
=====================================================
TIPS
