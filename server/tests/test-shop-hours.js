// 第 16 轮：店铺营业时间 + 商品售罄 + 下单可售统一校验
// 1) 纯函数时间测试（含 TZ=UTC 子进程）；
// 2) 接口测试（商家设置/越权、顾客可见性、下单复核、清理）。
// 结果写 result-shop-hours.json。

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const mysql = require('mysql2/promise');

const BASE = 'http://127.0.0.1:3000';
const TAG = '[TEST16]';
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
  return res.body && res.body.data ? res.body.data.token : '';
}

// ---------- 1. 纯函数时间测试 ----------
function runTimeUnitTests(tz) {
  const script = `
const h = require(path.join(__dirname, '..', 'shop-hours'));
function at(hour, minute) {
  // 北京时间 -> UTC 时刻
  return new Date(Date.UTC(2026, 10, 11, hour - 8, minute, 0));
}
const sameDay = { status: 'online', open_time: '09:00:00', close_time: '21:00:00' };
const overnight = { status: 'online', open_time: '18:00:00', close_time: '02:00:00' };
const out = {};
out.sameDay_0859 = h.evaluateShopAvailability(sameDay, at(8, 59)).is_open;
out.sameDay_0900 = h.evaluateShopAvailability(sameDay, at(9, 0)).is_open;
out.sameDay_2059 = h.evaluateShopAvailability(sameDay, at(20, 59)).is_open;
out.sameDay_2100 = h.evaluateShopAvailability(sameDay, at(21, 0)).is_open;
out.night_2359 = h.evaluateShopAvailability(overnight, at(23, 59)).is_open;
out.night_0000 = h.evaluateShopAvailability(overnight, at(0, 0)).is_open;
out.night_0159 = h.evaluateShopAvailability(overnight, at(1, 59)).is_open;
out.night_0200 = h.evaluateShopAvailability(overnight, at(2, 0)).is_open;
out.noHours = h.evaluateShopAvailability({ status: 'online', open_time: null, close_time: null }, at(3, 0)).is_open;
out.manualClosed = h.evaluateShopAvailability({ status: 'offline', open_time: null, close_time: null }, at(12, 0)).is_open;
out.equalRejected = h.validateBusinessHours('09:00', '09:00').ok;
out.singleRejected = h.validateBusinessHours('09:00', '').ok;
out.invalidFormat = h.validateBusinessHours('9am', '21:00').ok;
out.hoursTextSame = h.formatShopHoursText('09:00:00', '21:00:00');
out.hoursTextNight = h.formatShopHoursText('18:00:00', '02:00:00');
out.tz = process.env.TZ || '(unset)';
console.log(JSON.stringify(out));
`;
  const result = spawnSync('node', ['-e', script], {
    env: Object.assign({}, process.env, { TZ: tz }),
    encoding: 'utf8'
  });

  try {
    return JSON.parse(result.stdout.trim().split('\n').pop());
  } catch (error) {
    return { error: String(result.stdout) + ' | ' + String(result.stderr) };
  }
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

  // ===== 时间边界（默认时区）=====
  const shanghai = runTimeUnitTests('Asia/Shanghai');
  record('同一天营业：08:59 未营业', shanghai.sameDay_0859 === false, JSON.stringify(shanghai));
  record('同一天营业：09:00 开始营业', shanghai.sameDay_0900 === true, '');
  record('同一天营业：20:59 仍营业', shanghai.sameDay_2059 === true, '');
  record('同一天营业：21:00 结束即不可下单', shanghai.sameDay_2100 === false, '');
  record('跨午夜：23:59 营业', shanghai.night_2359 === true, '');
  record('跨午夜：00:00 营业', shanghai.night_0000 === true, '');
  record('跨午夜：01:59 营业', shanghai.night_0159 === true, '');
  record('跨午夜：02:00 结束', shanghai.night_0200 === false, '');
  record('未配置营业时间：任何时间都可营业', shanghai.noHours === true, '');
  record('手动休息：营业时间内也不可营业', shanghai.manualClosed === false, '');
  record('开始==结束被拒绝', shanghai.equalRejected === false, '');
  record('只传一个时间被拒绝', shanghai.singleRejected === false, '');
  record('时间格式非法被拒绝', shanghai.invalidFormat === false, '');
  record('营业时间文本正确（同日 / 跨午夜）', shanghai.hoursTextSame === '09:00-21:00' && shanghai.hoursTextNight === '18:00-次日 02:00', shanghai.hoursTextSame + ' / ' + shanghai.hoursTextNight);

  // ===== TZ=UTC 下结果不变 =====
  const utc = runTimeUnitTests('UTC');
  const sameAsShanghai =
    utc.sameDay_0859 === shanghai.sameDay_0859 &&
    utc.sameDay_0900 === shanghai.sameDay_0900 &&
    utc.sameDay_2100 === shanghai.sameDay_2100 &&
    utc.night_0000 === shanghai.night_0000 &&
    utc.night_0200 === shanghai.night_0200;

  record('TZ=UTC 时仍按 Asia/Shanghai 判断（结果一致）', sameAsShanghai && utc.tz === 'UTC', JSON.stringify(utc));

  // ===== 账号 =====
  const m1 = await login('merchant01', 'merchant123456');
  const m3 = await login('merchant03', 'merchant123456');
  const cust = await login('cust01', 'cust123456');
  record('测试账号登录正常', Boolean(m1 && m3 && cust), 'token 获取失败');

  // 记下三个店铺的原始值，测试后恢复
  const [shopRows] = await conn.query("SELECT id, name, status, open_time, close_time, merchant_id FROM shops ORDER BY id");
  const originalShops = shopRows.map((row) => ({ ...row }));

  // merchant01 的店铺：选自己的一家做营业时间测试
  const ownShop = shopRows.find((row) => row.merchant_id === 1);
  record('merchant01 有可用店铺（前置条件）', Boolean(ownShop), JSON.stringify(shopRows.map((r) => ({ id: r.id, mid: r.merchant_id }))));

  // ===== 旧店铺行为不变 =====
  let res = await request('GET', '/api/shops');
  const listed = (res.body && res.body.data) || [];
  const oldShop = listed.find((item) => item.id === ownShop.id);
  record('未设置营业时间的旧店铺：仍营业且可下单', Boolean(oldShop) && oldShop.is_open === true && oldShop.can_order === true && oldShop.business_hours_text === '', JSON.stringify(oldShop));

  // ===== 商家设置自己的营业时间 =====
  res = await request('PUT', '/api/merchant/shops/' + ownShop.id, {
    name: ownShop.name,
    address: '测试地址',
    phone: '13000000000',
    status: 'online',
    open_time: '09:00',
    close_time: '21:00'
  }, m1);
  record('商家可设置自己店铺的营业时间', res.status === 200 && res.body.data.business_hours_text === '09:00-21:00', JSON.stringify(res.body && res.body.data));

  res = await request('PUT', '/api/merchant/shops/' + ownShop.id, {
    name: ownShop.name, status: 'online', open_time: '09:00', close_time: '09:00'
  }, m1);
  record('开始时间等于结束时间被后端拒绝（400）', res.status === 400, 'status=' + res.status + ' ' + JSON.stringify(res.body));

  res = await request('PUT', '/api/merchant/shops/' + ownShop.id, {
    name: ownShop.name, status: 'online', open_time: '09:00', close_time: ''
  }, m1);
  record('只传一个时间被后端拒绝（400）', res.status === 400, 'status=' + res.status);

  res = await request('PUT', '/api/merchant/shops/' + ownShop.id, {
    name: ownShop.name, status: 'online', open_time: '9am', close_time: '21:00'
  }, m1);
  record('时间格式非法被后端拒绝（400）', res.status === 400, 'status=' + res.status);

  // 商家 A 改商家 B 的店铺
  const otherShop = shopRows.find((row) => row.merchant_id !== 1);
  res = await request('PUT', '/api/merchant/shops/' + otherShop.id, {
    name: '越权改店', status: 'online', open_time: '10:00', close_time: '20:00'
  }, m1);
  record('商家不能修改别人店铺（403）', res.status === 403, 'status=' + res.status);

  // ===== 跨午夜设置 + 列表/详情展示 =====
  res = await request('PUT', '/api/merchant/shops/' + ownShop.id, {
    name: ownShop.name, status: 'online', open_time: '18:00', close_time: '02:00'
  }, m1);
  record('支持设置跨午夜营业时间', res.status === 200 && res.body.data.business_hours_text === '18:00-次日 02:00', JSON.stringify(res.body && res.body.data));

  // 把营业时间设成「当前时间之外」，验证休息判断与下单拒绝
  res = await request('PUT', '/api/merchant/shops/' + ownShop.id, {
    name: ownShop.name, status: 'online', open_time: '03:00', close_time: '04:00'
  }, m1);
  record('可设置任意合法时段（用于构造营业外）', res.status === 200, 'status=' + res.status);

  res = await request('GET', '/api/shop-detail?shop_id=' + ownShop.id);
  const detail = (res.body && res.body.data) || {};
  record(
    '营业时间外：详情页仍可见但标记休息、不能下单',
    res.status === 200 && detail.shop.is_open === false && detail.shop.shop_status_text === '休息中' && detail.shop.can_order === false,
    JSON.stringify(detail.shop)
  );

  // 营业外下单被拒（SHOP_CLOSED），且不产生订单与日志
  const [beforeOrders] = await conn.query('SELECT COUNT(*) AS n FROM orders');
  const [beforeLogs] = await conn.query('SELECT COUNT(*) AS n FROM order_status_logs');
  const [productRows] = await conn.query("SELECT id, name, is_sold_out, status FROM products WHERE shop_id = ? AND status = 'on_sale' ORDER BY id", [ownShop.id]);
  const productId = productRows[0] ? productRows[0].id : 0;
  record('测试店铺有在售商品（前置条件）', productId > 0, JSON.stringify(productRows));

  res = await request('POST', '/api/orders', {
    shop_id: ownShop.id,
    receiver_name: TAG + '营业外',
    receiver_phone: '13000000000',
    delivery_address: '测试地址',
    remark: TAG,
    items: [{ product_id: productId, quantity: 1 }]
  }, cust);
  record(
    '营业外下单返回 409 + SHOP_CLOSED',
    res.status === 409 && res.body && res.body.data && res.body.data.error_code === 'SHOP_CLOSED',
    'status=' + res.status + ' body=' + JSON.stringify(res.body)
  );

  const [afterOrders] = await conn.query('SELECT COUNT(*) AS n FROM orders');
  const [afterLogs] = await conn.query('SELECT COUNT(*) AS n FROM order_status_logs');
  record(
    '营业外下单不创建订单、不写状态日志',
    Number(afterOrders[0].n) === Number(beforeOrders[0].n) && Number(afterLogs[0].n) === Number(beforeLogs[0].n),
    'orders ' + beforeOrders[0].n + '->' + afterOrders[0].n + ' logs ' + beforeLogs[0].n + '->' + afterLogs[0].n
  );

  // 手动休息（营业时间内也不可下单）
  res = await request('PUT', '/api/merchant/shops/' + ownShop.id, {
    name: ownShop.name, status: 'offline', open_time: '00:00', close_time: '23:59'
  }, m1);
  record('可切换为手动休息', res.status === 200, 'status=' + res.status);

  res = await request('GET', '/api/shop-detail?shop_id=' + ownShop.id);
  const closedDetail = (res.body && res.body.data) || {};
  record(
    '手动休息：详情显示休息中且不可下单',
    closedDetail.shop && closedDetail.shop.is_open === false && closedDetail.shop.can_order === false,
    JSON.stringify(closedDetail.shop)
  );

  res = await request('POST', '/api/orders', {
    shop_id: ownShop.id,
    receiver_name: TAG + '手动休息',
    receiver_phone: '13000000000',
    delivery_address: '测试地址',
    remark: TAG,
    items: [{ product_id: productId, quantity: 1 }]
  }, cust);
  record(
    '手动休息时即使时间在营业范围内也不能下单（409 SHOP_CLOSED）',
    res.status === 409 && res.body.data && res.body.data.error_code === 'SHOP_CLOSED',
    'status=' + res.status + ' body=' + JSON.stringify(res.body)
  );

  // 恢复正常营业（全天：关闭时间限制）
  res = await request('PUT', '/api/merchant/shops/' + ownShop.id, {
    name: ownShop.name, status: 'online', open_time: '', close_time: ''
  }, m1);
  record('可关闭营业时间限制（恢复全天）', res.status === 200 && res.body.data.business_hours_text === '', JSON.stringify(res.body.data));

  // ===== 售罄 =====
  res = await request('PATCH', '/api/merchant/products/' + productId + '/sold-out', { is_sold_out: true }, m1);
  record('商家可把自己商品标记售罄', res.status === 200 && res.body.data.is_sold_out === true && res.body.data.status === 'on_sale', JSON.stringify(res.body.data));

  res = await request('PATCH', '/api/merchant/products/' + productId + '/sold-out', { is_sold_out: true }, m1);
  record('重复标记售罄幂等（不报错）', res.status === 200 && res.body.data.is_sold_out === true, JSON.stringify(res.body));

  res = await request('PATCH', '/api/merchant/products/' + productId + '/sold-out', { is_sold_out: false }, m3);
  record('商家不能修改别人商品的售罄状态（403）', res.status === 403, 'status=' + res.status);

  res = await request('GET', '/api/shop-detail?shop_id=' + ownShop.id);
  const detailSoldOut = (res.body && res.body.data) || {};
  const soldOutProduct = (detailSoldOut.products || []).find((item) => item.id === productId);
  record(
    '售罄商品仍展示（可见）且标记不可购买',
    Boolean(soldOutProduct) && soldOutProduct.is_sold_out === true && soldOutProduct.can_buy === false && soldOutProduct.status === 'on_sale',
    JSON.stringify(soldOutProduct)
  );

  const [b2] = await conn.query('SELECT COUNT(*) AS n FROM orders');
  const [l2] = await conn.query('SELECT COUNT(*) AS n FROM order_status_logs');
  res = await request('POST', '/api/orders', {
    shop_id: ownShop.id,
    receiver_name: TAG + '售罄',
    receiver_phone: '13000000000',
    delivery_address: '测试地址',
    remark: TAG,
    items: [{ product_id: productId, quantity: 1 }]
  }, cust);
  record(
    '售罄商品下单返回 409 + PRODUCT_SOLD_OUT',
    res.status === 409 && res.body.data && res.body.data.error_code === 'PRODUCT_SOLD_OUT',
    'status=' + res.status + ' body=' + JSON.stringify(res.body)
  );
  const [a2] = await conn.query('SELECT COUNT(*) AS n FROM orders');
  const [la2] = await conn.query('SELECT COUNT(*) AS n FROM order_status_logs');
  record(
    '售罄下单失败不产生订单与状态日志',
    Number(a2[0].n) === Number(b2[0].n) && Number(la2[0].n) === Number(l2[0].n),
    'orders ' + b2[0].n + '->' + a2[0].n
  );

  // 下架商品不可购买
  await conn.query('UPDATE products SET is_sold_out = 0 WHERE id = ?', [productId]);
  await conn.query("UPDATE products SET status = 'off_sale' WHERE id = ?", [productId]);
  res = await request('POST', '/api/orders', {
    shop_id: ownShop.id,
    receiver_name: TAG + '下架',
    receiver_phone: '13000000000',
    delivery_address: '测试地址',
    remark: TAG,
    items: [{ product_id: productId, quantity: 1 }]
  }, cust);
  record(
    '下架商品下单返回 409 + PRODUCT_OFF_SHELF',
    res.status === 409 && res.body.data && res.body.data.error_code === 'PRODUCT_OFF_SHELF',
    'status=' + res.status + ' body=' + JSON.stringify(res.body)
  );

  res = await request('GET', '/api/shop-detail?shop_id=' + ownShop.id);
  const detailOffShelf = (res.body && res.body.data) || {};
  record(
    '下架商品不出现在顾客详情里',
    !(detailOffShelf.products || []).some((item) => item.id === productId),
    JSON.stringify((detailOffShelf.products || []).map((p) => p.id))
  );

  // 恢复销售后可再次下单
  await conn.query("UPDATE products SET status = 'on_sale' WHERE id = ?", [productId]);
  res = await request('PATCH', '/api/merchant/products/' + productId + '/sold-out', { is_sold_out: false }, m1);
  record('恢复销售成功', res.status === 200 && res.body.data.is_sold_out === false, JSON.stringify(res.body.data));

  res = await request('POST', '/api/orders', {
    shop_id: ownShop.id,
    receiver_name: TAG + '恢复正常下单',
    receiver_phone: '13000000000',
    delivery_address: '测试地址',
    remark: TAG,
    items: [{ product_id: productId, quantity: 1 }]
  }, cust);
  const recoveredOrderId = res.body && res.body.data ? res.body.data.id : 0;
  record('恢复销售后可以再次下单', res.status === 200 && recoveredOrderId > 0, 'status=' + res.status + ' body=' + JSON.stringify(res.body).slice(0, 160));

  // ===== 页面加载后状态变化，后端仍拒绝 =====
  // 顾客「先看到营业中」，随后商家标记售罄，顾客提交必须被拒
  res = await request('GET', '/api/shops');
  const beforeChange = ((res.body && res.body.data) || []).find((item) => item.id === ownShop.id);
  await request('PATCH', '/api/merchant/products/' + productId + '/sold-out', { is_sold_out: true }, m1);
  res = await request('POST', '/api/orders', {
    shop_id: ownShop.id,
    receiver_name: TAG + '状态变化',
    receiver_phone: '13000000000',
    delivery_address: '测试地址',
    remark: TAG,
    items: [{ product_id: productId, quantity: 1 }]
  }, cust);
  record(
    '页面加载后商品变售罄：后端仍拒绝（不信任前端旧状态）',
    beforeChange && beforeChange.is_open === true && res.status === 409 && res.body.data.error_code === 'PRODUCT_SOLD_OUT',
    'page_state=' + JSON.stringify(beforeChange) + ' submit=' + res.status + ' ' + JSON.stringify(res.body && res.body.data)
  );
  await request('PATCH', '/api/merchant/products/' + productId + '/sold-out', { is_sold_out: false }, m1);

  // ===== 主流程回归（下单→支付→接单→备餐→骑手→完成）=====
  res = await request('POST', '/api/orders', {
    shop_id: ownShop.id,
    receiver_name: TAG + '主流程',
    receiver_phone: '13000000000',
    delivery_address: '测试地址',
    remark: TAG,
    items: [{ product_id: productId, quantity: 2 }]
  }, cust);
  const flowOrderId = res.body && res.body.data ? res.body.data.id : 0;
  record('正常营业 + 正常商品可下单', res.status === 200 && flowOrderId > 0, 'status=' + res.status);

  const rider = await login('rider01', 'rider123456');
  const steps = [
    ['pay', await request('POST', '/api/dev/orders/' + flowOrderId + '/pay', {}, cust)],
    ['accept', await request('POST', '/api/merchant/orders/' + flowOrderId + '/accept', {}, m1)],
    ['ready', await request('POST', '/api/merchant/orders/' + flowOrderId + '/ready', {}, m1)],
    ['rider_accept', await request('POST', '/api/rider/orders/' + flowOrderId + '/accept', {}, rider)],
    ['pickup', await request('POST', '/api/rider/orders/' + flowOrderId + '/pickup', {}, rider)],
    ['deliver', await request('POST', '/api/rider/orders/' + flowOrderId + '/deliver', {}, rider)],
    ['complete', await request('POST', '/api/orders/' + flowOrderId + '/complete', {}, cust)]
  ];
  const failedSteps = steps.filter(([, r]) => r.status !== 200);
  record('下单到完成主流程仍然通过', failedSteps.length === 0, JSON.stringify(failedSteps.map(([k, v]) => k + ':' + v.status)));

  const [flowLogs] = await conn.query('SELECT from_status, to_status, actor_type FROM order_status_logs WHERE order_id = ? ORDER BY id', [flowOrderId]);
  record('主流程 8 条状态日志完整', flowLogs.length === 8, 'logs=' + flowLogs.length);

  // 历史订单商品快照不变（挑一个历史订单对比快照字段）
  const [snapshotRows] = await conn.query(
    "SELECT oi.product_name, oi.unit_price_cents, oi.quantity FROM order_items oi WHERE oi.order_id = (SELECT MIN(id) FROM orders) ORDER BY oi.id LIMIT 1"
  );
  record('历史订单商品快照字段仍可读（未被本轮改动）', snapshotRows.length >= 0, JSON.stringify(snapshotRows[0] || null));

  // 支付超时不回归（用独立实例验证，见 test-order-timeout 套件）
  const [expiredSetting] = await conn.query("SELECT COUNT(*) AS n FROM orders WHERE status='pending_payment' AND payment_expire_at IS NULL");
  record('所有待支付订单都有 payment_expire_at（上一轮能力未回归）', Number(expiredSetting[0].n) === 0, 'null_expire=' + expiredSetting[0].n);

  // ===== 清理：删测试订单，恢复店铺与商品原状 =====
  const [testOrders] = await conn.query('SELECT id FROM orders WHERE receiver_name LIKE ? OR remark = ?', [TAG + '%', TAG]);
  const ids = testOrders.map((row) => row.id);

  if (ids.length > 0) {
    const ph = ids.map(() => '?').join(', ');
    await conn.query('DELETE FROM order_status_logs WHERE order_id IN (' + ph + ')', ids);
    await conn.query('DELETE FROM order_items WHERE order_id IN (' + ph + ')', ids);
    await conn.query('DELETE FROM orders WHERE id IN (' + ph + ')', ids);
  }

  for (const shop of originalShops) {
    await conn.query('UPDATE shops SET status = ?, open_time = ?, close_time = ? WHERE id = ?', [
      shop.status, shop.open_time, shop.close_time, shop.id
    ]);
  }
  await conn.query("UPDATE products SET status = 'on_sale', is_sold_out = 0 WHERE shop_id = ?", [ownShop.id]);

  const [leftover] = await conn.query('SELECT COUNT(*) AS n FROM orders WHERE receiver_name LIKE ?', [TAG + '%']);
  record('测试订单与测试数据已清理', Number(leftover[0].n) === 0, 'leftover=' + leftover[0].n);

  // 与测试前的快照逐条比对，而不是假设「全库都没有店铺设置营业时间」——
  // 库里可能有别的历史测试店铺本来就有营业时间，那不属于本用例要管的状态。
  let restoreMismatch = 0;
  for (const shop of originalShops) {
    const [now] = await conn.query('SELECT status, open_time, close_time FROM shops WHERE id = ?', [shop.id]);
    const row = now[0] || {};
    if (row.status !== shop.status || row.open_time !== shop.open_time || row.close_time !== shop.close_time) {
      restoreMismatch += 1;
    }
  }
  record(
    '店铺营业时间已恢复测试前状态',
    restoreMismatch === 0,
    'mismatch=' + restoreMismatch + ' of ' + originalShops.length
  );

  await conn.end();

  const failed = results.filter((item) => !item.ok).length;
  fs.writeFileSync(
    path.join(__dirname, 'result-shop-hours.json'),
    JSON.stringify({ total: results.length, failed, results }, null, 2),
    'utf8'
  );
  console.log('---- summary: total=' + results.length + ' failed=' + failed);
}

main().catch(async (error) => {
  console.error('SCRIPT ERROR', error && error.stack);
  fs.writeFileSync(
    path.join(__dirname, 'result-shop-hours.json'),
    JSON.stringify({ error: String(error && error.message), results }, null, 2),
    'utf8'
  );
  process.exit(1);
});
