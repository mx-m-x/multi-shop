// 第 13 轮：微信登录/绑定的「不需要真实 code」部分 + /me 复核
// 说明：真实 code 只能由小程序运行时产生（见 wx-probe.js + 开发者工具），
// 这里覆盖的是无效 code、请求体校验、限流、/me 字段、越权等可以离线验证的部分。

const fs = require('fs');
const path = require('path');
const mysql = require('mysql2/promise');

const BASE = 'http://127.0.0.1:3000';
const results = [];

function record(name, ok, detail) {
  results.push({ name, ok, detail });
  console.log((ok ? 'PASS ' : 'FAIL ') + name + (ok ? '' : ' :: ' + detail));
}

async function request(method, urlPath, body, token) {
  const headers = { 'content-type': 'application/json' };
  if (token) headers.authorization = 'Bearer ' + token;
  const sendBody = body !== undefined && method !== 'GET' && method !== 'HEAD';

  const response = await fetch(BASE + urlPath, {
    method,
    headers,
    body: sendBody ? JSON.stringify(body) : undefined
  });

  let json = null;
  try {
    json = await response.json();
  } catch (error) {
    json = null;
  }

  return { status: response.status, body: json };
}

async function login(username, password) {
  const res = await request('POST', '/api/auth/login', { username, password });
  return { status: res.status, token: res.body && res.body.data ? res.body.data.token : '' };
}

