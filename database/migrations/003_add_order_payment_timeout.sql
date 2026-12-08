-- ============================================================================
-- 迁移 003：未支付订单超时自动取消 + 订单状态留痕
--
-- 设计要点：
--   1. 只新增字段和一张日志表，不改现有列、不动历史数据归属。
--   2. 支付到期时间 payment_expire_at 由后端在创建订单时写入，前端不能指定。
--   3. order_status_logs 只追加：每次状态变更写一条，业务接口不提供改删入口。
--   4. actor_id 记录发起操作的 users.id；系统任务自动取消时为 NULL。
--   5. 本文件可重复执行：加字段/加索引前都用 information_schema 判断，
--      建表用 IF NOT EXISTS，回填只处理 payment_expire_at 仍为空的历史待支付订单。
--
-- 执行前请先备份：
--   powershell -NoProfile -ExecutionPolicy Bypass -File scripts\backup-db.ps1
--
-- 执行方式（在项目根目录；库名换成你自己的）：
--   mysql -u 用户名 -p 库名 < database/migrations/003_add_order_payment_timeout.sql
-- ============================================================================

-- ---------- 1. orders.payment_expire_at ----------
SET @has_col := (
  SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'orders' AND COLUMN_NAME = 'payment_expire_at'
);
SET @ddl := IF(
  @has_col = 0,
  'ALTER TABLE `orders` ADD COLUMN `payment_expire_at` datetime DEFAULT NULL AFTER `status`',
  'DO 0'
);
PREPARE stmt FROM @ddl;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;

-- ---------- 2. orders.cancel_reason ----------
SET @has_col := (
  SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'orders' AND COLUMN_NAME = 'cancel_reason'
);
SET @ddl := IF(
  @has_col = 0,
  'ALTER TABLE `orders` ADD COLUMN `cancel_reason` varchar(50) DEFAULT NULL AFTER `cancelled_at`',
  'DO 0'
);
PREPARE stmt FROM @ddl;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;

-- ---------- 3. 扫描用的复合索引 (status, payment_expire_at) ----------
SET @has_idx := (
  SELECT COUNT(*) FROM information_schema.STATISTICS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'orders' AND INDEX_NAME = 'idx_orders_status_payment_expire'
);
SET @ddl := IF(
  @has_idx = 0,
  'ALTER TABLE `orders` ADD KEY `idx_orders_status_payment_expire` (`status`, `payment_expire_at`)',
  'DO 0'
);
PREPARE stmt FROM @ddl;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;

-- ---------- 4. 订单状态日志表（只追加） ----------
CREATE TABLE IF NOT EXISTS `order_status_logs` (
  `id` bigint NOT NULL AUTO_INCREMENT,
  `order_id` bigint NOT NULL,
  `from_status` varchar(30) DEFAULT NULL,
  `to_status` varchar(30) NOT NULL,
  `actor_type` varchar(20) NOT NULL,
  `actor_id` bigint DEFAULT NULL,
  `reason` varchar(50) DEFAULT NULL,
  `created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  KEY `idx_order_status_logs_order_id` (`order_id`),
  KEY `idx_order_status_logs_created_at` (`created_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

-- ---------- 5. 历史待支付订单补支付到期时间 ----------
-- 只补「还是待支付、且到期时间为空」的订单：按 created_at + 900 秒推算。
-- 其他历史状态（已支付/已取消/进行中/已完成）保持为空，不伪造数据。
UPDATE `orders`
SET `payment_expire_at` = DATE_ADD(`created_at`, INTERVAL 900 SECOND)
WHERE `status` = 'pending_payment' AND `payment_expire_at` IS NULL;
