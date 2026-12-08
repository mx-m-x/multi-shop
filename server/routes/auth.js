// 账号系统：注册、账号密码登录、查当前用户、退出登录。
// 这里只做身份认证；权限与资格判定在 middleware/rbac.js 与 middleware/rider.js。

const bcrypt = require('bcryptjs');

const { pool } = { pool: require('../db') };
const { normalizeText } = require('../lib/text');
const { clientIp } = require('../lib/client-ip');
const {
  BCRYPT_ROUNDS,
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
} = require('../services/session');
const { extractBearerToken, findTokenUser } = require('../middleware/auth');
const { loadUserAccess } = require('../middleware/rbac');
const {
  loginLimiter,
  registerLimiter,
  loginIpLimiter,
  loginUserLimiter,
  loginAdminUserLimiter
} = require('../middleware/rate-limiters');
const { findMerchantByUserId } = require('../middleware/merchant');
const { sendTooManyRequests } = require('../rate-limit');

// 是否管理员 / 超管账号：只用来选择更严的登录限流阈值，
// 不参与任何权限判定（权限仍然只由 RBAC 表决定）。
async function isPrivilegedAccount(executor, userId, isAdminMirror) {
  try {
    const [rows] = await executor.execute(
      "SELECT COUNT(*) AS n FROM user_roles WHERE user_id = ? AND role_code IN ('admin', 'super_admin')",
      [userId]
    );

    return Number(rows[0].n) > 0 || Boolean(isAdminMirror);
  } catch (error) {
    // 查不到就按普通账号处理（宁可放宽也不要因为查库失败把人锁在门外）
    return false;
  }
}

