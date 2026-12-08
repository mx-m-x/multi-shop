// 微信登录与已有账号绑定。
// 只接受 code，不接受 openid / unionid；绑定到哪个账号由后端按 token 判断。
// 路径同时注册英文与中文别名，两者指向同一个处理函数。

const crypto = require('crypto');

const { pool } = { pool: require('../db') };
const { requireAuth } = require('../middleware/auth');
const { normalizeText } = require('../lib/text');
const { clientIp } = require('../lib/client-ip');
const {
  BCRYPT_ROUNDS,
  toSafeUser,
  toSafeAuthUser,
  issueSessionToken
} = require('../services/session');
const { codeToOpenid, WechatError } = require('../wechat');
const { loadUserAccess } = require('../middleware/rbac');
const { findMerchantByUserId } = require('../middleware/merchant');
const { WECHAT_APP_ID, WECHAT_APP_SECRET, WECHAT_ENABLED, WECHAT_TIMEOUT_MS } = require('../config');
const { wechatLoginLimiter, wechatBindLimiter } = require('../middleware/rate-limiters');
const { sendTooManyRequests } = require('../rate-limit');

const WECHAT_LOGIN_PATH = '/api/auth/wechat/login';

const WECHAT_LOGIN_PATH_CN =
  '/api/auth/' + encodeURIComponent('微信') + '/' + encodeURIComponent('登录');

const WECHAT_BIND_PATH = '/api/auth/wechat/bind';

const WECHAT_BIND_PATH_CN =
  '/api/auth/' + encodeURIComponent('微信') + '/' + encodeURIComponent('bind');

const WECHAT_DISABLED_MESSAGE = '微信登录暂未开通，请使用账号密码登录';

function readWechatCodeBody(body) {
  const source = body && typeof body === 'object' ? body : {};

  for (const key of Object.keys(source)) {
    if (key !== 'code') {
      return { ok: false, message: '请求体只允许包含 code 字段' };
    }
  }

  const code = source.code;

  if (typeof code !== 'string' || code.trim() === '') {
    return { ok: false, message: '微信登录凭证（code）不能为空' };
  }

  // wx.login 的 code 只有几十个字符，超过这个长度一定是构造出来的
  if (code.trim().length > 512) {
    return { ok: false, message: '微信登录凭证（code）不合法' };
  }

  return { ok: true, code: code.trim() };
}

function sendWechatFailure(res, error, context) {
  if (error instanceof WechatError && error.errcode !== undefined && error.errcode !== null) {
    console.error('[微信接口错误] ' + context + ' errcode=' + error.errcode);
  } else {
    const kind = error && error.kind ? error.kind : 'unknown';
    console.error('[微信接口异常] ' + context + ' kind=' + kind);
  }

  if (error instanceof WechatError) {
    if (error.kind === 'config') {
      return res.status(503).json({ code: 503, message: WECHAT_DISABLED_MESSAGE, data: null });
    }

    if (error.invalidCode) {
      return res
        .status(400)
        .json({ code: 400, message: '微信登录凭证无效或已过期，请重新发起微信登录', data: null });
    }

    if (error.errcode === 40226) {
      return res.status(403).json({ code: 403, message: '当前微信账号存在风险，暂时无法登录', data: null });
    }
  }

  return res.status(502).json({
    code: 502,
    message: '微信登录服务暂不可用，请稍后重试或改用账号密码登录',
    data: null
  });
}

function isDuplicateEntry(error) {
  return Boolean(error && (error.code === 'ER_DUP_ENTRY' || error.errno === 1062));
}

