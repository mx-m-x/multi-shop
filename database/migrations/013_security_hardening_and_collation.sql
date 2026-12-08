-- 迁移 013：安全加固与字符集校对规则统一（幂等，可重复执行）
--
-- 内容：
--   1. 为 auth_tokens(expires_at) 增加索引 idx_auth_tokens_expires_at，
--      支撑过期会话令牌的定期批量清理，避免全表扫描。
--   2. 统一 shops 表字符集校对规则为 utf8mb4_0900_ai_ci，与其余 17 张表保持一致，
--      消除跨表字符串关联或比较时的 Illegal mix of collations 隐患。

SET @idx_exists := (
  SELECT COUNT(*)
  FROM information_schema.STATISTICS
  WHERE TABLE_SCHEMA = DATABASE()
    AND TABLE_NAME = 'auth_tokens'
    AND INDEX_NAME = 'idx_auth_tokens_expires_at'
);

SET @sql_add_idx := IF(
  @idx_exists = 0,
  'ALTER TABLE auth_tokens ADD INDEX idx_auth_tokens_expires_at (expires_at)',
  'SELECT 1'
);

PREPARE stmt_add_idx FROM @sql_add_idx;
EXECUTE stmt_add_idx;
DEALLOCATE PREPARE stmt_add_idx;

SET @shops_collation := (
  SELECT TABLE_COLLATION
  FROM information_schema.TABLES
  WHERE TABLE_SCHEMA = DATABASE()
    AND TABLE_NAME = 'shops'
  LIMIT 1
);

SET @sql_fix_collation := IF(
  @shops_collation IS NOT NULL AND @shops_collation <> 'utf8mb4_0900_ai_ci',
  'ALTER TABLE shops CONVERT TO CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci',
  'SELECT 1'
);

PREPARE stmt_fix_collation FROM @sql_fix_collation;
EXECUTE stmt_fix_collation;
DEALLOCATE PREPARE stmt_fix_collation;
