-- ============================================================================
-- 迁移 006：店铺费用规则 + 订单金额拆分与账务快照
--
-- 口径（与 server/services/pricing.js 保持一致，改这里前先读那边）：
--   商品金额 goods_amount  = Σ（商品快照单价 × 数量）
--   包装费   packaging_fee = 店铺配置，每单固定（商家可改）
--   配送费   delivery_fee  = 平台配置，每单固定（首版归平台）
--   顾客实付 payable       = 商品金额 + 包装费 + 配送费 → 仍写 orders.total_cents
--   平台服务费 platform_fee = 商品金额 × commission_rate_bp / 10000，四舍五入到分
--                            抽佣基数只有商品金额，不含包装费与配送费
--   商家应结 merchant_income = 商品金额 + 包装费 − 平台服务费
--   骑手配送费 rider_fee   = 平台配置，每单固定；首版由平台承担，不从商家应结里扣
--                            配送费（顾客付）≠ 骑手配送费（给骑手的单费），两者分开记录
--
-- 设计要点：
--   1. 不给 orders 新增同义的 payable 字段：顾客实付继续用已有的 total_cents。
--   2. 历史订单零改动风险：新增列默认 0，再把 goods_amount / merchant_income
--      回填成原来的 total_cents，费用标记为 legacy_v0，总额与状态都不动。
--   3. 不根据商品现价反算历史订单。
--   4. 全部金额是非负整数「分」，抽佣用整数基点（10000 = 100%）。
--
-- 执行前请先备份：
--   powershell -NoProfile -ExecutionPolicy Bypass -File scripts\backup-db.ps1
--
-- 执行方式（在项目根目录；库名换成你自己的）：
--   mysql -u 用户名 -p 库名 < database/migrations/006_add_order_amounts.sql
--
-- 可重复执行：加字段 / 加约束前都查 information_schema；回填只命中 legacy_v0 行。
-- ============================================================================

-- ---------- 1. shops：店铺费用规则 ----------
SET @has_col := (
  SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'shops' AND COLUMN_NAME = 'packaging_fee_cents'
);
SET @ddl := IF(
  @has_col = 0,
  'ALTER TABLE `shops` ADD COLUMN `packaging_fee_cents` int unsigned NOT NULL DEFAULT ''0'' AFTER `close_time`',
  'DO 0'
);
PREPARE stmt FROM @ddl;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;

SET @has_col := (
  SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'shops' AND COLUMN_NAME = 'delivery_fee_cents'
);
SET @ddl := IF(
  @has_col = 0,
  'ALTER TABLE `shops` ADD COLUMN `delivery_fee_cents` int unsigned NOT NULL DEFAULT ''0'' AFTER `packaging_fee_cents`',
  'DO 0'
);
PREPARE stmt FROM @ddl;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;

SET @has_col := (
  SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'shops' AND COLUMN_NAME = 'commission_rate_bp'
);
SET @ddl := IF(
  @has_col = 0,
  'ALTER TABLE `shops` ADD COLUMN `commission_rate_bp` int unsigned NOT NULL DEFAULT ''0'' AFTER `delivery_fee_cents`',
  'DO 0'
);
PREPARE stmt FROM @ddl;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;

SET @has_col := (
  SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'shops' AND COLUMN_NAME = 'rider_fee_cents'
);
SET @ddl := IF(
  @has_col = 0,
  'ALTER TABLE `shops` ADD COLUMN `rider_fee_cents` int unsigned NOT NULL DEFAULT ''0'' AFTER `commission_rate_bp`',
  'DO 0'
);
PREPARE stmt FROM @ddl;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;

-- ---------- 2. orders：账务快照 ----------
SET @has_col := (
  SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'orders' AND COLUMN_NAME = 'goods_amount_cents'
);
SET @ddl := IF(
  @has_col = 0,
  'ALTER TABLE `orders` ADD COLUMN `goods_amount_cents` int unsigned NOT NULL DEFAULT ''0'' AFTER `total_cents`',
  'DO 0'
);
PREPARE stmt FROM @ddl;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;

SET @has_col := (
  SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'orders' AND COLUMN_NAME = 'packaging_fee_cents'
);
SET @ddl := IF(
  @has_col = 0,
  'ALTER TABLE `orders` ADD COLUMN `packaging_fee_cents` int unsigned NOT NULL DEFAULT ''0'' AFTER `goods_amount_cents`',
  'DO 0'
);
PREPARE stmt FROM @ddl;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;

SET @has_col := (
  SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'orders' AND COLUMN_NAME = 'delivery_fee_cents'
);
SET @ddl := IF(
  @has_col = 0,
  'ALTER TABLE `orders` ADD COLUMN `delivery_fee_cents` int unsigned NOT NULL DEFAULT ''0'' AFTER `packaging_fee_cents`',
  'DO 0'
);
PREPARE stmt FROM @ddl;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;

