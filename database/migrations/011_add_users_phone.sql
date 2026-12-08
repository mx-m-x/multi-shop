-- ============================================================================
-- 迁移 011：users.phone（系统所有者「按手机号绑定商家」需要）
--
-- 背景：users 表原来没有手机号字段，而本批次的「管理员手动开店 + 按手机号绑商家」
-- 需要按手机号找到账号。因此补一个可空手机号列：
--   1. 可空：历史账号不强制填写，不影响任何现有流程。
--   2. 唯一索引：同一个手机号只能对应一个账号（NULL 允许多行）。
--   3. 只给系统所有者手动开店/绑定用，不对外暴露成公开查询接口。
--
-- 执行方式（在项目根目录；库名换成你自己的）：
--   mysql -u 用户名 -p 库名 < database/migrations/011_add_users_phone.sql
--
-- 可重复执行：加列 / 加索引前都查 information_schema。
-- ============================================================================

SET @has_col := (
  SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'users' AND COLUMN_NAME = 'phone'
);
SET @ddl := IF(
  @has_col = 0,
  'ALTER TABLE `users` ADD COLUMN `phone` varchar(30) DEFAULT NULL AFTER `wechat_bound_at`',
  'DO 0'
);
PREPARE stmt FROM @ddl;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;

SET @has_idx := (
  SELECT COUNT(*) FROM information_schema.STATISTICS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'users' AND INDEX_NAME = 'uk_users_phone'
);
SET @ddl := IF(
  @has_idx = 0,
  'ALTER TABLE `users` ADD UNIQUE KEY `uk_users_phone` (`phone`)',
  'DO 0'
);
PREPARE stmt FROM @ddl;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;

-- ---------- 迁移后自检（可选） ----------
-- SELECT COUNT(*) FROM users WHERE phone IS NOT NULL;
