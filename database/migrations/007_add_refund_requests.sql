-- ============================================================================
-- 迁移 007：全额退款记录（商家接单前拒单 / 顾客已支付未接单取消）
--
-- 本轮边界（改代码前先读）：
--   1. 只处理 paid_pending_accept（已支付、商家还没接单）这一种场景：
--      顾客取消 或 商家拒单 → 订单转 cancelled + 写一条**全额**退款记录。
--   2. 未支付取消（pending_payment → cancelled，含超时自动取消）**不产生**退款记录。
--   3. 商家接单之后（preparing 及以后）本轮一律不能走这两个入口，留到售后阶段。
--   4. 只做全额退款：amount_cents 必须等于订单快照 orders.total_cents，
--      不接受前端传入金额，不做部分退款。
--   5. 退款记录里保存**反向账务快照**（顾客应退 / 商家应结冲回 / 平台服务费冲回 /
--      配送费冲回 / 骑手配送费冲回），原订单的费用快照一律不改写。
--   6. 本轮没有真实微信资金退款：退款渠道只有「开发模拟」与「未接入真实渠道」两种，
--      开发模拟成功也不代表真实到账，页面与日志必须标注「模拟退款」。
--
-- 设计要点：
--   - uk_refund_order_full (order_id, refund_type) 保证同一订单只有一笔全额退款记录，
--     重复取消 / 重复拒单 / 并发竞争都落到同一条记录上，不会重复退款。
--   - 状态只有 pending / success / failed；只有开发模拟渠道能把它推进到 success。
--
-- 执行前请先备份：
--   powershell -NoProfile -ExecutionPolicy Bypass -File scripts\backup-db.ps1
--
-- 执行方式（在项目根目录；库名换成你自己的）：
--   mysql -u 用户名 -p 库名 < database/migrations/007_add_refund_requests.sql
--
-- 可重复执行：建表用 CREATE TABLE IF NOT EXISTS；不改动任何历史订单数据。
-- ============================================================================

CREATE TABLE IF NOT EXISTS `refund_requests` (
  `id` bigint NOT NULL AUTO_INCREMENT,
  `refund_no` varchar(40) NOT NULL,
  `order_id` bigint NOT NULL,
  `refund_type` varchar(20) NOT NULL DEFAULT 'full',
  `amount_cents` int unsigned NOT NULL,
  `reason` varchar(255) NOT NULL DEFAULT '',
  `initiator_type` varchar(20) NOT NULL,
  `initiator_id` bigint DEFAULT NULL,
  `channel` varchar(20) NOT NULL DEFAULT 'unavailable',
  `status` varchar(20) NOT NULL DEFAULT 'pending',
  `fail_reason` varchar(255) NOT NULL DEFAULT '',
  `reversal_customer_cents` int unsigned NOT NULL DEFAULT '0',
  `reversal_merchant_income_cents` int unsigned NOT NULL DEFAULT '0',
  `reversal_platform_fee_cents` int unsigned NOT NULL DEFAULT '0',
  `reversal_delivery_fee_cents` int unsigned NOT NULL DEFAULT '0',
  `reversal_rider_fee_cents` int unsigned NOT NULL DEFAULT '0',
  `rider_fee_incurred` tinyint NOT NULL DEFAULT '0',
  `order_status_before` varchar(30) NOT NULL DEFAULT '',
  `created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  `finished_at` datetime DEFAULT NULL,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uk_refund_no` (`refund_no`),
  UNIQUE KEY `uk_refund_order_full` (`order_id`, `refund_type`),
  KEY `idx_refund_requests_status` (`status`),
  KEY `idx_refund_requests_order` (`order_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

-- 退款类型只允许全额；退款状态只允许三种；渠道只允许「开发模拟 / 未接入真实渠道」
SET @has_chk := (
  SELECT COUNT(*) FROM information_schema.TABLE_CONSTRAINTS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'refund_requests'
    AND CONSTRAINT_NAME = 'chk_refund_requests_type'
);
SET @ddl := IF(
  @has_chk = 0,
  'ALTER TABLE `refund_requests` ADD CONSTRAINT `chk_refund_requests_type` CHECK (`refund_type` = ''full'')',
  'DO 0'
);
PREPARE stmt FROM @ddl;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;

SET @has_chk := (
  SELECT COUNT(*) FROM information_schema.TABLE_CONSTRAINTS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'refund_requests'
    AND CONSTRAINT_NAME = 'chk_refund_requests_status'
);
SET @ddl := IF(
  @has_chk = 0,
  'ALTER TABLE `refund_requests` ADD CONSTRAINT `chk_refund_requests_status` CHECK (`status` IN (''pending'', ''success'', ''failed''))',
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
  'ALTER TABLE `refund_requests` ADD CONSTRAINT `chk_refund_requests_channel` CHECK (`channel` IN (''dev_mock'', ''unavailable''))',
  'DO 0'
);
PREPARE stmt FROM @ddl;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;

-- 本轮不新增权限码：
--   - 顾客取消用自己的登录态；
--   - 商家拒单复用商家资格（requireApprovedMerchant + 订单归属）；
--   - 管理员查看退款记录复用现有的 system:orders:read（订单排查），
--     不借用 rider:manage 或 order:fee:manage。
--
-- 本轮也不改动任何历史订单（包括 legacy_v0 的旧订单），退款记录只对新流程产生的订单生效。
