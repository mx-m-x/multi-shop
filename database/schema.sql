-- ============================================================================
-- multi_shop 数据库结构（仅表结构，不含任何业务数据）
--
-- 来源：由当前真实运行的 MySQL 数据库用 mysqldump --no-data 导出，
--       未手写、未凭记忆补全；字段、索引、默认值、字符集均与线上一致。
--       表使用 utf8mb4（与线上一致）。
--
-- 重新生成方式（改了表结构之后一定要重跑，别手工改这个文件）：
--   powershell -NoProfile -ExecutionPolicy Bypass -File scripts\export-schema.ps1
--
-- ⚠️ 重要：本文件每张表前都有 DROP TABLE IF EXISTS，会先删后建。
--    只能在【空数据库 / 新建的测试库】上执行，
--    绝对不要对已有真实数据的 multi_shop 执行，否则会清空表。
--
-- 用法（两步，目标库由你自己指定，文件里不写死库名）：
--   1) 先建空库（库名随意；只有全新机器上才叫 multi_shop）：
--        CREATE DATABASE multi_shop DEFAULT CHARACTER SET utf8mb4;
--   2) 再导入（必须在命令里指定目标库名）：
--        mysql -u 用户名 -p multi_shop < database/schema.sql
--    注意：第 2 步会 DROP 后重建所有表，目标库里已有数据时绝不能执行；
--        想试跑请改用临时库名（如 multi_shop_schema_try）。
--
-- 说明：
--   1. 本文件只有 CREATE TABLE，没有 INSERT，不含用户、密码哈希、token、
--      微信 openid、订单等任何真实或测试数据。
--   2. 导入后数据库是空的，需要自己注册账号；管理员与历史商家/顾客登录
--      可用 server/init-accounts.js 创建（见根目录 README.md）。
--   3. 文件里没有 CREATE DATABASE / USE 语句，避免误导入到线上的
--      multi_shop 库。
--   4. 增量结构变更记录在 database/migrations/ 目录，本文件始终是「全量最新」。
-- ============================================================================

/*!40101 SET @OLD_CHARACTER_SET_CLIENT=@@CHARACTER_SET_CLIENT */;
/*!40101 SET @OLD_CHARACTER_SET_RESULTS=@@CHARACTER_SET_RESULTS */;
/*!40101 SET @OLD_COLLATION_CONNECTION=@@COLLATION_CONNECTION */;
/*!50503 SET NAMES utf8mb4 */;
/*!40103 SET @OLD_TIME_ZONE=@@TIME_ZONE */;
/*!40103 SET TIME_ZONE='+00:00' */;
/*!40014 SET @OLD_UNIQUE_CHECKS=@@UNIQUE_CHECKS, UNIQUE_CHECKS=0 */;
/*!40014 SET @OLD_FOREIGN_KEY_CHECKS=@@FOREIGN_KEY_CHECKS, FOREIGN_KEY_CHECKS=0 */;
/*!40101 SET @OLD_SQL_MODE=@@SQL_MODE, SQL_MODE='NO_AUTO_VALUE_ON_ZERO' */;
/*!40111 SET @OLD_SQL_NOTES=@@SQL_NOTES, SQL_NOTES=0 */;

--
-- Table structure for table `after_sales`
--

