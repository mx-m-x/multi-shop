#!/usr/bin/env bash
# ============================================================================
# multi-shop 数据库每日备份（mysqldump）
#
# 行为：
#   - 数据库导出到 /var/backups/multi-shop/multi_shop-YYYYMMDD-HHMMSS.sql.gz
#   - 上传图片打包到 /var/backups/multi-shop/uploads-YYYYMMDD-HHMMSS.tar.gz
#   - 两类备份都只保留最近 14 天（更早的自动删除）
#   - 密码从 /etc/multi-shop/backup.env 读取，不写在命令行、不进 crontab
#
# 安装（每天凌晨 3:10 跑一次）：
#   1) sudo mkdir -p /etc/multi-shop && sudo chmod 750 /etc/multi-shop
#   2) 写入 /etc/multi-shop/backup.env（权限 600，root 所有）：
#        DB_USER=multishop
#        DB_PASSWORD=你的数据库密码
#        DB_NAME=multi_shop
#   3) sudo chmod 755 /var/www/multi-shop/deploy/backup.sh
#   4) sudo crontab -e 追加一行：
#        10 3 * * * /var/www/multi-shop/deploy/backup.sh >> /var/log/multi-shop-backup.log 2>&1
#
# 手动验证：
#   sudo /var/www/multi-shop/deploy/backup.sh && ls -lh /var/backups/multi-shop
# ============================================================================

set -euo pipefail
umask 077

BACKUP_DIR="/var/backups/multi-shop"
KEEP_DAYS="14"
ENV_FILE="/etc/multi-shop/backup.env"
# 上传目录：商品图片等运行时文件，丢了没法从数据库恢复，必须一起备份
UPLOAD_DIR="/var/www/multi-shop/server/uploads"

log() { echo "[$(date '+%Y-%m-%d %H:%M:%S')] $1"; }

if [[ "${EUID}" -ne 0 ]]; then
  echo "请用 root 执行（sudo）" >&2
  exit 1
fi

if [[ ! -f "${ENV_FILE}" ]]; then
  echo "缺少 ${ENV_FILE}（见脚本头部注释，里面放 DB_USER / DB_PASSWORD / DB_NAME）" >&2
  exit 1
fi

# shellcheck disable=SC1090
source "${ENV_FILE}"

: "${DB_USER:?backup.env 里必须有 DB_USER}"
: "${DB_PASSWORD:?backup.env 里必须有 DB_PASSWORD}"
: "${DB_NAME:?backup.env 里必须有 DB_NAME}"

mkdir -p "${BACKUP_DIR}"
chmod 700 "${BACKUP_DIR}"

STAMP="$(date '+%Y%m%d-%H%M%S')"
OUT="${BACKUP_DIR}/${DB_NAME}-${STAMP}.sql.gz"

log "开始备份 ${DB_NAME} -> ${OUT}"

# MYSQL_PWD 仅传给 mysqldump 子进程，不出现在命令行，也不残留给后续进程
MYSQL_PWD="${DB_PASSWORD}" mysqldump \
  --single-transaction \
  --quick \
  --routines \
  --triggers \
  --set-gtid-purged=OFF \
  --default-character-set=utf8mb4 \
  -u"${DB_USER}" \
  "${DB_NAME}" | gzip -9 > "${OUT}"
chmod 600 "${OUT}"

# 简单自检：文件非空且 gzip 完整
if [[ ! -s "${OUT}" ]] || ! gzip -t "${OUT}" 2>/dev/null; then
  log "备份校验失败：${OUT}"
  exit 1
fi

log "备份完成：$(du -h "${OUT}" | cut -f1)"

# ---------- 上传目录打包 ----------
if [[ -d "${UPLOAD_DIR}" ]]; then
  UPLOAD_OUT="${BACKUP_DIR}/uploads-${STAMP}.tar.gz"
  log "开始打包上传目录 ${UPLOAD_DIR} -> ${UPLOAD_OUT}"

  if tar -czf "${UPLOAD_OUT}" -C "$(dirname "${UPLOAD_DIR}")" "$(basename "${UPLOAD_DIR}")" 2>/dev/null; then
    chmod 600 "${UPLOAD_OUT}"
    if gzip -t "${UPLOAD_OUT}" 2>/dev/null; then
      log "上传目录备份完成：$(du -h "${UPLOAD_OUT}" | cut -f1)"
    else
      log "上传目录备份校验失败：${UPLOAD_OUT}"
    fi
  else
    # 上传目录打包失败不影响数据库备份（数据库那份已经成功），只告警
    log "上传目录打包失败（目录可能为空或权限不足），已跳过：${UPLOAD_DIR}"
    rm -f "${UPLOAD_OUT}"
  fi
else
  log "未找到上传目录 ${UPLOAD_DIR}，跳过上传文件备份"
fi

# 清理 14 天前的备份（先数一遍再删，避免 -print 与 -delete 混用）
BEFORE_COUNT="$(find "${BACKUP_DIR}" \( -name "${DB_NAME}-*.sql.gz" -o -name 'uploads-*.tar.gz' \) -type f | wc -l)"
find "${BACKUP_DIR}" \( -name "${DB_NAME}-*.sql.gz" -o -name 'uploads-*.tar.gz' \) -type f -mtime +"${KEEP_DAYS}" -delete
AFTER_COUNT="$(find "${BACKUP_DIR}" \( -name "${DB_NAME}-*.sql.gz" -o -name 'uploads-*.tar.gz' \) -type f | wc -l)"
DELETED=$((BEFORE_COUNT - AFTER_COUNT))
log "清理过期备份：${DELETED} 个（当前保留 ${AFTER_COUNT} 个，策略：${KEEP_DAYS} 天）"

# 剩余备份列表（便于人工抽查；使用 find 替代 ls，避免 SC2012 及 pipefail 问题）
find "${BACKUP_DIR}" -maxdepth 1 -type f -printf '%T@ %f\n' | sort -rn | head -n 5 | cut -d' ' -f2- || true

log "全部完成"
