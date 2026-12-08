-- ============================================================================
-- 迁移 009：商家接单后、骑手接单前的「顾客取消申请 + 商家审核」
--
-- 本轮边界（改代码前先读 README 第二十三章）：
--   1. 只覆盖 preparing（制作中）与 ready_for_pickup（待骑手接单）两种订单状态。
--      pending_payment 继续走普通取消；paid_pending_accept 继续走「已支付未接单直接取消」；
--      rider_accepted 及以后一律 409，留给后续售后阶段。
--   2. 「审核中」**不是订单新状态**：orders.status 仍然是 preparing / ready_for_pickup，
--      只是多了一条 pending 的售后申请。所以 orders 的状态机不需要新增中间态。
--   3. 唯一新增的状态迁移是「preparing → cancelled」「ready_for_pickup → cancelled」，
--      而且只能由「商家同意取消申请」触发，前端没有任何直接改状态的入口。
--   4. 同意后复用第 20 轮的全额退款闭环（refund_requests + 反向账务），
--      金额只取订单实付快照；同一订单仍只有一笔有效全额退款（已有唯一键兜底）。
--   5. 本轮不做部分退款、顾客撤回申请、管理员强制同意/强制退款。
--      type 字段先只允许 cancel_full，给后续部分退款留位置。
--
-- 执行前请先备份：
--   powershell -NoProfile -ExecutionPolicy Bypass -File scripts\backup-db.ps1
--
-- 执行方式（在项目根目录；库名换成你自己的）：
--   mysql -u 用户名 -p 库名 < database/migrations/009_add_after_sales.sql
--
-- 可重复执行：建表用 CREATE TABLE IF NOT EXISTS，约束先查 information_schema，
-- 不改动任何历史订单、退款或售后数据。
-- ============================================================================

CREATE TABLE IF NOT EXISTS `after_sales` (
  `id` bigint NOT NULL AUTO_INCREMENT,
  `order_id` bigint NOT NULL,
  -- 售后类型：首版只允许「取消整单并全额退款」，为后续部分退款预留位置
  `type` varchar(20) NOT NULL DEFAULT 'cancel_full',
  `status` varchar(20) NOT NULL DEFAULT 'pending',
  `reason` varchar(255) NOT NULL,
  `merchant_note` varchar(255) NOT NULL DEFAULT '',
  `requested_by` bigint NOT NULL,
  `reviewed_by` bigint DEFAULT NULL,
  `refund_id` bigint DEFAULT NULL,
  -- 生成列只服务唯一约束：pending 时为 1，其它状态为 NULL。
  -- MySQL 唯一索引允许多个 NULL，于是「同一订单同一时间最多一条待审核申请」成立，
  -- 而历史（已同意/已拒绝）记录可以无限保留。
  `pending_flag` tinyint GENERATED ALWAYS AS (
    CASE WHEN `status` = 'pending' THEN 1 ELSE NULL END
  ) STORED,
  `created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `reviewed_at` datetime DEFAULT NULL,
  `updated_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uk_after_sales_pending_order` (`order_id`, `pending_flag`),
  KEY `idx_after_sales_order_created` (`order_id`, `created_at`),
  KEY `idx_after_sales_status_created` (`status`, `created_at`),
  KEY `idx_after_sales_requested_by` (`requested_by`, `created_at`),
  KEY `idx_after_sales_refund` (`refund_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

-- ---------- 枚举约束：售后类型 ----------
SET @has_chk := (
  SELECT COUNT(*) FROM information_schema.TABLE_CONSTRAINTS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'after_sales'
    AND CONSTRAINT_NAME = 'chk_after_sales_type'
);
SET @ddl := IF(
  @has_chk = 0,
  'ALTER TABLE `after_sales` ADD CONSTRAINT `chk_after_sales_type` CHECK (`type` IN (''cancel_full''))',
  'DO 0'
);
PREPARE stmt FROM @ddl;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;

-- ---------- 枚举约束：审核状态 ----------
SET @has_chk := (
  SELECT COUNT(*) FROM information_schema.TABLE_CONSTRAINTS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'after_sales'
    AND CONSTRAINT_NAME = 'chk_after_sales_status'
);
SET @ddl := IF(
  @has_chk = 0,
  'ALTER TABLE `after_sales` ADD CONSTRAINT `chk_after_sales_status` CHECK (`status` IN (''pending'', ''approved'', ''rejected''))',
  'DO 0'
);
PREPARE stmt FROM @ddl;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;

-- ---------- 申请原因必填（数据库层兜底，不只靠接口校验） ----------
SET @has_chk := (
  SELECT COUNT(*) FROM information_schema.TABLE_CONSTRAINTS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'after_sales'
    AND CONSTRAINT_NAME = 'chk_after_sales_reason'
);
SET @ddl := IF(
  @has_chk = 0,
  'ALTER TABLE `after_sales` ADD CONSTRAINT `chk_after_sales_reason` CHECK (CHAR_LENGTH(`reason`) > 0)',
  'DO 0'
);
PREPARE stmt FROM @ddl;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;

-- ---------- 迁移后自检（可选，手动执行） ----------
-- SELECT type, status, COUNT(*) FROM after_sales GROUP BY type, status;
-- SELECT COUNT(*) FROM after_sales WHERE status = 'pending' GROUP BY order_id HAVING COUNT(*) > 1;