DROP TABLE IF EXISTS `after_sales`;
/*!40101 SET @saved_cs_client     = @@character_set_client */;
/*!50503 SET character_set_client = utf8mb4 */;
CREATE TABLE `after_sales` (
  `id` bigint NOT NULL AUTO_INCREMENT,
  `order_id` bigint NOT NULL,
  `type` varchar(20) NOT NULL DEFAULT 'cancel_full',
  `status` varchar(20) NOT NULL DEFAULT 'pending',
  `reason` varchar(255) NOT NULL,
  `merchant_note` varchar(255) NOT NULL DEFAULT '',
  `requested_by` bigint NOT NULL,
  `reviewed_by` bigint DEFAULT NULL,
  `refund_id` bigint DEFAULT NULL,
  `pending_flag` tinyint GENERATED ALWAYS AS ((case when (`status` = _utf8mb4'pending') then 1 else NULL end)) STORED,
  `created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `reviewed_at` datetime DEFAULT NULL,
  `updated_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uk_after_sales_pending_order` (`order_id`,`pending_flag`),
  KEY `idx_after_sales_order_created` (`order_id`,`created_at`),
  KEY `idx_after_sales_status_created` (`status`,`created_at`),
  KEY `idx_after_sales_requested_by` (`requested_by`,`created_at`),
  KEY `idx_after_sales_refund` (`refund_id`),
  CONSTRAINT `chk_after_sales_reason` CHECK ((char_length(`reason`) > 0)),
  CONSTRAINT `chk_after_sales_status` CHECK ((`status` in (_utf8mb4'pending',_utf8mb4'approved',_utf8mb4'rejected'))),
  CONSTRAINT `chk_after_sales_type` CHECK ((`type` = _utf8mb4'cancel_full'))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
/*!40101 SET character_set_client = @saved_cs_client */;

--
-- Table structure for table `audit_logs`
--

DROP TABLE IF EXISTS `audit_logs`;
/*!40101 SET @saved_cs_client     = @@character_set_client */;
/*!50503 SET character_set_client = utf8mb4 */;
CREATE TABLE `audit_logs` (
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
/*!40101 SET character_set_client = @saved_cs_client */;

--
-- Table structure for table `auth_tokens`
--

DROP TABLE IF EXISTS `auth_tokens`;
/*!40101 SET @saved_cs_client     = @@character_set_client */;
/*!50503 SET character_set_client = utf8mb4 */;
CREATE TABLE `auth_tokens` (
  `id` bigint NOT NULL AUTO_INCREMENT,
  `user_id` bigint NOT NULL,
  `token_hash` char(64) NOT NULL,
  `expires_at` datetime NOT NULL,
  `created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uk_auth_tokens_token_hash` (`token_hash`),
  KEY `idx_auth_tokens_user_id` (`user_id`),
  KEY `idx_auth_tokens_expires_at` (`expires_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
/*!40101 SET character_set_client = @saved_cs_client */;

--
-- Table structure for table `delivery_issues`
--

DROP TABLE IF EXISTS `delivery_issues`;
/*!40101 SET @saved_cs_client     = @@character_set_client */;
/*!50503 SET character_set_client = utf8mb4 */;
CREATE TABLE `delivery_issues` (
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
  `active_flag` tinyint GENERATED ALWAYS AS ((case when (`status` in (_utf8mb4'open',_utf8mb4'processing')) then 1 else NULL end)) STORED,
  `created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uk_delivery_issues_active_order` (`order_id`,`active_flag`),
  KEY `idx_delivery_issues_rider_created` (`rider_user_id`,`created_at`),
  KEY `idx_delivery_issues_status_created` (`status`,`created_at`),
  CONSTRAINT `chk_delivery_issues_other_description` CHECK (((`issue_type` <> _utf8mb4'other') or (char_length(`description`) > 0))),
  CONSTRAINT `chk_delivery_issues_status` CHECK ((`status` in (_utf8mb4'open',_utf8mb4'processing',_utf8mb4'resolved'))),
  CONSTRAINT `chk_delivery_issues_type` CHECK ((`issue_type` in (_utf8mb4'merchant_not_ready',_utf8mb4'customer_unreachable',_utf8mb4'address_problem',_utf8mb4'food_damaged',_utf8mb4'other')))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
/*!40101 SET character_set_client = @saved_cs_client */;

--
-- Table structure for table `merchants`
--

DROP TABLE IF EXISTS `merchants`;
/*!40101 SET @saved_cs_client     = @@character_set_client */;
/*!50503 SET character_set_client = utf8mb4 */;
CREATE TABLE `merchants` (
  `id` bigint NOT NULL AUTO_INCREMENT,
  `user_id` bigint NOT NULL,
  `name` varchar(100) NOT NULL,
  `status` varchar(20) NOT NULL,
  `reject_reason` varchar(255) NOT NULL DEFAULT '',
  `reviewed_by` bigint DEFAULT NULL,
  `reviewed_at` datetime DEFAULT NULL,
  `created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uk_merchants_user_id` (`user_id`),
  KEY `idx_merchants_status` (`status`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
/*!40101 SET character_set_client = @saved_cs_client */;

--
-- Table structure for table `order_items`
--

DROP TABLE IF EXISTS `order_items`;
/*!40101 SET @saved_cs_client     = @@character_set_client */;
/*!50503 SET character_set_client = utf8mb4 */;
CREATE TABLE `order_items` (
  `id` bigint NOT NULL AUTO_INCREMENT,
  `order_id` bigint NOT NULL,
  `product_id` bigint NOT NULL,
  `product_name` varchar(100) NOT NULL,
  `product_image_url` varchar(500) NOT NULL DEFAULT '',
  `unit_price_cents` int unsigned NOT NULL,
  `quantity` int unsigned NOT NULL,
  `subtotal_cents` int unsigned NOT NULL,
  PRIMARY KEY (`id`),
  KEY `idx_order_items_order_id` (`order_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
/*!40101 SET character_set_client = @saved_cs_client */;

--
-- Table structure for table `order_status_logs`
--

DROP TABLE IF EXISTS `order_status_logs`;
/*!40101 SET @saved_cs_client     = @@character_set_client */;
/*!50503 SET character_set_client = utf8mb4 */;
CREATE TABLE `order_status_logs` (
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
/*!40101 SET character_set_client = @saved_cs_client */;

--
-- Table structure for table `orders`
--

DROP TABLE IF EXISTS `orders`;
/*!40101 SET @saved_cs_client     = @@character_set_client */;
/*!50503 SET character_set_client = utf8mb4 */;
CREATE TABLE `orders` (
  `id` bigint NOT NULL AUTO_INCREMENT,
  `order_no` varchar(32) NOT NULL,
  `user_id` bigint NOT NULL,
  `shop_id` bigint NOT NULL,
  `shop_name` varchar(100) NOT NULL,
  `total_cents` int unsigned NOT NULL,
  `goods_amount_cents` int unsigned NOT NULL DEFAULT '0',
  `packaging_fee_cents` int unsigned NOT NULL DEFAULT '0',
  `delivery_fee_cents` int unsigned NOT NULL DEFAULT '0',
  `discount_cents` int unsigned NOT NULL DEFAULT '0',
  `commission_rate_bp` int unsigned NOT NULL DEFAULT '0',
  `platform_fee_cents` int unsigned NOT NULL DEFAULT '0',
  `merchant_income_cents` int unsigned NOT NULL DEFAULT '0',
  `rider_fee_cents` int unsigned NOT NULL DEFAULT '0',
  `fee_rule_version` varchar(20) NOT NULL DEFAULT 'legacy_v0',
  `status` varchar(30) NOT NULL DEFAULT 'pending_payment',
  `payment_expire_at` datetime DEFAULT NULL,
  `paid_at` datetime DEFAULT NULL,
  `accepted_at` datetime DEFAULT NULL,
  `ready_at` datetime DEFAULT NULL,
  `rider_id` bigint DEFAULT NULL,
  `rider_accepted_at` datetime DEFAULT NULL,
  `picked_up_at` datetime DEFAULT NULL,
  `delivered_at` datetime DEFAULT NULL,
  `completed_at` datetime DEFAULT NULL,
  `cancelled_at` datetime DEFAULT NULL,
  `cancel_reason` varchar(50) DEFAULT NULL,
  `receiver_name` varchar(50) NOT NULL,
  `receiver_phone` varchar(30) NOT NULL,
  `delivery_address` varchar(255) NOT NULL,
  `remark` varchar(500) NOT NULL DEFAULT '',
  `created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uk_orders_order_no` (`order_no`),
  KEY `idx_orders_user_id` (`user_id`),
  KEY `idx_orders_shop_id` (`shop_id`),
  KEY `idx_orders_rider_id` (`rider_id`),
  KEY `idx_orders_status` (`status`),
  KEY `idx_orders_status_payment_expire` (`status`,`payment_expire_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
/*!40101 SET character_set_client = @saved_cs_client */;

--
-- Table structure for table `payment_attempts`
--

DROP TABLE IF EXISTS `payment_attempts`;
/*!40101 SET @saved_cs_client     = @@character_set_client */;
/*!50503 SET character_set_client = utf8mb4 */;
CREATE TABLE `payment_attempts` (
  `id` bigint NOT NULL AUTO_INCREMENT,
  `order_id` bigint NOT NULL,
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
  KEY `idx_payment_attempts_order` (`order_id`,`created_at`),
  KEY `idx_payment_attempts_status` (`status`,`created_at`),
  CONSTRAINT `chk_payment_attempts_channel` CHECK ((`channel` in (_utf8mb4'wechat',_utf8mb4'dev_mock'))),
  CONSTRAINT `chk_payment_attempts_status` CHECK ((`status` in (_utf8mb4'created',_utf8mb4'paid',_utf8mb4'closed',_utf8mb4'failed',_utf8mb4'paid_after_cancel')))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
/*!40101 SET character_set_client = @saved_cs_client */;

--
-- Table structure for table `permissions`
--

DROP TABLE IF EXISTS `permissions`;
/*!40101 SET @saved_cs_client     = @@character_set_client */;
/*!50503 SET character_set_client = utf8mb4 */;
CREATE TABLE `permissions` (
  `code` varchar(100) NOT NULL,
  `name` varchar(100) NOT NULL,
  `created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (`code`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
/*!40101 SET character_set_client = @saved_cs_client */;

--
-- Table structure for table `products`
--

DROP TABLE IF EXISTS `products`;
/*!40101 SET @saved_cs_client     = @@character_set_client */;
/*!50503 SET character_set_client = utf8mb4 */;
CREATE TABLE `products` (
  `id` bigint NOT NULL AUTO_INCREMENT,
  `shop_id` bigint NOT NULL,
  `name` varchar(100) NOT NULL,
  `price_cents` int unsigned NOT NULL,
  `image_url` varchar(500) NOT NULL DEFAULT '',
  `description` varchar(500) NOT NULL DEFAULT '',
  `status` varchar(20) NOT NULL DEFAULT 'on_sale',
  `is_sold_out` tinyint NOT NULL DEFAULT '0',
  `created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  KEY `idx_products_shop_id` (`shop_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
/*!40101 SET character_set_client = @saved_cs_client */;

--
-- Table structure for table `refund_requests`
--

DROP TABLE IF EXISTS `refund_requests`;
/*!40101 SET @saved_cs_client     = @@character_set_client */;
/*!50503 SET character_set_client = utf8mb4 */;
CREATE TABLE `refund_requests` (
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
  UNIQUE KEY `uk_refund_order_full` (`order_id`,`refund_type`),
  KEY `idx_refund_requests_status` (`status`),
  KEY `idx_refund_requests_order` (`order_id`),
  CONSTRAINT `chk_refund_requests_channel` CHECK ((`channel` in (_utf8mb4'dev_mock',_utf8mb4'unavailable',_utf8mb4'wechat'))),
  CONSTRAINT `chk_refund_requests_status` CHECK ((`status` in (_utf8mb4'pending',_utf8mb4'success',_utf8mb4'failed'))),
  CONSTRAINT `chk_refund_requests_type` CHECK ((`refund_type` = _utf8mb4'full'))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
/*!40101 SET character_set_client = @saved_cs_client */;

--
-- Table structure for table `rider_profiles`
--

DROP TABLE IF EXISTS `rider_profiles`;
/*!40101 SET @saved_cs_client     = @@character_set_client */;
/*!50503 SET character_set_client = utf8mb4 */;
CREATE TABLE `rider_profiles` (
  `user_id` bigint NOT NULL,
  `status` varchar(20) NOT NULL DEFAULT 'pending',
  `max_active_orders` int unsigned NOT NULL DEFAULT '6',
  `phone` varchar(20) DEFAULT NULL,
  `display_name` varchar(50) DEFAULT NULL,
  `reject_reason` varchar(255) NOT NULL DEFAULT '',
  `reviewed_by` bigint DEFAULT NULL,
  `reviewed_at` datetime DEFAULT NULL,
  `applied_at` datetime DEFAULT NULL,
  `created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`user_id`),
  KEY `idx_rider_profiles_status` (`status`),
  CONSTRAINT `chk_rider_profiles_status` CHECK ((`status` in (_utf8mb4'pending',_utf8mb4'approved',_utf8mb4'rejected',_utf8mb4'suspended')))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
/*!40101 SET character_set_client = @saved_cs_client */;

--
-- Table structure for table `role_permissions`
--

DROP TABLE IF EXISTS `role_permissions`;
/*!40101 SET @saved_cs_client     = @@character_set_client */;
/*!50503 SET character_set_client = utf8mb4 */;
CREATE TABLE `role_permissions` (
  `role_code` varchar(50) NOT NULL,
  `permission_code` varchar(100) NOT NULL,
  PRIMARY KEY (`role_code`,`permission_code`),
  KEY `idx_role_permissions_permission` (`permission_code`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
/*!40101 SET character_set_client = @saved_cs_client */;

--
-- Table structure for table `roles`
--

DROP TABLE IF EXISTS `roles`;
/*!40101 SET @saved_cs_client     = @@character_set_client */;
/*!50503 SET character_set_client = utf8mb4 */;
CREATE TABLE `roles` (
  `code` varchar(50) NOT NULL,
  `name` varchar(50) NOT NULL,
  `created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (`code`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
/*!40101 SET character_set_client = @saved_cs_client */;

--
-- Table structure for table `shops`
--

DROP TABLE IF EXISTS `shops`;
/*!40101 SET @saved_cs_client     = @@character_set_client */;
/*!50503 SET character_set_client = utf8mb4 */;
CREATE TABLE `shops` (
  `id` bigint NOT NULL AUTO_INCREMENT,
  `NAME` varchar(100) NOT NULL,
  `logo_url` varchar(500) DEFAULT '',
  `address` varchar(255) DEFAULT '',
  `phone` varchar(30) DEFAULT '',
  `STATUS` varchar(20) NOT NULL DEFAULT 'pending',
  `open_time` time DEFAULT NULL,
  `close_time` time DEFAULT NULL,
  `packaging_fee_cents` int unsigned NOT NULL DEFAULT '0',
  `delivery_fee_cents` int unsigned NOT NULL DEFAULT '0',
  `commission_rate_bp` int unsigned NOT NULL DEFAULT '0',
  `rider_fee_cents` int unsigned NOT NULL DEFAULT '0',
  `owner_user_id` bigint DEFAULT NULL,
  `merchant_id` bigint NOT NULL,
  `created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  KEY `idx_shops_merchant_id` (`merchant_id`),
  CONSTRAINT `chk_shops_business_hours` CHECK ((((`open_time` is null) and (`close_time` is null)) or ((`open_time` is not null) and (`close_time` is not null) and (`open_time` <> `close_time`)))),
  CONSTRAINT `chk_shops_commission_rate_bp` CHECK ((`commission_rate_bp` <= 10000))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
/*!40101 SET character_set_client = @saved_cs_client */;

--
-- Table structure for table `user_roles`
--

DROP TABLE IF EXISTS `user_roles`;
/*!40101 SET @saved_cs_client     = @@character_set_client */;
/*!50503 SET character_set_client = utf8mb4 */;
CREATE TABLE `user_roles` (
  `user_id` bigint NOT NULL,
  `role_code` varchar(50) NOT NULL,
  PRIMARY KEY (`user_id`,`role_code`),
  KEY `idx_user_roles_role_code` (`role_code`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
/*!40101 SET character_set_client = @saved_cs_client */;

--
-- Table structure for table `users`
--

DROP TABLE IF EXISTS `users`;
/*!40101 SET @saved_cs_client     = @@character_set_client */;
/*!50503 SET character_set_client = utf8mb4 */;
CREATE TABLE `users` (
  `id` bigint NOT NULL AUTO_INCREMENT,
  `nickname` varchar(50) NOT NULL,
  `username` varchar(50) DEFAULT NULL,
  `password_hash` varchar(255) DEFAULT NULL,
  `role` varchar(20) NOT NULL,
  `is_admin` tinyint NOT NULL DEFAULT '0',
  `status` varchar(20) NOT NULL DEFAULT 'active',
  `wechat_openid` varchar(64) DEFAULT NULL,
  `wechat_bound_at` datetime DEFAULT NULL,
  `phone` varchar(30) DEFAULT NULL,
  `created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uk_users_username` (`username`),
  UNIQUE KEY `uk_users_wechat_openid` (`wechat_openid`),
  UNIQUE KEY `uk_users_phone` (`phone`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
/*!40101 SET character_set_client = @saved_cs_client */;

--
-- Dumping routines for database 'multi_shop'
--
/*!40103 SET TIME_ZONE=@OLD_TIME_ZONE */;

/*!40101 SET SQL_MODE=@OLD_SQL_MODE */;
/*!40014 SET FOREIGN_KEY_CHECKS=@OLD_FOREIGN_KEY_CHECKS */;
/*!40014 SET UNIQUE_CHECKS=@OLD_UNIQUE_CHECKS */;
/*!40101 SET CHARACTER_SET_CLIENT=@OLD_CHARACTER_SET_CLIENT */;
/*!40101 SET CHARACTER_SET_RESULTS=@OLD_CHARACTER_SET_RESULTS */;
/*!40101 SET COLLATION_CONNECTION=@OLD_COLLATION_CONNECTION */;
/*!40111 SET SQL_NOTES=@OLD_SQL_NOTES */;
