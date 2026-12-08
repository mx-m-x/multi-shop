-- ============================================================================
-- 迁移 005：骑手申请审核与接单资格管理
--
-- 设计要点（改本文件前先读）：
--   1. 骑手资格统一为四种状态，全部落在 rider_profiles.status 上：
--        pending   已申请，待审核
--        approved  审核通过，可以抢新订单
--        rejected  审核驳回，可修改后重新申请
--        suspended 暂停接单，不能抢新订单，但仍需完成已接配送
--      没有新增「审核状态」字段，避免出现 status 与 review_status 两份真相。
--   2. status 的默认值从 'active' 改成 'pending'：
--      任何意外插入都只能得到「待审核」，不可能凭空获得接单资格。
--   3. 历史数据迁移：active → approved、disabled → suspended。
--      这一步保证升级后原来能接单的骑手不会集体失效；
--      disabled 原本就接不了单，语义上等价于 suspended。
--   4. 申请信息只收手机号 + 可选称呼，不收身份证、银行卡等敏感信息。
--      手机号在库里是明文（本人要能看到），但接口一律脱敏输出、审计日志也不写完整值。
--   5. 权限码 rider:manage 走公开 RBAC 表（role_permissions），
--      授予 admin 与 super_admin，不存在隐藏的旁路判断。
--   6. 本轮不做骑手等级、钱包、提现、定位轨迹，也不改任何订单状态字段。
--
-- 执行前请先备份：
--   powershell -NoProfile -ExecutionPolicy Bypass -File scripts\backup-db.ps1
--
-- 执行方式（在项目根目录；库名换成你自己的）：
--   mysql -u 用户名 -p 库名 < database/migrations/005_add_rider_review.sql
--
-- 可重复执行：加字段 / 加约束前都查 information_schema；
-- 状态迁移与回填只命中旧值或 NULL，重复执行不会再次改动已迁移的数据。
-- ============================================================================

-- ---------- 1. rider_profiles 申请与审核字段 ----------
SET @has_col := (
  SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'rider_profiles' AND COLUMN_NAME = 'phone'
);
SET @ddl := IF(
  @has_col = 0,
  'ALTER TABLE `rider_profiles` ADD COLUMN `phone` varchar(20) DEFAULT NULL AFTER `max_active_orders`',
  'DO 0'
);
PREPARE stmt FROM @ddl;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;

SET @has_col := (
  SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'rider_profiles' AND COLUMN_NAME = 'display_name'
);
SET @ddl := IF(
  @has_col = 0,
  'ALTER TABLE `rider_profiles` ADD COLUMN `display_name` varchar(50) DEFAULT NULL AFTER `phone`',
  'DO 0'
);
PREPARE stmt FROM @ddl;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;

SET @has_col := (
  SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'rider_profiles' AND COLUMN_NAME = 'reject_reason'
);
SET @ddl := IF(
  @has_col = 0,
  'ALTER TABLE `rider_profiles` ADD COLUMN `reject_reason` varchar(255) NOT NULL DEFAULT '''' AFTER `display_name`',
  'DO 0'
);
PREPARE stmt FROM @ddl;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;

SET @has_col := (
  SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'rider_profiles' AND COLUMN_NAME = 'reviewed_by'
);
SET @ddl := IF(
  @has_col = 0,
  'ALTER TABLE `rider_profiles` ADD COLUMN `reviewed_by` bigint DEFAULT NULL AFTER `reject_reason`',
  'DO 0'
);
PREPARE stmt FROM @ddl;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;

SET @has_col := (
  SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'rider_profiles' AND COLUMN_NAME = 'reviewed_at'
);
SET @ddl := IF(
  @has_col = 0,
  'ALTER TABLE `rider_profiles` ADD COLUMN `reviewed_at` datetime DEFAULT NULL AFTER `reviewed_by`',
  'DO 0'
);
PREPARE stmt FROM @ddl;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;

SET @has_col := (
  SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'rider_profiles' AND COLUMN_NAME = 'applied_at'
);
SET @ddl := IF(
  @has_col = 0,
  'ALTER TABLE `rider_profiles` ADD COLUMN `applied_at` datetime DEFAULT NULL AFTER `reviewed_at`',
  'DO 0'
);
PREPARE stmt FROM @ddl;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;

SET @has_col := (
  SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'rider_profiles' AND COLUMN_NAME = 'updated_at'
);
SET @ddl := IF(
  @has_col = 0,
  'ALTER TABLE `rider_profiles` ADD COLUMN `updated_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP AFTER `created_at`',
  'DO 0'
);
PREPARE stmt FROM @ddl;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;

-- ---------- 2. status 默认值改成 pending ----------
-- 注意：必须先做这一步再做状态迁移，顺序无关但语义要清楚——
-- 默认值只影响「往后的插入」，不会改动任何已存在行。
ALTER TABLE `rider_profiles`
  MODIFY COLUMN `status` varchar(20) NOT NULL DEFAULT 'pending';

-- ---------- 3. 历史状态迁移（只命中旧值，可重复执行） ----------
-- active   = 迁移前「已开通、能接单」 → approved
-- disabled = 迁移前「被后台停用」     → suspended
UPDATE `rider_profiles` SET `status` = 'approved' WHERE `status` = 'active';
UPDATE `rider_profiles` SET `status` = 'suspended' WHERE `status` = 'disabled';

-- 申请时间 / 审核时间回填：只补 NULL，不覆盖已有值
UPDATE `rider_profiles`
SET `applied_at` = `created_at`
WHERE `applied_at` IS NULL;

UPDATE `rider_profiles`
SET `reviewed_at` = `created_at`
WHERE `reviewed_at` IS NULL AND `status` IN ('approved', 'suspended');

-- ---------- 4. 状态取值 CHECK 约束 ----------
-- 放在状态迁移之后：否则旧值 active / disabled 会直接让约束加不上。
SET @has_chk := (
  SELECT COUNT(*) FROM information_schema.TABLE_CONSTRAINTS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'rider_profiles'
    AND CONSTRAINT_NAME = 'chk_rider_profiles_status'
);
SET @ddl := IF(
  @has_chk = 0,
  'ALTER TABLE `rider_profiles` ADD CONSTRAINT `chk_rider_profiles_status` CHECK (`status` IN (''pending'', ''approved'', ''rejected'', ''suspended''))',
  'DO 0'
);
PREPARE stmt FROM @ddl;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;

-- ---------- 5. 骑手管理权限（公开 RBAC，不新增隐藏权限） ----------
INSERT IGNORE INTO `permissions` (`code`, `name`) VALUES
  ('rider:manage', '骑手资格审核与管理');

-- 普通管理员与系统所有者都能审核骑手；重复执行不会产生重复授权
INSERT IGNORE INTO `role_permissions` (`role_code`, `permission_code`) VALUES
  ('admin', 'rider:manage'),
  ('super_admin', 'rider:manage');

-- ---------- 6. 迁移后自检（可选，手动执行看结果） ----------
-- SELECT status, COUNT(*) FROM rider_profiles GROUP BY status;
-- SELECT role_code, permission_code FROM role_permissions WHERE permission_code = 'rider:manage';
