// 过期会话令牌定期清理任务（单机定时任务）。
//
// 目的：避免 auth_tokens 表中已过期的 SHA-256 Token 记录无限累积，
// 降低数据库存储膨胀与扫描开销（依赖迁移 013 的 idx_auth_tokens_expires_at 索引）。
//
// 对外暴露：
//   cleanupExpiredTokensBatch()     执行一轮分批清理
//   startTokenCleanupScanner()      启动定时器（幂等）
//   stopTokenCleanupScanner()       停止定时器

const pool = require('../db');
const { TOKEN_CLEANUP_INTERVAL_MS } = require('../config');

const BATCH_SIZE = 1000;
const MAX_BATCHES_PER_TICK = 10;

let tokenCleanupTimer = null;
let isCleaning = false;

async function cleanupExpiredTokensBatch() {
  if (isCleaning) {
    return 0;
  }

  isCleaning = true;
  let totalDeleted = 0;

  try {
    for (let i = 0; i < MAX_BATCHES_PER_TICK; i += 1) {
      const [result] = await pool.execute(
        'DELETE FROM auth_tokens WHERE expires_at <= NOW() LIMIT ' + BATCH_SIZE
      );
      const deleted = Number((result && result.affectedRows) || 0);
      totalDeleted += deleted;

      if (deleted < BATCH_SIZE) {
        break;
      }
    }

    if (totalDeleted > 0) {
      console.log('[会话清理] 本轮清理已过期令牌 ' + totalDeleted + ' 条');
    }

    return totalDeleted;
  } catch (error) {
    console.error('[会话清理] 执行失败:', (error && error.code) || 'unknown');
    return 0;
  } finally {
    isCleaning = false;
  }
}

function startTokenCleanupScanner() {
  if (tokenCleanupTimer) {
    return;
  }

  cleanupExpiredTokensBatch();

  tokenCleanupTimer = setInterval(() => {
    cleanupExpiredTokensBatch();
  }, TOKEN_CLEANUP_INTERVAL_MS);
  tokenCleanupTimer.unref();

  console.log(
    '过期令牌清理: 已启动（每 ' + Math.round(TOKEN_CLEANUP_INTERVAL_MS / 1000) + ' 秒清理一次）'
  );
}

function stopTokenCleanupScanner() {
  if (!tokenCleanupTimer) {
    return;
  }

  clearInterval(tokenCleanupTimer);
  tokenCleanupTimer = null;
  console.log('过期令牌清理: 定时器已停止');
}

module.exports = {
  cleanupExpiredTokensBatch,
  startTokenCleanupScanner,
  stopTokenCleanupScanner
};