function register(app) {
app.post('/api/auth/register', async (req, res) => {
  const body = req.body || {};
  const username = normalizeUsername(body.username);
  const password = typeof body.password === 'string' ? body.password : '';

  // 同一 IP 的注册频率限制，防批量注册
  const registerState = registerLimiter.hit(clientIp(req));

  if (!registerState.allowed) {
    return sendTooManyRequests(res, registerState, '注册过于频繁，请稍后再试');
  }

  if (username === '') {
    return res.status(400).json({ code: 400, message: '用户名不能为空', data: null });
  }

  if (!USERNAME_PATTERN.test(username)) {
    return res.status(400).json({
      code: 400,
      message: '用户名需为 ' + USERNAME_MIN_LENGTH + '~' + USERNAME_MAX_LENGTH + ' 位英文字母、数字或下划线',
      data: null
    });
  }

  if (password.length < PASSWORD_MIN_LENGTH) {
    return res.status(400).json({
      code: 400,
      message: '密码长度不能少于 ' + PASSWORD_MIN_LENGTH + ' 位',
      data: null
    });
  }

  if (password.length > PASSWORD_MAX_LENGTH) {
    return res.status(400).json({
      code: 400,
      message: '密码长度不能超过 ' + PASSWORD_MAX_LENGTH + ' 位',
      data: null
    });
  }

  try {
    const passwordHash = await bcrypt.hash(password, BCRYPT_ROUNDS);

    let result;

    try {
      // 新注册用户固定为 customer，不自动获得商家或骑手身份
      [result] = await pool.execute(
        "INSERT INTO users (nickname, username, password_hash, role) VALUES (?, ?, ?, 'customer')",
        [username, username, passwordHash]
      );
    } catch (error) {
      if (error && error.code === 'ER_DUP_ENTRY') {
        return res.status(409).json({ code: 409, message: '该用户名已被注册', data: null });
      }

      throw error;
    }

    res.json({
      code: 0,
      message: '注册成功',
      data: { id: result.insertId, username, role: 'customer' }
    });
  } catch (error) {
    console.error(error);
    res.status(500).json({ code: 500, message: '服务器错误', data: null });
  }
});

app.post('/api/auth/login', async (req, res) => {
  const body = req.body || {};
  const username = normalizeUsername(body.username);
  const password = typeof body.password === 'string' ? body.password : '';

  if (username === '' || password === '') {
    return res.status(400).json({ code: 400, message: '用户名和密码不能为空', data: null });
  }

  // 登录限流三层桶（第 27 轮加固）：
  //   1) IP + 用户名：防单点爆破（原有）
  //   2) 单 IP 总失败：防同一台机器换用户名撞库
  //   3) 单用户名跨 IP 总失败：防分布式撞同一个账号
  // 管理员 / 超管账号使用更严的阈值（见 middleware/rate-limiters.js）
  const ip = clientIp(req);
  const loginKey = ip + '|' + username;

  const ipState = loginIpLimiter.check(ip);
  const userState = loginUserLimiter.check(username);
  const loginState = loginLimiter.check(loginKey);

  const blocked = [ipState, userState, loginState].find((state) => !state.allowed);

  if (blocked) {
    // 把等待秒数写进 message：小程序端只展示 message，写在这里用户才知道要等多久
    return sendTooManyRequests(
      res,
      blocked,
      '登录失败次数过多，请 ' + blocked.retryAfterSec + ' 秒后再试'
    );
  }

  // 命中任一桶就一起记一笔失败，避免只打一个桶被绕过
  function hitAll() {
    loginLimiter.hit(loginKey);
    loginIpLimiter.hit(ip);
    loginUserLimiter.hit(username);
  }

  function resetAll() {
    loginLimiter.reset(loginKey);
    loginUserLimiter.reset(username);
  }

  try {
    const [rows] = await pool.execute(
      'SELECT id, nickname, username, password_hash, role, is_admin, status, wechat_openid, phone FROM users WHERE username = ? LIMIT 1',
      [username]
    );

    const user = rows[0];

    // 管理类账号额外走更严的桶（阈值 1/3、窗口更长）
    const privileged = user ? await isPrivilegedAccount(pool, user.id, user.is_admin) : false;
    const adminState = privileged ? loginAdminUserLimiter.check(username) : { allowed: true };

    if (!adminState.allowed) {
      return sendTooManyRequests(
        res,
        adminState,
        '该账号登录失败次数过多，请 ' + adminState.retryAfterSec + ' 秒后再试'
      );
    }

    // 用户不存在、历史用户没有 username/password_hash、密码错误，统一同一个提示
    if (!user || !user.username || !user.password_hash) {
      hitAll();
      if (privileged) loginAdminUserLimiter.hit(username);
      return res.status(401).json({ code: 401, message: '用户名或密码错误', data: null });
    }

    const passwordMatched = await bcrypt.compare(password, user.password_hash);

    if (!passwordMatched) {
      hitAll();
      if (privileged) loginAdminUserLimiter.hit(username);
      return res.status(401).json({ code: 401, message: '用户名或密码错误', data: null });
    }

    // 密码正确但账号被禁用：给出明确原因，不签发 token
    if (user.status !== 'active') {
      resetAll();
      return res.status(403).json({ code: 403, message: '账号已被禁用，请联系管理员', data: null });
    }

    resetAll();
    if (privileged) loginAdminUserLimiter.reset(username);

    // 签发 token 的逻辑与微信登录共用（见 issueSessionToken）
    const session = await issueSessionToken(user.id);

    // 登录响应里直接带 roles / permissions：小程序登录后立刻能判断显示哪些入口，
    // 不必等下一次 /api/auth/me（少一次往返，也少一个「/me 失败就看不到入口」的坑）
    const access = await loadUserAccess(user.id);
    const loginMerchant = await findMerchantByUserId(user.id);

    res.json({
      code: 0,
      message: '登录成功',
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
    console.error(error);
    res.status(500).json({ code: 500, message: '服务器错误', data: null });
  }
});

app.get('/api/auth/me', async (req, res) => {
  const rawToken = extractBearerToken(req);

  if (!rawToken) {
    return res.status(401).json({ code: 401, message: '未登录或登录已过期', data: null });
  }

  try {
    const found = await findTokenUser(rawToken);

    if (!found) {
      return res.status(401).json({ code: 401, message: '未登录或登录已过期', data: null });
    }

    // 权限被回收后，这里返回的 roles / permissions 会立刻变少，
    // 前端入口随之隐藏；但接口能不能调，仍由 requirePermission 现场查库决定。
    const access = await loadUserAccess(found.user.id);
    // 是否已是「审核通过的商家」：小程序据此决定商家入口是隐藏、去申请、还是进商家中心。
    // 商家自助入驻开关关闭时，已审核通过的商家也必须能进自己的商家中心（第 27 轮修复项 1）。
    const merchant = await findMerchantByUserId(found.user.id);

    res.json({
      code: 0,
      message: '成功',
      data: Object.assign({}, found.user, {
        roles: access.roles,
        permissions: access.permissions,
        is_approved_merchant: Boolean(merchant && merchant.status === 'approved'),
        merchant_status: merchant ? merchant.status : null
      })
    });
  } catch (error) {
    console.error(error);
    res.status(500).json({ code: 500, message: '服务器错误', data: null });
  }
});

app.post('/api/auth/logout', async (req, res) => {
  const rawToken = extractBearerToken(req);

  if (!rawToken) {
    return res.status(401).json({ code: 401, message: '未登录或登录已过期', data: null });
  }

  try {
    const [result] = await pool.execute('DELETE FROM auth_tokens WHERE token_hash = ?', [
      hashToken(rawToken)
    ]);

    if (result.affectedRows === 0) {
      return res.status(401).json({ code: 401, message: '未登录或登录已过期', data: null });
    }

    res.json({ code: 0, message: '已退出登录', data: null });
  } catch (error) {
    console.error(error);
    res.status(500).json({ code: 500, message: '服务器错误', data: null });
  }
});

}

module.exports = { register };
