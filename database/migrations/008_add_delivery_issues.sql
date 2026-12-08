-- ============================================================================
-- 迁移 008：配送异常上报（骑手上报 + 管理端人工处理）
--
-- 本轮的边界（改代码前先读，第 21/22 轮踩过「以为会自动化」的坑）：
--   1. 配送异常**只是一条人工处理记录**：
--      不自动取消订单、不自动退款、不自动改派骑手、不自动修改配送状态、
--      不伪造顾客同意、也不阻止骑手按原订单规则继续履约。
--   2. 只有「当前订单分配的骑手」能在 rider_accepted / delivering 两种状态下上报。
--   3. 异常状态只有三种：open（待处理）→ processing（处理中）→ resolved（已完成）。
--      同一订单同一时间最多一条 open 或 processing；resolved 之后再有新情况
--      可以新建一条记录，历史记录全部保留。
--   4. 表里**不保存**顾客手机号与详细地址：需要看订单信息时按权限查 orders，
--      避免在异常表里复制一份敏感数据。
--   5. 权限码 order:issue:manage 走公开 RBAC 表，授予 admin 与 super_admin，
--      没有隐藏旁路；管理端的处理动作写审计日志。
--
-- 执行前请先备份：
--   powershell -NoProfile -ExecutionPolicy Bypass -File scripts\backup-db.ps1
--
-- 执行方式（在项目根目录；库名换成你自己的）：
--   mysql -u 用户名 -p 库名 < database/migrations/008_add_delivery_issues.sql
--
-- 可重复执行：建表用 CREATE TABLE IF NOT EXISTS，约束与权限都先查存在性再建，
-- 不改动任何历史订单、退款或骑手资料数据。
-- ============================================================================

CREATE TABLE IF NOT EXISTS `delivery_issues` (
  `id` bigint NOT NULL AUTO_INCREMENT,
  `order_id` bigint NOT NULL,
  `rider_user_id` bigint NOT NULL,
  `issue_type` varchar(30) NOT NULL,
  `description` varchar(500) NOT NULL DEFAULT '',
  `status` varchar(20) NOT NULL DEFAULT 'open',
  `admin_note` varchar(500) NOT NULL DEFAULT '',
  `processed_by` bigint DEFAULT NULL,
  `processed_at` datetime DEFAULT NULL,
  `resolved_by` bigint DEFAULT NULL,
  `resolved_at` datetime DEFAULT NULL,
  -- 生成列只用来做唯一约束：open/processing 时为 1，resolved 时为 NULL。
  -- MySQL 的唯一索引允许多个 NULL，于是「同一订单只能有一条未解决异常」成立，
  -- 而 resolved 记录可以无限多条，天然支持「处理完又出新情况再上报」。
  `active_flag` tinyint GENERATED ALWAYS AS (
    CASE WHEN `status` IN ('open', 'processing') THEN 1 ELSE NULL END
  ) STORED,
  `created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uk_delivery_issues_active_order` (`order_id`, `active_flag`),
  KEY `idx_delivery_issues_rider_created` (`rider_user_id`, `created_at`),
  KEY `idx_delivery_issues_status_created` (`status`, `created_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

-- ---------- 枚举约束：异常类型 ----------
SET @has_chk := (
  SELECT COUNT(*) FROM information_schema.TABLE_CONSTRAINTS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'delivery_issues'
    AND CONSTRAINT_NAME = 'chk_delivery_issues_type'
);
SET @ddl := IF(
  @has_chk = 0,
  'ALTER TABLE `delivery_issues` ADD CONSTRAINT `chk_delivery_issues_type` CHECK (`issue_type` IN (''merchant_not_ready'', ''customer_unreachable'', ''address_problem'', ''food_damaged'', ''other''))',
  'DO 0'
);
PREPARE stmt FROM @ddl;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;

-- ---------- 枚举约束：处理状态 ----------
SET @has_chk := (
  SELECT COUNT(*) FROM information_schema.TABLE_CONSTRAINTS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'delivery_issues'
    AND CONSTRAINT_NAME = 'chk_delivery_issues_status'
);
SET @ddl := IF(
  @has_chk = 0,
  'ALTER TABLE `delivery_issues` ADD CONSTRAINT `chk_delivery_issues_status` CHECK (`status` IN (''open'', ''processing'', ''resolved''))',
  'DO 0'
);
PREPARE stmt FROM @ddl;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;

-- ---------- 「其他异常」必须有说明（数据库层兜底，不只靠接口校验） ----------
SET @has_chk := (
  SELECT COUNT(*) FROM information_schema.TABLE_CONSTRAINTS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'delivery_issues'
    AND CONSTRAINT_NAME = 'chk_delivery_issues_other_description'
);
SET @ddl := IF(
  @has_chk = 0,
  'ALTER TABLE `delivery_issues` ADD CONSTRAINT `chk_delivery_issues_other_description` CHECK (`issue_type` <> ''other'' OR CHAR_LENGTH(`description`) > 0)',
  'DO 0'
);
PREPARE stmt FROM @ddl;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;

-- ---------- 配送异常管理权限（公开 RBAC，不新增隐藏权限） ----------
INSERT IGNORE INTO `permissions` (`code`, `name`) VALUES
  ('order:issue:manage', '配送异常处理与记录管理');

-- 普通管理员与系统所有者都能处理配送异常；重复执行不会产生重复授权
INSERT IGNORE INTO `role_permissions` (`role_code`, `permission_code`) VALUES
  ('admin', 'order:issue:manage'),
  ('super_admin', 'order:issue:manage');

-- ---------- 迁移后自检（可选，手动执行） ----------
-- SELECT issue_type, status, COUNT(*) FROM delivery_issues GROUP BY issue_type, status;
-- SELECT role_code, permission_code FROM role_permissions WHERE permission_code = 'order:issue:manage';
