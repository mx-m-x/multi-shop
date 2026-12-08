-- ============================================================================
-- 迁移 004：店铺每日营业时间 + 商品售罄标记
--
-- 设计要点：
--   1. 营业时间允许为空（历史店铺默认不启用时间限制），
--      因此不会因为迁移导致所有店铺突然变成「休息中」。
--   2. 开始与结束必须同时有值或同时为空；且两者相等属于非法配置，
--      这些都用 CHECK 约束兜底，后端另有严格校验（中文提示）。
--   3. 商品售罄用独立的 is_sold_out，与上下架 status 互不影响：
--      off_sale = 下架（顾客端不展示）、is_sold_out = 1 = 仍展示但不可购买。
--   4. 本轮不引入库存数量，不扣减库存，只做「能不能卖」的判断。
--
-- 执行前请先备份：
--   powershell -NoProfile -ExecutionPolicy Bypass -File scripts\backup-db.ps1
--
-- 执行方式（在项目根目录；库名换成你自己的）：
--   mysql -u 用户名 -p 库名 < database/migrations/004_add_shop_hours_and_sold_out.sql
--
-- 可重复执行：加字段 / 加约束前都查 information_schema。
-- ============================================================================

-- ---------- 1. shops.open_time / shops.close_time ----------
SET @has_col := (
  SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'shops' AND COLUMN_NAME = 'open_time'
);
SET @ddl := IF(
  @has_col = 0,
  'ALTER TABLE `shops` ADD COLUMN `open_time` time DEFAULT NULL AFTER `STATUS`',
  'DO 0'
);
PREPARE stmt FROM @ddl;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;

SET @has_col := (
  SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'shops' AND COLUMN_NAME = 'close_time'
);
SET @ddl := IF(
  @has_col = 0,
  'ALTER TABLE `shops` ADD COLUMN `close_time` time DEFAULT NULL AFTER `open_time`',
  'DO 0'
);
PREPARE stmt FROM @ddl;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;

-- ---------- 2. 营业时间成对且不相等的 CHECK 约束 ----------
SET @has_chk := (
  SELECT COUNT(*) FROM information_schema.TABLE_CONSTRAINTS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'shops' AND CONSTRAINT_NAME = 'chk_shops_business_hours'
);
SET @ddl := IF(
  @has_chk = 0,
  'ALTER TABLE `shops` ADD CONSTRAINT `chk_shops_business_hours` CHECK ((`open_time` IS NULL AND `close_time` IS NULL) OR (`open_time` IS NOT NULL AND `close_time` IS NOT NULL AND `open_time` <> `close_time`))',
  'DO 0'
);
PREPARE stmt FROM @ddl;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;

-- ---------- 3. products.is_sold_out ----------
SET @has_col := (
  SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'products' AND COLUMN_NAME = 'is_sold_out'
);
SET @ddl := IF(
  @has_col = 0,
  'ALTER TABLE `products` ADD COLUMN `is_sold_out` tinyint NOT NULL DEFAULT ''0'' AFTER `status`',
  'DO 0'
);
PREPARE stmt FROM @ddl;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;

-- ---------- 4. 历史数据说明 ----------
-- 历史店铺：open_time / close_time 都是 NULL = 不启用时间限制，行为与迁移前一致；
-- 历史商品：is_sold_out 默认 0 = 正常销售。
-- 这里不执行任何 UPDATE，避免改动真实业务数据。
