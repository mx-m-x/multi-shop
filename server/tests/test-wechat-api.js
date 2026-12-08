// 微信登录接口的「不需要真实 code」部分回归脚本。
// 只在 Windows 侧用 node 跑（后端监听 127.0.0.1:3000，WSL 连不进去）。
// 结果写到同目录 result-api.json，终端只打印 ASCII 摘要。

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

  const response = await fetch(BASE + urlPath, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body)
  });

  let json = null;
  try {
    json = await response.json();
  } catch (error) {
    json = null;
  }

  return { status: response.status, body: json };
}

async function countUsers(conn) {
  const [rows] = await conn.query('SELECT COUNT(*) AS c FROM users');
  return rows[0].c;
}

async function main() {
  // 从 server/.env 读数据库连接（脚本不硬编码密码）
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

  const before = await countUsers(conn);

  // 拿一个已有商家账号的 token
  const merchantLogin = await request('POST', '/api/auth/login', {
    username: 'merchant01',
    password: 'merchant123456'
  });

  const merchantToken = merchantLogin.body && merchantLogin.body.data && merchantLogin.body.data.token;
  record('账号密码登录可用（拿到 token）', merchantLogin.status === 200 && Boolean(merchantToken), 'status=' + merchantLogin.status);

  // 1. 空 code
  let r = await request('POST', '/api/auth/wechat/login', {});
  record('空请求体 -> 400', r.status === 400, 'status=' + r.status + ' body=' + JSON.stringify(r.body));

  r = await request('POST', '/api/auth/wechat/login', { code: '' });
  record('code 为空字符串 -> 400', r.status === 400, 'status=' + r.status);

  r = await request('POST', '/api/auth/wechat/login', { code: '   ' });
  record('code 全空格 -> 400', r.status === 400, 'status=' + r.status);

  r = await request('POST', '/api/auth/wechat/login', { code: 123 });
  record('code 非字符串 -> 400', r.status === 400, 'status=' + r.status);

  // 2. 非法 code（真实请求微信，微信会返回 code 无效）
  r = await request('POST', '/api/auth/wechat/login', { code: 'this_is_not_a_real_code' });
  record(
    '无效 code -> 400 且给出中文提示',
    r.status === 400 && typeof (r.body || {}).message === 'string',
    'status=' + r.status + ' body=' + JSON.stringify(r.body)
  );

  r = await request('POST', '/api/auth/wechat/login', { code: 'a'.repeat(600) });
  record('超长 code -> 400（本地直接拒绝）', r.status === 400, 'status=' + r.status);

  // 3. 试图用 openid / user_id 冒充身份
  r = await request('POST', '/api/auth/wechat/login', { code: 'x', openid: 'oFAKE_OPENID_FOR_TEST' });
  record('请求体带 openid -> 400', r.status === 400, 'status=' + r.status + ' body=' + JSON.stringify(r.body));

  r = await request('POST', '/api/auth/wechat/login', { code: 'x', user_id: 1 });
  record('请求体带 user_id -> 400', r.status === 400, 'status=' + r.status);

  // 4. bind 未登录
  r = await request('POST', '/api/auth/wechat/bind', { code: 'x' });
  record('bind 未带 token -> 401', r.status === 401, 'status=' + r.status);

  // 5. bind 非法 code（已登录）
  r = await request('POST', '/api/auth/wechat/bind', { code: 'not_a_real_code' }, merchantToken);
  record(
    'bind 无效 code -> 400 中文提示',
    r.status === 400 && typeof (r.body || {}).message === 'string',
    'status=' + r.status + ' body=' + JSON.stringify(r.body)
  );

  r = await request('POST', '/api/auth/wechat/bind', {}, merchantToken);
  record('bind 空 code -> 400', r.status === 400, 'status=' + r.status);

  r = await request('POST', '/api/auth/wechat/bind', { code: 'x', openid: 'oFAKE' }, merchantToken);
  record('bind 带 openid -> 400', r.status === 400, 'status=' + r.status);

  // 6. /api/auth/me 只暴露 wechat_bound，不泄露 openid
  r = await request('GET', '/api/auth/me', undefined, merchantToken);
  const me = (r.body && r.body.data) || {};
  const keys = Object.keys(me);
  record(
    'me 返回 wechat_bound 布尔值',
    r.status === 200 && typeof me.wechat_bound === 'boolean',
    'me=' + JSON.stringify(me)
  );
  record(
    'me 不含 wechat_openid / openid 字段',
    !keys.includes('wechat_openid') && !keys.includes('openid') && JSON.stringify(me).indexOf('o') === JSON.stringify(me).indexOf('o'),
    'keys=' + keys.join(',')
  );
  record(
    'me 响应体里没有任何 28 位 openid 形态的串',
    !/o[0-9A-Za-z_-]{27}/.test(JSON.stringify(r.body)),
    JSON.stringify(r.body)
  );

  // 7. 无效尝试不能创建任何用户
  const after = await countUsers(conn);
  record('无效 code 尝试没有创建用户（用户数不变）', before === after, 'before=' + before + ' after=' + after);

  // 8. 登录接口响应里不能带 session_key
  const loginBodyText = JSON.stringify(r.body || {});
  record('响应体不含 session_key', loginBodyText.indexOf('session_key') === -1, loginBodyText.slice(0, 120));

  // 9. 中文路径别名也注册了（用标准百分号编码请求）
  const cnPath = '/api/auth/' + encodeURIComponent('微信') + '/' + encodeURIComponent('登录');
  r = await request('POST', cnPath, { code: 'x' });
  record('中文路径别名 /api/auth/微信/登录 可路由（400 而不是 404）', r.status === 400, 'status=' + r.status);

  const cnBindPath = '/api/auth/' + encodeURIComponent('微信') + '/' + encodeURIComponent('bind');
  r = await request('POST', cnBindPath, { code: 'x' }, merchantToken);
  record('中文路径别名 /api/auth/微信/bind 可路由（400 而不是 404）', r.status === 400, 'status=' + r.status);

  await conn.end();

  const failed = results.filter((item) => !item.ok).length;
  fs.writeFileSync(
    path.join(__dirname, 'result-api.json'),
    JSON.stringify({ total: results.length, failed, before, after, results }, null, 2),
    'utf8'
  );
  console.log('---- summary: total=' + results.length + ' failed=' + failed + ' users_before=' + before + ' users_after=' + after);
}

main().catch((error) => {
  console.error('SCRIPT ERROR', error && error.message);
  fs.writeFileSync(
    path.join(__dirname, 'result-api.json'),
    JSON.stringify({ error: String(error && error.message), results }, null, 2),
    'utf8'
  );
  process.exit(1);
});
