// 会话与账号字段：token 签发、安全用户字段投影、账号名/密码规则。库里只存 token 的 SHA-256。

const crypto = require('crypto');

const pool = require('../db');

const BCRYPT_ROUNDS = 12; // bcrypt 成本因子，>=10

const TOKEN_TTL_MS = 7 * 24 * 60 * 60 * 1000; // token 有效期 7 天

const USERNAME_MIN_LENGTH = 3;

const USERNAME_MAX_LENGTH = 20;

const PASSWORD_MIN_LENGTH = 8;

const PASSWORD_MAX_LENGTH = 72;

const USERNAME_PATTERN = /^[a-z0-9_]{3,20}$/;

function toSafeUser(row) {
  return {
    id: row.id,
    username: row.username,
    nickname: row.nickname,
    role: row.role,
    is_admin: row.is_admin ? 1 : 0
  };
}

function toSafeAuthUser(row) {
  return Object.assign(toSafeUser(row), {
    wechat_bound: Boolean(row && row.wechat_openid),
    // 本人手机号：只在本人登录态里返回（个人资料页要用它回显与修改），
    // 不出现在任何他人可见的接口里，也不写日志。
    phone: (row && row.phone) || ''
  });
}

async function issueSessionToken(userId) {
  // 顺手清掉该用户已经过期的 token，避免表里堆过期记录
  await pool.execute('DELETE FROM auth_tokens WHERE user_id = ? AND expires_at <= NOW()', [userId]);

  // 原始 token 只在签发时返回一次，库里只存哈希
  const rawToken = crypto.randomBytes(32).toString('hex');
  const tokenHash = hashToken(rawToken);
  const expiresAt = new Date(Date.now() + TOKEN_TTL_MS);

  await pool.execute('INSERT INTO auth_tokens (user_id, token_hash, expires_at) VALUES (?, ?, ?)', [
    userId,
    tokenHash,
    expiresAt
  ]);

  return { rawToken, expiresAt };
}

function normalizeUsername(value) {
  return typeof value === 'string' ? value.trim().toLowerCase() : '';
}

function hashToken(rawToken) {
  return crypto.createHash('sha256').update(rawToken, 'utf8').digest('hex');
}

module.exports = {
  BCRYPT_ROUNDS,
  TOKEN_TTL_MS,
  USERNAME_MIN_LENGTH,
  USERNAME_MAX_LENGTH,
  PASSWORD_MIN_LENGTH,
  PASSWORD_MAX_LENGTH,
  USERNAME_PATTERN,
  normalizeUsername,
  toSafeUser,
  toSafeAuthUser,
  issueSessionToken,
  hashToken
};