SET @has_col := (
  SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'orders' AND COLUMN_NAME = 'commission_rate_bp'
);
SET @ddl := IF(
  @has_col = 0,
  'ALTER TABLE `orders` ADD COLUMN `commission_rate_bp` int unsigned NOT NULL DEFAULT ''0'' AFTER `delivery_fee_cents`',
  'DO 0'
);
PREPARE stmt FROM @ddl;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;

SET @has_col := (
  SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'orders' AND COLUMN_NAME = 'platform_fee_cents'
);
SET @ddl := IF(
  @has_col = 0,
  'ALTER TABLE `orders` ADD COLUMN `platform_fee_cents` int unsigned NOT NULL DEFAULT ''0'' AFTER `commission_rate_bp`',
  'DO 0'
);
PREPARE stmt FROM @ddl;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;

SET @has_col := (
  SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'orders' AND COLUMN_NAME = 'merchant_income_cents'
);
SET @ddl := IF(
  @has_col = 0,
  'ALTER TABLE `orders` ADD COLUMN `merchant_income_cents` int unsigned NOT NULL DEFAULT ''0'' AFTER `platform_fee_cents`',
  'DO 0'
);
PREPARE stmt FROM @ddl;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;

SET @has_col := (
  SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'orders' AND COLUMN_NAME = 'rider_fee_cents'
);
SET @ddl := IF(
  @has_col = 0,
  'ALTER TABLE `orders` ADD COLUMN `rider_fee_cents` int unsigned NOT NULL DEFAULT ''0'' AFTER `merchant_income_cents`',
  'DO 0'
);
PREPARE stmt FROM @ddl;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;

SET @has_col := (
  SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'orders' AND COLUMN_NAME = 'fee_rule_version'
);
SET @ddl := IF(
  @has_col = 0,
  'ALTER TABLE `orders` ADD COLUMN `fee_rule_version` varchar(20) NOT NULL DEFAULT ''legacy_v0'' AFTER `rider_fee_cents`',
  'DO 0'
);
PREPARE stmt FROM @ddl;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;

SET @has_col := (
  SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'orders' AND COLUMN_NAME = 'discount_cents'
);
SET @ddl := IF(
  @has_col = 0,
  'ALTER TABLE `orders` ADD COLUMN `discount_cents` int unsigned NOT NULL DEFAULT ''0'' AFTER `delivery_fee_cents`',
  'DO 0'
);
PREPARE stmt FROM @ddl;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;

-- ---------- 3. 抽佣比例 CHECK 约束 ----------
SET @has_chk := (
  SELECT COUNT(*) FROM information_schema.TABLE_CONSTRAINTS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'shops'
    AND CONSTRAINT_NAME = 'chk_shops_commission_rate_bp'
);
SET @ddl := IF(
  @has_chk = 0,
  'ALTER TABLE `shops` ADD CONSTRAINT `chk_shops_commission_rate_bp` CHECK (`commission_rate_bp` <= 10000)',
  'DO 0'
);
PREPARE stmt FROM @ddl;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;

-- ---------- 4. 历史订单兼容（只动 legacy_v0，重复执行结果不变） ----------
-- 历史订单：商品金额 = 原订单总额，新增费用全 0，商家应结 = 原商品总额。
-- 原 total_cents / 状态 / 时间戳一律不动，也不根据商品现价反算。
UPDATE `orders`
SET
  `goods_amount_cents` = `total_cents`,
  `packaging_fee_cents` = 0,
  `delivery_fee_cents` = 0,
  `discount_cents` = 0,
  `commission_rate_bp` = 0,
  `platform_fee_cents` = 0,
  `merchant_income_cents` = `total_cents`,
  `rider_fee_cents` = 0,
  `fee_rule_version` = 'legacy_v0'
WHERE `fee_rule_version` = 'legacy_v0';

-- ---------- 5. 历史店铺：费用规则全部为 0，保持旧行为 ----------
UPDATE `shops`
SET `packaging_fee_cents` = 0, `delivery_fee_cents` = 0, `commission_rate_bp` = 0, `rider_fee_cents` = 0
WHERE `packaging_fee_cents` IS NULL OR `delivery_fee_cents` IS NULL
  OR `commission_rate_bp` IS NULL OR `rider_fee_cents` IS NULL;

-- ---------- 6. 平台费用规则管理权限（公开 RBAC，不新增隐藏权限） ----------
INSERT IGNORE INTO `permissions` (`code`, `name`) VALUES
  ('order:fee:manage', '平台费用规则管理（配送费/抽佣/骑手配送费）');

INSERT IGNORE INTO `role_permissions` (`role_code`, `permission_code`) VALUES
  ('admin', 'order:fee:manage'),
  ('super_admin', 'order:fee:manage');

-- ---------- 7. 迁移后自检（可选，手动执行） ----------
-- SELECT COUNT(*) FROM orders WHERE fee_rule_version = 'legacy_v0' AND merchant_income_cents <> total_cents;
-- SELECT id, name, packaging_fee_cents, delivery_fee_cents, commission_rate_bp, rider_fee_cents FROM shops;