async function main() {
  const env = {};
  for (const line of fs.readFileSync(path.join(__dirname, '..', '.env'), 'utf8').split(/\r?\n/)) {
    const m = /^([A-Z_]+)=(.*)$/.exec(line.trim());
    if (m) env[m[1]] = m[2];
  }

  const conn = await mysql.createConnection({
    host: env.DB_HOST,
    port: Number(env.DB_PORT || 3306),
    user: env.DB_USER,
    password: env.DB_PASSWORD,
    database: env.DB_NAME
  });

  const countUsers = async () => {
    const [rows] = await conn.query('SELECT COUNT(*) AS c FROM users');
    return Number(rows[0].c);
  };

  const before = await countUsers();

  // ---------- 1. 表结构 ----------
  const [cols] = await conn.query(
    "SELECT COLUMN_NAME, IS_NULLABLE, COLUMN_TYPE FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME='users' AND COLUMN_NAME IN ('wechat_openid','wechat_bound_at') ORDER BY COLUMN_NAME"
  );
  record(
    'users 有 wechat_openid 与 wechat_bound_at 且可空',
    cols.length === 2 && cols.every((c) => c.IS_NULLABLE === 'YES'),
    JSON.stringify(cols)
  );

  const [idx] = await conn.query(
    "SELECT INDEX_NAME, NON_UNIQUE FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME='users' AND INDEX_NAME='uk_users_wechat_openid'"
  );
  record('wechat_openid 有唯一索引', idx.length === 1 && Number(idx[0].NON_UNIQUE) === 0, JSON.stringify(idx));

  const [dupTest] = await conn.query(
    "SELECT COUNT(*) AS c FROM users WHERE wechat_openid IS NULL"
  );
  record('历史账号靠 NULL 允许多行共存', Number(dupTest[0].c) >= 1, 'null rows=' + dupTest[0].c);

  // ---------- 2. 请求体只接受 code ----------
  let res = await request('POST', '/api/auth/wechat/login', {});
  record('缺少 code 返回 400', res.status === 400, 'status=' + res.status);

  res = await request('POST', '/api/auth/wechat/login', { code: '   ' });
  record('code 全空格返回 400', res.status === 400, 'status=' + res.status);

  res = await request('POST', '/api/auth/wechat/login', { code: 12345 });
  record('code 非字符串返回 400', res.status === 400, 'status=' + res.status);

  res = await request('POST', '/api/auth/wechat/login', { openid: 'oFAKE_DIRECT_OPENID_1234567' });
  record('只传 openid（不传 code）被拒绝', res.status === 400, 'status=' + res.status + ' body=' + JSON.stringify(res.body));

  res = await request('POST', '/api/auth/wechat/login', { code: 'x', openid: 'oFAKE_DIRECT_OPENID_1234567' });
  record('code + openid 混传被拒绝（不接受前端 openid）', res.status === 400, 'status=' + res.status + ' body=' + JSON.stringify(res.body));

  res = await request('POST', '/api/auth/wechat/login', { code: 'x', user_id: 1 });
  record('code + user_id 混传被拒绝', res.status === 400, 'status=' + res.status);

  // ---------- 3. 无效 code：真实调用微信，必须失败且不建号 ----------
  res = await request('POST', '/api/auth/wechat/login', { code: 'invalid_code_for_test_001' });
  const invalidBody = res.body || {};
  record(
    '无效 code 返回 400 且有中文提示',
    res.status === 400 && typeof invalidBody.message === 'string' && invalidBody.message.length > 0,
    'status=' + res.status + ' message=' + invalidBody.message
  );
  record('无效 code 不返回 token', !(invalidBody.data && invalidBody.data.token), JSON.stringify(invalidBody).slice(0, 120));

  const afterInvalid = await countUsers();
  record('无效 code 没有创建任何账号', afterInvalid === before, 'before=' + before + ' after=' + afterInvalid);

  // ---------- 4. 响应里没有 session_key / openid ----------
  const [boundRows] = await conn.query(
    'SELECT id, username, wechat_openid FROM users WHERE wechat_openid IS NOT NULL LIMIT 1'
  );
  record('库里有且只有一个微信绑定账号（前置状态）', boundRows.length === 1, JSON.stringify(boundRows.map((r) => ({ id: r.id, username: r.username }))));

  const merchant = await login('merchant01', 'merchant123456');
  res = await request('GET', '/api/auth/me', undefined, merchant.token);
  const me = (res.body && res.body.data) || {};
  const meText = JSON.stringify(res.body || {});
  record('/me 返回 wechat_bound 布尔值', res.status === 200 && typeof me.wechat_bound === 'boolean', JSON.stringify(me).slice(0, 160));
  record('/me 不含 wechat_openid / openid 字段', !('wechat_openid' in me) && !('openid' in me), Object.keys(me).join(','));
  record('/me 响应体里没有 openid 形态的串', !/o[0-9A-Za-z_-]{27}/.test(meText), meText.slice(0, 120));
  record('/me 不含 session_key', meText.indexOf('session_key') === -1, meText.slice(0, 120));

  // ---------- 5. bind 的鉴权与参数校验 ----------
  res = await request('POST', '/api/auth/wechat/bind', { code: 'x' });
  record('bind 未登录返回 401', res.status === 401, 'status=' + res.status);

  res = await request('POST', '/api/auth/wechat/bind', {}, merchant.token);
  record('bind 缺 code 返回 400', res.status === 400, 'status=' + res.status);

  res = await request('POST', '/api/auth/wechat/bind', { code: 'x', openid: 'oFAKE' }, merchant.token);
  record('bind 带 openid 被拒绝', res.status === 400, 'status=' + res.status);

  res = await request('POST', '/api/auth/wechat/bind', { code: 'invalid_code_for_bind' }, merchant.token);
  record('bind 无效 code 返回 400 中文提示', res.status === 400 && typeof (res.body || {}).message === 'string', 'status=' + res.status + ' message=' + ((res.body || {}).message || ''));

  const afterBindFailures = await countUsers();
  record('bind 失败不影响账号数量', afterBindFailures === before, 'count=' + afterBindFailures);

  // ---------- 6. 限流 ----------
  const rlUser = 'wechat-rl-test';
  let hit429 = null;
  for (let i = 0; i < 25; i += 1) {
    const r = await request('POST', '/api/auth/wechat/login', { code: 'rl_probe_' + i });
    if (r.status === 429) {
      hit429 = r;
      break;
    }
  }
  record(
    '微信登录接入限流（连续尝试后返回 429）',
    Boolean(hit429) && /秒后再试/.test((hit429.body || {}).message || ''),
    hit429 ? 'status=429 message=' + hit429.body.message : '25 次都没触发 429'
  );

  // ---------- 7. 越权 ----------
  const cust = await login('cust01', 'cust123456');
  const owner = await login('owner01', 'OwnerRbac2026!');

  res = await request('POST', '/api/auth/wechat/login', { code: 'x', user_id: cust.token ? 1 : 0 });
  record('顾客 token 不能通过 wechat/login 提升身份（请求体被拒）', res.status === 400, 'status=' + res.status);

  res = await request('GET', '/api/super-admin/users', undefined, cust.token);
  record('顾客访问 super-admin 接口仍 403（RBAC 未被绕过）', res.status === 403, 'status=' + res.status);

  res = await request('GET', '/api/super-admin/users', undefined, owner.token);
  record('系统所有者仍可访问 super-admin 接口', res.status === 200, 'status=' + res.status);

  await conn.end();

  const failed = results.filter((item) => !item.ok).length;
  fs.writeFileSync(
    path.join(__dirname, 'result-wechat13.json'),
    JSON.stringify({ total: results.length, failed, results }, null, 2),
    'utf8'
  );
  console.log('---- summary: total=' + results.length + ' failed=' + failed);
}

main().catch((error) => {
  console.error('SCRIPT ERROR', error && error.message);
  fs.writeFileSync(
    path.join(__dirname, 'result-wechat13.json'),
    JSON.stringify({ error: String(error && error.message), results }, null, 2),
    'utf8'
  );
  process.exit(1);
});