async function handleWechatLogin(req, res) {
  if (!WECHAT_ENABLED) {
    return res.status(503).json({ code: 503, message: WECHAT_DISABLED_MESSAGE, data: null });
  }

  const parsed = readWechatCodeBody(req.body);

  if (!parsed.ok) {
    return res.status(400).json({ code: 400, message: parsed.message, data: null });
  }

  // 每次尝试都要真的调一次微信接口，按 IP 计量，防止刷接口
  const limitKey = clientIp(req) + '|wechat-login';
  const limitState = wechatLoginLimiter.check(limitKey);

  if (!limitState.allowed) {
    return sendTooManyRequests(
      res,
      limitState,
      '微信登录尝试过于频繁，请 ' + limitState.retryAfterSec + ' 秒后再试'
    );
  }

  wechatLoginLimiter.hit(limitKey);

  let openid = '';

  try {
    const exchanged = await codeToOpenid(parsed.code, {
      appId: WECHAT_APP_ID,
      appSecret: WECHAT_APP_SECRET,
      timeoutMs: WECHAT_TIMEOUT_MS
    });

    openid = exchanged.openid;
  } catch (error) {
    // 网络失败 / code 无效都在这里收口，绝不让进程崩
    return sendWechatFailure(res, error, 'login');
  }

  let user = null;
  let created = false;

  try {
    const [boundRows] = await pool.execute(
      'SELECT id, nickname, username, role, is_admin, status, wechat_openid, phone FROM users WHERE wechat_openid = ? LIMIT 1',
      [openid]
    );

    user = boundRows[0] || null;

    if (user) {
      // 已绑定的账号被禁用：明确拒绝，不签发 token
      if (user.status !== 'active') {
        console.error('[微信登录] 账号已禁用 user=' + user.id);
        return res.status(403).json({ code: 403, message: '账号已被禁用，请联系管理员', data: null });
      }
    } else {
      // 首次登录：只创建普通顾客账号，不带管理员 / 商家审核 / 骑手资格
      created = true;
      const nickname = '微信用户' + String(Math.floor(1000 + Math.random() * 9000));

      try {
        const [inserted] = await pool.execute(
          'INSERT INTO users (nickname, username, password_hash, role, is_admin, status, wechat_openid, wechat_bound_at) ' +
            'VALUES (?, NULL, NULL, ?, 0, ?, ?, NOW())',
          [nickname, 'customer', 'active', openid]
        );

        user = {
          id: inserted.insertId,
          nickname,
          username: null,
          role: 'customer',
          is_admin: 0,
          status: 'active',
          wechat_openid: openid,
          phone: null
        };
      } catch (error) {
        // 同一微信并发首登：唯一索引挡住第二个请求，当作「已绑定」重查一次，
        // 既不抛错也不会建出第二个账号
        if (!isDuplicateEntry(error)) {
          throw error;
        }

        created = false;

        const [againRows] = await pool.execute(
          'SELECT id, nickname, username, role, is_admin, status, wechat_openid, phone FROM users WHERE wechat_openid = ? LIMIT 1',
          [openid]
        );

        user = againRows[0] || null;

        if (!user) {
          throw error;
        }

        if (user.status !== 'active') {
          return res.status(403).json({ code: 403, message: '账号已被禁用，请联系管理员', data: null });
        }
      }
    }

    // 走到这里用户一定存在；token 签发失败会抛错，绝不会返回「登录成功」
    const session = await issueSessionToken(user.id);

    // 日志只留排查必需信息：用户 id + 是否新建，不含 openid / code / token
    console.log('[微信登录] 成功 user=' + user.id + ' created=' + (created ? '1' : '0'));

    const access = await loadUserAccess(user.id);
    const loginMerchant = await findMerchantByUserId(user.id);

    return res.json({
      code: 0,
      message: created ? '微信登录成功，已为你创建顾客账号' : '微信登录成功',
      data: {
        token: session.rawToken,
        expires_at: session.expiresAt,
        user: Object.assign(toSafeAuthUser(user), {
          roles: access.roles,
          permissions: access.permissions,
          is_approved_merchant: Boolean(loginMerchant && loginMerchant.status === 'approved'),
          merchant_status: loginMerchant ? loginMerchant.status : null
        })
      }
    });
  } catch (error) {
    console.error('[微信登录] 数据库处理失败 user=' + (user && user.id ? user.id : 'unknown'));
    console.error(error);
    return res.status(500).json({ code: 500, message: '登录失败，请稍后重试', data: null });
  }
}

