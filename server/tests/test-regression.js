// 微信登录改造后的回归脚本：顾客下单 / 顾客隔离 / 商家隔离 / 骑手接单 / 6 单上限。
// 只在 Windows 侧跑（后端在 127.0.0.1:3000）。结果写 result-regression.json。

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

async function login(username, password) {
  const res = await request('POST', '/api/auth/login', { username, password });
  return res.body && res.body.data ? res.body.data.token : '';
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

  const cust1 = await login('cust01', 'cust123456');
  const cust2 = await login('cust02', 'cust123456');
  const m1 = await login('merchant01', 'merchant123456');
  const m3 = await login('merchant03', 'merchant123456');
  const r1 = await login('rider01', 'rider123456');
  const r2 = await login('rider02', 'rider123456');

  record('6 个测试账号都能登录', Boolean(cust1 && cust2 && m1 && m3 && r1 && r2), 'tokens=' + [cust1, cust2, m1, m3, r1, r2].map((t) => (t ? 1 : 0)).join(''));

  // ---------- 顾客下单 ----------
  let res = await request(
    'POST',
    '/api/orders',
    {
      shop_id: 1,
      receiver_name: '回归测试收货人',
      receiver_phone: '13000001111',
      delivery_address: '回归测试地址 1 号',
      remark: '第 11 轮微信登录改造回归',
      items: [{ product_id: 1, quantity: 1 }]
    },
    cust1
  );

  const orderId = res.body && res.body.data ? res.body.data.id : 0;
  record('顾客下单成功', res.status === 200 && orderId > 0, 'status=' + res.status + ' orderId=' + orderId + ' body=' + JSON.stringify(res.body).slice(0, 200));
  record('新订单初始状态为待支付', Boolean(res.body && res.body.data && res.body.data.status === 'pending_payment'), JSON.stringify(res.body && res.body.data));

  // ---------- 顾客隔离 ----------
  res = await request('GET', '/api/orders/' + orderId, undefined, cust2);
  record('顾客 B 看不到顾客 A 的订单', res.status === 403 || res.status === 404, 'status=' + res.status);

  // ---------- 模拟支付 ----------
  res = await request('POST', '/api/dev/orders/' + orderId + '/pay', {}, cust1);
  record('模拟支付成功', res.status === 200, 'status=' + res.status + ' body=' + JSON.stringify(res.body).slice(0, 160));

  // ---------- 商家隔离 ----------
  res = await request('GET', '/api/merchant/orders/' + orderId, undefined, m3);
  record('别的商家看不到这家店的订单', res.status === 403 || res.status === 404, 'status=' + res.status);

  // ---------- 商家接单 / 备餐完成 ----------
  res = await request('POST', '/api/merchant/orders/' + orderId + '/accept', {}, m1);
  record('本店商家接单成功', res.status === 200, 'status=' + res.status + ' body=' + JSON.stringify(res.body).slice(0, 160));

  res = await request('POST', '/api/merchant/orders/' + orderId + '/ready', {}, m1);
  record('本店商家标记备餐完成', res.status === 200, 'status=' + res.status + ' body=' + JSON.stringify(res.body).slice(0, 160));

  // ---------- 骑手接单 ----------
  res = await request('POST', '/api/rider/orders/' + orderId + '/accept', {}, r1);
  record('骑手接单成功', res.status === 200, 'status=' + res.status + ' body=' + JSON.stringify(res.body).slice(0, 160));

  // ---------- 骑手隔离 ----------
  res = await request('POST', '/api/rider/orders/' + orderId + '/deliver', {}, r2);
  record('别的骑手不能操作别人的订单', res.status === 403 || res.status === 404 || res.status === 400, 'status=' + res.status + ' body=' + JSON.stringify(res.body).slice(0, 160));

  // ---------- 6 单上限 ----------
  const [riderRows] = await conn.query(
    "SELECT u.id, rp.status FROM users u INNER JOIN rider_profiles rp ON rp.user_id = u.id WHERE u.username = 'rider02'"
  );
  const rider2Id = riderRows[0].id;

  await conn.query("DELETE FROM orders WHERE order_no LIKE 'CAPTEST%'");
  await conn.query(
    "INSERT INTO orders (order_no, user_id, shop_id, shop_name, total_cents, status, rider_id, rider_accepted_at, receiver_name, receiver_phone, delivery_address) " +
      "SELECT CONCAT('CAPTEST', n), 1, 1, '测试包子铺', 100, 'rider_accepted', ?, NOW(), 'cap', '13800000000', 'cap addr' " +
      'FROM (SELECT 1 AS n UNION SELECT 2 UNION SELECT 3 UNION SELECT 4 UNION SELECT 5 UNION SELECT 6) t',
    [rider2Id]
  );

  // 再造一单，走到 ready_for_pickup，让已满 6 单的骑手去接
  res = await request(
    'POST',
    '/api/orders',
    {
      shop_id: 1,
      receiver_name: '上限测试',
      receiver_phone: '13000002222',
      delivery_address: '上限测试地址',
      items: [{ product_id: 1, quantity: 1 }]
    },
    cust2
  );
  const capOrderId = res.body && res.body.data ? res.body.data.id : 0;
  await request('POST', '/api/dev/orders/' + capOrderId + '/pay', {}, cust2);
  await request('POST', '/api/merchant/orders/' + capOrderId + '/accept', {}, m1);
  await request('POST', '/api/merchant/orders/' + capOrderId + '/ready', {}, m1);

  res = await request('POST', '/api/rider/orders/' + capOrderId + '/accept', {}, r2);
  const capMessage = (res.body && res.body.message) || '';
  record('已满 6 单的骑手接单被拒绝', res.status === 400 || res.status === 409, 'status=' + res.status + ' message=' + capMessage);
  record('拒绝原因包含「6 单上限」', /6\s*单上限/.test(capMessage) && capMessage !== '', capMessage);

  await conn.query("DELETE FROM orders WHERE order_no LIKE 'CAPTEST%'");
  const [leftover] = await conn.query("SELECT COUNT(*) AS c FROM orders WHERE order_no LIKE 'CAPTEST%'");
  record('上限测试的临时订单已清理', leftover[0].c === 0, 'leftover=' + leftover[0].c);

  // ---------- 顺带确认订单表结构正常 ----------
  const [orderRow] = await conn.query('SELECT status, rider_id FROM orders WHERE id = ?', [orderId]);
  record('回归订单落到骑手已接单状态', orderRow[0] && orderRow[0].status === 'rider_accepted', JSON.stringify(orderRow[0]));

  // ---------- 清理本次回归造的两笔订单，避免污染人工验收数据 ----------
  const cleanupIds = [orderId, capOrderId].filter((id) => Number.isInteger(id) && id > 0);
  if (cleanupIds.length > 0) {
    const placeholders = cleanupIds.map(() => '?').join(', ');
    await conn.query('DELETE FROM order_status_logs WHERE order_id IN (' + placeholders + ')', cleanupIds);
    await conn.query('DELETE FROM order_items WHERE order_id IN (' + placeholders + ')', cleanupIds);
    await conn.query('DELETE FROM orders WHERE id IN (' + placeholders + ')', cleanupIds);
  }
  const [leftoverOrders] = await conn.query(
    'SELECT COUNT(*) AS c FROM orders WHERE id IN (' + cleanupIds.map(() => '?').join(', ') + ')',
    cleanupIds
  );
  record('本次回归造的两笔订单已清理', Number(leftoverOrders[0].c) === 0, 'leftover=' + leftoverOrders[0].c);

  await conn.end();

  const failed = results.filter((item) => !item.ok).length;
  fs.writeFileSync(
    path.join(__dirname, 'result-regression.json'),
    JSON.stringify({ total: results.length, failed, orderId, capOrderId, results }, null, 2),
    'utf8'
  );
  console.log('---- summary: total=' + results.length + ' failed=' + failed + ' orderId=' + orderId + ' capOrderId=' + capOrderId);
}

main().catch((error) => {
  console.error('SCRIPT ERROR', error && error.message);
  fs.writeFileSync(
    path.join(__dirname, 'result-regression.json'),
    JSON.stringify({ error: String(error && error.message), results }, null, 2),
    'utf8'
  );
  process.exit(1);
});
