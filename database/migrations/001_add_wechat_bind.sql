-- ============================================================================
-- 迁移 001：users 表增加微信绑定字段
--
-- 目的：支持「微信 code 登录」与「已有账号绑定微信」。
--
-- 设计要点：
--   1. wechat_openid 允许 NULL：历史账号（账号密码用户）本来就没有 openid，
--      唯一索引允许多行 NULL，所以不用给历史数据补任何值。
--   2. 不保存 session_key：session_key 是微信侧的会话密钥，本项目用不到，
--      存下来只会扩大泄露面，因此表里刻意没有这个字段。
--   3. wechat_bound_at 记录「首次绑定成功」的时间，便于排查与运营；
--      换绑本轮不支持，所以这个时间等价于「绑定时间」。
--   4. 不新增/删除任何账号，不修改任何订单归属。
--
-- 执行前请先备份：
--   powershell -NoProfile -ExecutionPolicy Bypass -File scripts\backup-db.ps1
--
-- 执行方式（在项目根目录；库名换成你自己的）：
--   mysql -u 用户名 -p 库名 < database/migrations/001_add_wechat_bind.sql
--
-- 可重复执行（第 27 轮改造）：每一步都先查 information_schema 再执行，
-- 这样 deploy.sh 在导入 schema.sql 之后按序跑全部迁移也不会因为「列已存在」中断。
-- ============================================================================

-- ---------- 1. wechat_openid ----------
SET @has_col := (
  SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'users' AND COLUMN_NAME = 'wechat_openid'
);
SET @ddl := IF(
  @has_col = 0,
  'ALTER TABLE `users` ADD COLUMN `wechat_openid` varchar(64) DEFAULT NULL AFTER `status`',
  'DO 0'
);
PREPARE stmt FROM @ddl;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;

-- ---------- 2. wechat_bound_at ----------
SET @has_col := (
  SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'users' AND COLUMN_NAME = 'wechat_bound_at'
);
SET @ddl := IF(
  @has_col = 0,
  'ALTER TABLE `users` ADD COLUMN `wechat_bound_at` datetime DEFAULT NULL AFTER `wechat_openid`',
  'DO 0'
);
PREPARE stmt FROM @ddl;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;

-- ---------- 3. openid 唯一索引（允许多行 NULL） ----------
SET @has_idx := (
  SELECT COUNT(*) FROM information_schema.STATISTICS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'users' AND INDEX_NAME = 'uk_users_wechat_openid'
);
SET @ddl := IF(
  @has_idx = 0,
  'ALTER TABLE `users` ADD UNIQUE KEY `uk_users_wechat_openid` (`wechat_openid`)',
  'DO 0'
);
PREPARE stmt FROM @ddl;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;
