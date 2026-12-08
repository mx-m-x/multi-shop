-- ============================================================================
-- 迁移 012：支付尝试状态增加 paid_after_cancel（超时取消后支付成功的兜底）
--
-- 背景（第 27 轮修复项 2：支付超时竞态）：
--   本地 payment_expire_at 到期会先自动取消订单，但极端情况下微信侧仍在扣款成功。
--   这类通知必须：不改订单状态（已取消就是已取消）、标记支付尝试为 paid_after_cancel、
--   自动创建一笔全额退款走原路退回，并向微信返回成功停止重试。
--   为此 payment_attempts.status 需要多一个状态值。
--
-- 执行方式（在项目根目录；库名换成你自己的）：
--   mysql -u 用户名 -p 库名 < database/migrations/012_payment_attempt_paid_after_cancel.sql
--
-- 可重复执行：先看现有 CHECK 是否已包含新值，包含就跳过。
-- ============================================================================

SET @needs_drop := (
  SELECT COUNT(*) FROM information_schema.CHECK_CONSTRAINTS
  WHERE CONSTRAINT_SCHEMA = DATABASE()
    AND CONSTRAINT_NAME = 'chk_payment_attempts_status'
    AND CHECK_CLAUSE NOT LIKE '%paid_after_cancel%'
);
SET @ddl := IF(
  @needs_drop > 0,
  'ALTER TABLE `payment_attempts` DROP CHECK `chk_payment_attempts_status`',
  'DO 0'
);
PREPARE stmt FROM @ddl;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;

SET @has_chk := (
  SELECT COUNT(*) FROM information_schema.TABLE_CONSTRAINTS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'payment_attempts'
    AND CONSTRAINT_NAME = 'chk_payment_attempts_status'
);
SET @ddl := IF(
  @has_chk = 0,
  'ALTER TABLE `payment_attempts` ADD CONSTRAINT `chk_payment_attempts_status` CHECK (`status` IN (''created'', ''paid'', ''closed'', ''failed'', ''paid_after_cancel''))',
  'DO 0'
);
PREPARE stmt FROM @ddl;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;

-- ---------- 迁移后自检（可选） ----------
-- SELECT CHECK_CLAUSE FROM information_schema.CHECK_CONSTRAINTS WHERE CONSTRAINT_NAME = 'chk_payment_attempts_status';
