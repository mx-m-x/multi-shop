-- ============================================================================
-- 迁移 002：RBAC 权限体系 + 审计日志 + 系统所有者账号支撑
--
-- 设计原则（改本文件前先读）：
--   1. 顾客 / 商家 / 骑手 仍然由 users、merchants、rider_profiles 表达，
--      不把 customer / merchant / rider / admin / super_admin 全塞进 users.role。
--      users.role 和 users.is_admin 只是历史兼容字段，**不再决定任何管理权限**。
--   2. 管理权限只由 user_roles → role_permissions 决定，超级管理员也一样：
--      库里没有它的角色记录，它就什么都做不了，没有任何 if username===... 的旁路。
--   3. 审计日志只追加：本迁移不提供、业务接口也不提供删除或修改它的入口。
--
-- 执行前请先备份：
--   powershell -NoProfile -ExecutionPolicy Bypass -File scripts\backup-db.ps1
--
-- 执行方式（在项目根目录；库名换成你自己的）：
--   mysql -u 用户名 -p 库名 < database/migrations/002_add_rbac_and_audit.sql
--
-- 幂等性：建表用 CREATE TABLE IF NOT EXISTS，角色/权限/授权用 INSERT IGNORE，
-- 重复执行不会产生重复数据，也不会覆盖你后来手工调整过的授权关系。
-- ============================================================================

-- ---------- 角色 ----------
CREATE TABLE IF NOT EXISTS `roles` (
  `code` varchar(50) NOT NULL,
  `name` varchar(50) NOT NULL,
  `created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (`code`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

-- ---------- 许可 ----------
CREATE TABLE IF NOT EXISTS `permissions` (
  `code` varchar(100) NOT NULL,
  `name` varchar(100) NOT NULL,
  `created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (`code`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

-- ---------- 角色 → 许可 ----------
CREATE TABLE IF NOT EXISTS `role_permissions` (
  `role_code` varchar(50) NOT NULL,
  `permission_code` varchar(100) NOT NULL,
  PRIMARY KEY (`role_code`, `permission_code`),
  KEY `idx_role_permissions_permission` (`permission_code`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

-- ---------- 用户 → 角色 ----------
CREATE TABLE IF NOT EXISTS `user_roles` (
  `user_id` bigint NOT NULL,
  `role_code` varchar(50) NOT NULL,
  PRIMARY KEY (`user_id`, `role_code`),
  KEY `idx_user_roles_role_code` (`role_code`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

-- ---------- 审计日志（只追加） ----------
CREATE TABLE IF NOT EXISTS `audit_logs` (
  `id` bigint NOT NULL AUTO_INCREMENT,
  `actor_user_id` bigint NOT NULL,
  `action` varchar(100) NOT NULL,
  `target_type` varchar(50) DEFAULT NULL,
  `target_id` varchar(64) DEFAULT NULL,
  `reason` varchar(255) DEFAULT NULL,
  `ip` varchar(64) DEFAULT NULL,
  `user_agent` varchar(255) DEFAULT NULL,
  `detail_json` text,
  `created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  KEY `idx_audit_logs_actor_user_id` (`actor_user_id`),
  KEY `idx_audit_logs_action` (`action`),
  KEY `idx_audit_logs_created_at` (`created_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

-- ============================================================================
-- 初始化数据
-- ============================================================================

-- 角色：普通管理员 / 系统所有者
INSERT IGNORE INTO `roles` (`code`, `name`) VALUES
  ('admin', '普通管理员'),
  ('super_admin', '系统所有者');

-- 许可：全部管理动作都对应一个明确的权限码
INSERT IGNORE INTO `permissions` (`code`, `name`) VALUES
  ('merchant:review', '商家审核'),
  ('system:overview', '系统概览'),
  ('system:users:read', '用户查看'),
  ('system:users:manage', '用户管理'),
  ('system:admins:manage', '管理员管理'),
  ('system:orders:read', '订单查看（全站排查）'),
  ('system:audit:read', '审计日志查看');

-- 普通管理员：只有商家审核
INSERT IGNORE INTO `role_permissions` (`role_code`, `permission_code`) VALUES
  ('admin', 'merchant:review');

-- 系统所有者：拥有全部许可（逐条列出，方便审计「它到底能做什么」）
INSERT IGNORE INTO `role_permissions` (`role_code`, `permission_code`) VALUES
  ('super_admin', 'merchant:review'),
  ('super_admin', 'system:overview'),
  ('super_admin', 'system:users:read'),
  ('super_admin', 'system:users:manage'),
  ('super_admin', 'system:admins:manage'),
  ('super_admin', 'system:orders:read'),
  ('super_admin', 'system:audit:read');

-- 历史管理员迁移：原来 is_admin=1 的账号补一条 admin 角色。
-- 不删账号、不动 merchants / rider_profiles、不改变任何订单归属。
INSERT IGNORE INTO `user_roles` (`user_id`, `role_code`)
SELECT `id`, 'admin' FROM `users` WHERE `is_admin` = 1;
