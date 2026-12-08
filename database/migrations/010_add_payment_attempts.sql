-- ============================================================================
-- 迁移 010：微信支付接入配套（支付尝试记录 + 退款渠道增加 wechat）
--
-- 本轮边界（改代码前先读 README 第二十四章）：
--   1. 不改变订单状态机与金额快照：支付成功仍然只做 pending_payment → paid_pending_accept，
--      退款仍然只有一笔全额退款、状态轴仍是 pending / success / failed。
--   2. 只新增「支付尝试」记录表，用来把微信的 out_trade_no 映射回订单，
--      并支持同一订单重复发起支付（每次换一个 out_trade_no）。
--   3. 退款渠道 CHECK 增加 'wechat'：没有它，真实微信退款记录根本插不进去。
--      已有数据全是 dev_mock / unavailable，不变。
--   4. 新增权限 system:shops:manage（系统所有者手动开店/绑商家），
--      普通管理员没有这个权限。
--   5. 不做分账、平台收付通、二级商户：第一版所有钱进同一个商户号。
--
-- 执行前请先备份：
--   powershell -NoProfile -ExecutionPolicy Bypass -File scripts\backup-db.ps1
--
-- 执行方式（在项目根目录；库名换成你自己的）：
--   mysql -u 用户名 -p 库名 < database/migrations/010_add_payment_attempts.sql
--
-- 可重复执行：建表 IF NOT EXISTS；CHECK 先查是否存在/是否已包含新值再加。
-- ============================================================================

-- ---------- 1. 支付尝试：out_trade_no → 订单 ----------
CREATE TABLE IF NOT EXISTS `payment_attempts` (
  `id` bigint NOT NULL AUTO_INCREMENT,
  `order_id` bigint NOT NULL,
  -- 微信侧商户订单号：订单ID + 支付尝试序号，同一订单重复支付会换一个新的
  `out_trade_no` varchar(40) NOT NULL,
  `amount_cents` int unsigned NOT NULL,
  `status` varchar(20) NOT NULL DEFAULT 'created',
  `channel` varchar(20) NOT NULL DEFAULT 'wechat',
  `prepay_id` varchar(80) NOT NULL DEFAULT '',
  `transaction_id` varchar(64) NOT NULL DEFAULT '',
  `created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `paid_at` datetime DEFAULT NULL,
  `updated_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uk_payment_attempts_out_trade_no` (`out_trade_no`),
  KEY `idx_payment_attempts_order` (`order_id`, `created_at`),
  KEY `idx_payment_attempts_status` (`status`, `created_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

SET @has_chk := (
  SELECT COUNT(*) FROM information_schema.TABLE_CONSTRAINTS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'payment_attempts'
    AND CONSTRAINT_NAME = 'chk_payment_attempts_status'
);
SET @ddl := IF(
  @has_chk = 0,
  'ALTER TABLE `payment_attempts` ADD CONSTRAINT `chk_payment_attempts_status` CHECK (`status` IN (''created'', ''paid'', ''closed'', ''failed''))',
  'DO 0'
);
PREPARE stmt FROM @ddl;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;

SET @has_chk := (
  SELECT COUNT(*) FROM information_schema.TABLE_CONSTRAINTS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'payment_attempts'
    AND CONSTRAINT_NAME = 'chk_payment_attempts_channel'
);
SET @ddl := IF(
  @has_chk = 0,
  'ALTER TABLE `payment_attempts` ADD CONSTRAINT `chk_payment_attempts_channel` CHECK (`channel` IN (''wechat'', ''dev_mock''))',
  'DO 0'
);
PREPARE stmt FROM @ddl;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;

-- ---------- 2. 退款渠道放宽到 dev_mock / unavailable / wechat ----------
-- 先看现有 CHECK 是否已经包含 wechat：没有就先删掉旧约束
SET @needs_drop := (
  SELECT COUNT(*) FROM information_schema.CHECK_CONSTRAINTS
  WHERE CONSTRAINT_SCHEMA = DATABASE()
    AND CONSTRAINT_NAME = 'chk_refund_requests_channel'
    AND CHECK_CLAUSE NOT LIKE '%wechat%'
);
SET @ddl := IF(
  @needs_drop > 0,
  'ALTER TABLE `refund_requests` DROP CHECK `chk_refund_requests_channel`',
  'DO 0'
);
PREPARE stmt FROM @ddl;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;

SET @has_chk := (
  SELECT COUNT(*) FROM information_schema.TABLE_CONSTRAINTS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'refund_requests'
    AND CONSTRAINT_NAME = 'chk_refund_requests_channel'
);
SET @ddl := IF(
  @has_chk = 0,
  'ALTER TABLE `refund_requests` ADD CONSTRAINT `chk_refund_requests_channel` CHECK (`channel` IN (''dev_mock'', ''unavailable'', ''wechat''))',
  'DO 0'
);
PREPARE stmt FROM @ddl;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;

-- ---------- 3. 系统所有者手动开店权限 ----------
INSERT IGNORE INTO `permissions` (`code`, `name`) VALUES
  ('system:shops:manage', '手动创建店铺并绑定商家（系统所有者）');

INSERT IGNORE INTO `role_permissions` (`role_code`, `permission_code`) VALUES
  ('super_admin', 'system:shops:manage');

-- ---------- 迁移后自检（可选，手动执行） ----------
-- SELECT status, COUNT(*) FROM payment_attempts GROUP BY status;
-- SELECT CHECK_CLAUSE FROM information_schema.CHECK_CONSTRAINTS WHERE CONSTRAINT_NAME = 'chk_refund_requests_channel';
-- SELECT role_code, permission_code FROM role_permissions WHERE permission_code = 'system:shops:manage';
