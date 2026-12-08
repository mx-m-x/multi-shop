// 数据库连接池：全项目唯一的 mysql2 连接池实例。
//
// 连接信息只从 server/config.js 读取（最终来自 server/.env），源码里没有任何密码。
// 需要事务的地方统一用 pool.getConnection() → beginTransaction() → commit/rollback → release。

const mysql = require('mysql2/promise');
const { DB } = require('./config');

const pool = mysql.createPool({
  host: DB.host,
  port: DB.port,
  user: DB.user,
  password: DB.password,
  database: DB.database,
  waitForConnections: true,
  connectionLimit: 10
});

module.exports = pool;