async function handleWechatBind(req, res) {
  if (!WECHAT_ENABLED) {
    return res.status(503).json({ code: 503, message: WECHAT_DISABLED_MESSAGE, data: null });
  }

  const parsed = readWechatCodeBody(req.body);

  if (!parsed.ok) {
    return res.status(400).json({ code: 400, message: parsed.message, data: null });
  }

  // 只认 token 解析出来的用户，前端传的 user_id 一概不看
  const userId = req.user && req.user.id;

  if (!userId) {
    return res.status(401).json({ code: 401, message: '未登录或登录已过期', data: null });
  }

  const limitKey = 'user:' + userId + '|wechat-bind';
  const limitState = wechatBindLimiter.check(limitKey);

  if (!limitState.allowed) {
    return sendTooManyRequests(
      res,
      limitState,
      '绑定尝试过于频繁，请 ' + limitState.retryAfterSec + ' 秒后再试'
    );
  }

  wechatBindLimiter.hit(limitKey);

  let openid = '';

  try {
    const exchanged = await codeToOpenid(parsed.code, {
      appId: WECHAT_APP_ID,
      appSecret: WECHAT_APP_SECRET,
      timeoutMs: WECHAT_TIMEOUT_MS
    });

    openid = exchanged.openid;
  } catch (error) {
    return sendWechatFailure(res, error, 'bind');
  }

  try {
    const [rows] = await pool.execute('SELECT id, wechat_openid FROM users WHERE id = ? LIMIT 1', [userId]);

    const current = rows[0];

    if (!current) {
      return res.status(401).json({ code: 401, message: '未登录或登录已过期', data: null });
    }

    // 已经绑的就是这个微信：幂等返回，不算失败
    if (current.wechat_openid === openid) {
      return res.json({ code: 0, message: '该微信已绑定当前账号', data: { wechat_bound: true } });
    }

    // 本轮不做换绑
    if (current.wechat_openid) {
      return res
        .status(409)
        .json({ code: 409, message: '当前账号已绑定其他微信，暂不支持换绑', data: null });
    }

    const [otherRows] = await pool.execute(
      'SELECT id FROM users WHERE wechat_openid = ? AND id <> ? LIMIT 1',
      [openid, userId]
    );

    if (otherRows.length > 0) {
      return res
        .status(409)
        .json({ code: 409, message: '该微信已绑定其他账号，请改用该账号登录', data: null });
    }

    // 只有当前账号还没绑定时才写入；并发抢绑会被唯一索引拦住，不会覆盖别人的绑定
    try {
      const [updated] = await pool.execute(
        'UPDATE users SET wechat_openid = ?, wechat_bound_at = NOW() ' +
          'WHERE id = ? AND (wechat_openid IS NULL OR wechat_openid = ?)',
        [openid, userId, openid]
      );

      if (updated.affectedRows === 0) {
        // 可能是并发下别人刚绑好同一个微信：重查一次，是同一个就当成功
        const [verifyRows] = await pool.execute('SELECT wechat_openid FROM users WHERE id = ? LIMIT 1', [
          userId
        ]);

        if (!verifyRows[0] || verifyRows[0].wechat_openid !== openid) {
          return res.status(409).json({ code: 409, message: '绑定失败，请刷新后重试', data: null });
        }
      }
    } catch (error) {
      if (isDuplicateEntry(error)) {
        return res
          .status(409)
          .json({ code: 409, message: '该微信已绑定其他账号，请改用该账号登录', data: null });
      }

      throw error;
    }

    console.log('[微信绑定] 成功 user=' + userId);

    return res.json({ code: 0, message: '微信绑定成功', data: { wechat_bound: true } });
  } catch (error) {
    console.error('[微信绑定] 数据库处理失败 user=' + userId);
    console.error(error);
    return res.status(500).json({ code: 500, message: '绑定失败，请稍后重试', data: null });
  }
}

function register(app) {
app.post(WECHAT_LOGIN_PATH, handleWechatLogin);

app.post(WECHAT_LOGIN_PATH_CN, handleWechatLogin);

app.post(WECHAT_BIND_PATH, requireAuth, handleWechatBind);

app.post(WECHAT_BIND_PATH_CN, requireAuth, handleWechatBind);

}

module.exports = { register };
