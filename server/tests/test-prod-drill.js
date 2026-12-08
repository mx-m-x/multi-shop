// 生产模式演练（针对 3001 端口的生产实例）
// 断言项与 README 里的「生产模式演练」一一对应。

const fs = require('fs');
const path = require('path');

const BASE = 'http://127.0.0.1:3001';
const results = [];

function record(name, ok, detail) {
  results.push({ name, ok, detail });
  console.log((ok ? 'PASS ' : 'FAIL ') + name + (ok ? '' : ' :: ' + detail));
}

async function request(method, urlPath, body, token, rawBody) {
  const headers = { 'content-type': 'application/json' };
  if (token) headers.authorization = 'Bearer ' + token;

  const sendBody = rawBody !== undefined || (body !== undefined && method !== 'GET' && method !== 'HEAD');

  const response = await fetch(BASE + urlPath, {
    method,
    headers,
    body: rawBody !== undefined ? rawBody : sendBody ? JSON.stringify(body) : undefined
  });

  const text = await response.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch (error) {
    json = null;
  }

  return { status: response.status, body: json, text, contentType: response.headers.get('content-type') || '' };
}

async function login(username, password) {
  const res = await request('POST', '/api/auth/login', { username, password });
  return { status: res.status, token: res.body && res.body.data ? res.body.data.token : '', body: res.body };
}

