#!/usr/bin/env bash
# Docker MySQL 容器首次初始化脚本：
# 按序导入 database/schema.sql 及全部幂等迁移脚本 database/migrations/*.sql。
set -euo pipefail

DB_TARGET="${MYSQL_DATABASE:-multi_shop}"
SQL_ROOT="/docker-init/database"

echo "[docker-init-db] Importing schema.sql into ${DB_TARGET}..."
MYSQL_PWD="${MYSQL_ROOT_PASSWORD}" mysql -uroot --default-character-set=utf8mb4 "${DB_TARGET}" < "${SQL_ROOT}/schema.sql"

echo "[docker-init-db] Applying migrations in order..."
for migration in "${SQL_ROOT}"/migrations/*.sql; do
  [[ -f "${migration}" ]] || continue
  echo "[docker-init-db]   -> $(basename "${migration}")"
  MYSQL_PWD="${MYSQL_ROOT_PASSWORD}" mysql -uroot --default-character-set=utf8mb4 "${DB_TARGET}" < "${migration}"
done

echo "[docker-init-db] Database initialization complete."
