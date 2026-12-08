// 登录态校验：从 Authorization: Bearer <token> 解析当前用户。只回答「你是谁」。

const pool = require('../db');
const { hashToken, toSafeAuthUser } = require('../services/session');

function extractBearerToken(req) {
  const header = req.headers && req.headers.authorization;

  if (typeof header !== 'string') {
    return null;
  }

  const matched = /^Bearer\s+(.+)$/i.exec(header.trim());

  return matched ? matched[1].trim() : null;
}

async function findTokenUser(rawToken) {
  const tokenHash = hashToken(rawToken);

  const [rows] = await pool.execute(
    'SELECT t.id AS token_id, t.expires_at, u.id, u.nickname, u.username, u.role, u.is_admin, u.status, ' +
      'u.wechat_openid, u.phone ' +
      'FROM auth_tokens t INNER JOIN users u ON u.id = t.user_id ' +
      'WHERE t.token_hash = ? LIMIT 1',
    [tokenHash]
  );

  const row = rows[0];

  if (!row) {
    return null;
  }

  // 账号被禁用后，之前签发的 token 立即失效，不用等它自然过期
  if (row.status !== 'active') {
    return null;
  }

  if (new Date(row.expires_at).getTime() <= Date.now()) {
    // 顺手清掉过期记录
    await pool.execute('DELETE FROM auth_tokens WHERE id = ?', [row.token_id]);
    return null;
  }

  return { user: toSafeAuthUser(row), tokenId: row.token_id };
}

async function requireAuth(req, res, next) {
  const rawToken = extractBearerToken(req);

  if (!rawToken) {
    return res.status(401).json({ code: 401, message: '未登录或登录已过期', data: null });
  }

  try {
    const found = await findTokenUser(rawToken);

    if (!found) {
      return res.status(401).json({ code: 401, message: '未登录或登录已过期', data: null });
    }

    req.user = found.user;
    req.tokenId = found.tokenId;
    next();
  } catch (error) {
    console.error(error);
    res.status(500).json({ code: 500, message: '服务器错误', data: null });
  }
}

module.exports = { extractBearerToken, findTokenUser, requireAuth };