function looksLikeLeak(text) {
  const lower = String(text || '').toLowerCase();
  const patterns = [
    ['sql', /(select|insert into|update |delete from)\s/i],
    ['stack', /\bat\s+[A-Za-z0-9_$.]+\s+\(/],
    ['windows path', /[a-z]:\\/i],
    ['node_modules', /node_modules/],
    ['password', /password/i],
    ['appsecret', /appsecret|app_secret/i],
    ['token', /"token"\s*:/i]
  ];
  return patterns.filter(([, re]) => re.test(lower)).map(([label]) => label);
}

async function main() {
  // ---------- 1. 健康检查 ----------
  let res = await request('GET', '/api/health');
  record('生产模式 /api/health 返回 200 且 db=ok', res.status === 200 && res.body && res.body.data.db === 'ok', JSON.stringify(res.body));

  // ---------- 2. 开发接口必须 404 ----------
  res = await request('GET', '/api/dev/users');
  record('生产模式 /api/dev/users 返回 404', res.status === 404 && res.body && res.body.code === 404, 'status=' + res.status + ' body=' + JSON.stringify(res.body));

  const [orderRow] = await (async () => {
    const mysql = require('mysql2/promise');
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
    const [rows] = await conn.query('SELECT id FROM orders ORDER BY id DESC LIMIT 1');
    await conn.end();
    return rows;
  })();
  const anyOrderId = orderRow.id;

  const cust = await login('cust01', 'cust123456');
  res = await request('POST', '/api/dev/orders/' + anyOrderId + '/pay', {}, cust.token);
  record('生产模式 /api/dev/orders/:id/pay 返回 404（模拟支付被强制关闭）', res.status === 404, 'status=' + res.status + ' body=' + JSON.stringify(res.body));

  // ---------- 3. 登录 / 退出 ----------
  const merchant = await login('merchant01', 'merchant123456');
  record('生产模式账号密码登录正常', merchant.status === 200 && Boolean(merchant.token), 'status=' + merchant.status);
  record('登录响应不含密码哈希', JSON.stringify(merchant.body).indexOf('password') === -1, JSON.stringify(merchant.body).slice(0, 120));

  res = await request('GET', '/api/auth/me', undefined, merchant.token);
  record('生产模式 /api/auth/me 正常', res.status === 200 && res.body.data.id > 0, 'status=' + res.status);

  res = await request('POST', '/api/auth/logout', {}, merchant.token);
  record('生产模式退出登录正常', res.status === 200, 'status=' + res.status);

  res = await request('GET', '/api/auth/me', undefined, merchant.token);
  record('退出后旧 token 立即失效', res.status === 401, 'status=' + res.status);

  res = await request('POST', '/api/auth/wechat/login', { code: 'invalid_code_prod_drill' });
  record(
    '生产模式微信登录接口可用（无效 code 返回 400 而非 404）',
    res.status === 400 && typeof (res.body || {}).message === 'string',
    'status=' + res.status + ' message=' + ((res.body || {}).message || '')
  );

  res = await request('POST', '/api/auth/wechat/bind', { code: 'x' });
  record('生产模式微信绑定未登录仍是 401', res.status === 401, 'status=' + res.status);

  // ---------- 4. 顾客浏览 ----------
  res = await request('GET', '/api/shops');
  const shopList = (res.body && res.body.data) || [];
  record('顾客店铺列表正常', res.status === 200 && Array.isArray(shopList) && shopList.length > 0, 'status=' + res.status + ' count=' + shopList.length);

  const shopId = shopList.length > 0 ? shopList[0].id : 1;
  res = await request('GET', '/api/shop-detail?shop_id=' + shopId);
  record('店铺商品浏览正常', res.status === 200 && res.body.data && shopList.length > 0, 'status=' + res.status);

  // ---------- 5. 商人 / 骑手 / 管理员 / 系统所有者权限 ----------
  const merchant2 = await login('merchant01', 'merchant123456');
  res = await request('GET', '/api/merchant/shops', undefined, merchant2.token);
  record('商家权限正常（商家中心接口 200）', res.status === 200, 'status=' + res.status);

  const otherMerchant = await login('merchant03', 'merchant123456');
  res = await request('GET', '/api/merchant/orders/' + anyOrderId, undefined, otherMerchant.token);
  record('商家隔离仍在（别人家的订单 403/404）', res.status === 403 || res.status === 404, 'status=' + res.status);

  const rider = await login('rider01', 'rider123456');
  res = await request('GET', '/api/rider/tasks', undefined, rider.token);
  record('骑手权限正常（任务接口 200）', res.status === 200, 'status=' + res.status);

  res = await request('GET', '/api/rider/tasks', undefined, cust.token);
  record('顾客不能访问骑手接口（403）', res.status === 403, 'status=' + res.status);

  const admin = await login('admin01', 'admin123456');
  res = await request('GET', '/api/admin/merchant-applications', undefined, admin.token);
  record('普通管理员商家审核正常（200）', res.status === 200, 'status=' + res.status);

  res = await request('GET', '/api/super-admin/overview', undefined, admin.token);
  record('普通管理员不能进系统管理（403）', res.status === 403, 'status=' + res.status);

  const owner = await login('owner01', 'OwnerRbac2026!');
  res = await request('GET', '/api/super-admin/overview', undefined, owner.token);
  record('系统所有者概览正常（200）', res.status === 200 && res.body.data && typeof res.body.data.users === 'number', 'status=' + res.status);

  res = await request('GET', '/api/super-admin/users?page=1&page_size=5', undefined, owner.token);
  record('系统所有者用户列表正常（200）', res.status === 200 && Array.isArray(res.body.data.list), 'status=' + res.status);

  // ---------- 6. 未知接口 ----------
  res = await request('GET', '/api/definitely-not-exist');
  record(
    '未知接口返回统一 JSON 404',
    res.status === 404 && res.body && res.body.code === 404 && /json/.test(res.contentType),
    'status=' + res.status + ' ct=' + res.contentType + ' body=' + res.text.slice(0, 80)
  );

  res = await request('POST', '/api/nope/nope', { a: 1 });
  record('未知 POST 也是 JSON 404', res.status === 404 && res.body && res.body.code === 404, 'status=' + res.status);

  // ---------- 7. 错误响应不泄露内部信息 ----------
  res = await request('POST', '/api/orders', undefined, cust.token, '{bad json');
  const leak1 = looksLikeLeak(res.text);
  record('请求体非法 JSON → 400 JSON', res.status === 400 && res.body && res.body.code === 400, 'status=' + res.status + ' body=' + res.text.slice(0, 120));
  record('非法 JSON 的 400 响应不含 SQL/堆栈/路径', leak1.length === 0, 'leak=' + leak1.join(','));

  res = await request('GET', '/api/orders/999999999', undefined, cust.token);
  const leak2 = looksLikeLeak(res.text);
  record('不存在的订单 → 403/404 且不泄露内部信息', (res.status === 403 || res.status === 404) && leak2.length === 0, 'status=' + res.status + ' leak=' + leak2.join(','));

  res = await request('GET', '/api/shop-detail?shop_id=abc');
  const leak3 = looksLikeLeak(res.text);
  record('参数非法 → 400 且不泄露内部信息', res.status === 400 && leak3.length === 0, 'status=' + res.status + ' leak=' + leak3.join(','));

  res = await request('GET', '/api/super-admin/users?page=1', undefined, cust.token);
  const leak4 = looksLikeLeak(res.text);
  record('越权 403 响应不泄露内部信息', res.status === 403 && leak4.length === 0, 'status=' + res.status + ' leak=' + leak4.join(','));

  // 大响应里也不该出现绝对路径
  res = await request('GET', '/api/shops');
  record('正常响应里没有服务器绝对路径', !/[a-z]:\\/i.test(res.text), res.text.slice(0, 100));

  const failed = results.filter((item) => !item.ok).length;
  fs.writeFileSync(
    path.join(__dirname, 'result-prod-drill.json'),
    JSON.stringify({ total: results.length, failed, results, anyOrderId }, null, 2),
    'utf8'
  );
  console.log('---- summary: total=' + results.length + ' failed=' + failed);
}

main().catch((error) => {
  console.error('SCRIPT ERROR', error && error.message);
  fs.writeFileSync(
    path.join(__dirname, 'result-prod-drill.json'),
    JSON.stringify({ error: String(error && error.message), results }, null, 2),
    'utf8'
  );
  process.exit(1);
});
