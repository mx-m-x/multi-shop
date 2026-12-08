// 第 19 轮：订单金额拆分与账务快照（自动化测试）
// 覆盖：纯函数公式/四舍五入/边界/非法输入 + 接口下单快照 + 规则修改 + 越权 +
//       历史快照不变 + 失败不留痕 + 字段可见性 + 审计日志。
// 结果：result-amount-split.json
const fs = require('fs');
const path = require('path');
const mysql = require('mysql2/promise');

const BASE = 'http://127.0.0.1:3000';
const TAG = '[TEST19]';
const results = [];

function record(name, ok, detail) {
  results.push({ name, ok: Boolean(ok), detail });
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

function errCode(res) {
  return res.body && res.body.data ? res.body.data.error_code || '' : '';
}

async function main() {
  require('dotenv').config({
    path: path.join(__dirname, '..', '.env')
  });

  const conn = await mysql.createConnection({
    host: process.env.DB_HOST || '127.0.0.1',
    user: process.env.DB_USER,
    password: process.env.DB_PASSWORD,
    database: process.env.DB_NAME
  });

  // ================= 0. 纯函数单元测试（不碰数据库）=================
  const pricing = require(path.join(__dirname, '..', 'services/pricing.js'));
  // 题目给的示例：商品 5000 分、包装费 200 分、配送费 300 分、抽佣 1000 基点、骑手费 200 分
  const sample = pricing.computeOrderAmounts(
    [{ unitPriceCents: 5000, quantity: 1 }],
    { packagingFeeCents: 200, deliveryFeeCents: 300, commissionRateBp: 1000, riderFeeCents: 200 }
  );

  record(
    'U1 示例：顾客实付 5500 = 5000 + 200 + 300',
    sample.payable_cents === 5500 && sample.goods_amount_cents === 5000,
    JSON.stringify(sample)
  );
  record('U2 示例：平台服务费 500（商品金额 10%）', sample.platform_fee_cents === 500, String(sample.platform_fee_cents));
  record('U3 示例：商家应结 4700 = 5000 + 200 − 500', sample.merchant_income_cents === 4700, String(sample.merchant_income_cents));
  record('U4 示例：骑手配送费 200（与配送费 300 分开）', sample.rider_fee_cents === 200 && sample.delivery_fee_cents === 300, JSON.stringify({ rider: sample.rider_fee_cents, delivery: sample.delivery_fee_cents }));
  record('U5 示例：规则版本为 v1', sample.fee_rule_version === 'v1', sample.fee_rule_version);

  // 四舍五入到分
  record('U6 抽佣四舍五入：33 × 50% = 16.5 → 17', pricing.computeCommissionCents(33, 5000) === 17, String(pricing.computeCommissionCents(33, 5000)));
  record('U7 抽佣四舍五入：1 × 50% = 0.5 → 1', pricing.computeCommissionCents(1, 5000) === 1, String(pricing.computeCommissionCents(1, 5000)));
  record('U8 抽佣四舍五入：100 × 3.34% = 3.34 → 3', pricing.computeCommissionCents(100, 334) === 3, String(pricing.computeCommissionCents(100, 334)));
  record('U9 抽佣四舍五入：100 × 3.35% = 3.35 → 3', pricing.computeCommissionCents(100, 335) === 3, String(pricing.computeCommissionCents(100, 335)));
  record('U10 抽佣四舍五入：100 × 3.36% = 3.36 → 3', pricing.computeCommissionCents(100, 336) === 3, String(pricing.computeCommissionCents(100, 336)));
  record('U11 抽佣四舍五入：100 × 3.5% = 3.5 → 4', pricing.computeCommissionCents(100, 350) === 4, String(pricing.computeCommissionCents(100, 350)));
  record('U12 抽佣 0 基点 → 0', pricing.computeCommissionCents(5000, 0) === 0, String(pricing.computeCommissionCents(5000, 0)));

  const full = pricing.computeOrderAmounts(
    [{ unitPriceCents: 5000, quantity: 1 }],
    { packagingFeeCents: 200, deliveryFeeCents: 0, commissionRateBp: 10000, riderFeeCents: 0 }
  );
  record(
    'U13 抽佣 10000 基点（100%）：平台费 = 商品金额，商家应结 = 包装费',
    full.platform_fee_cents === 5000 && full.merchant_income_cents === 200 && full.payable_cents === 5200,
    JSON.stringify(full)
  );

  const zero = pricing.computeOrderAmounts(
    [{ unitPriceCents: 1990, quantity: 3 }],
    { packagingFeeCents: 0, deliveryFeeCents: 0, commissionRateBp: 0, riderFeeCents: 0 }
  );
  record(
    'U14 全 0 规则：实付 = 商品金额，商家应结 = 商品金额，平台费 0',
    zero.payable_cents === 5970 && zero.merchant_income_cents === 5970 && zero.platform_fee_cents === 0,
    JSON.stringify(zero)
  );

  // 非负整数分校验
  record('U15 拒绝负数金额', pricing.parseCentsField(-1, '配送费').ok === false, 'negative');
  record('U16 拒绝浮点金额', pricing.parseCentsField(1.5, '配送费').ok === false, 'float');
  record('U17 拒绝字符串金额', pricing.parseCentsField('100', '配送费').ok === false, 'string');
  record('U18 拒绝超出 int unsigned 的金额', pricing.parseCentsField(4294967296, '配送费').ok === false, 'overflow');
  record('U19 接受 0 与正常整数', pricing.parseCentsField(0, '配送费').ok === true && pricing.parseCentsField(300, '配送费').value === 300, 'ok');
  record('U20 抽佣拒绝 10001 基点', pricing.parseCommissionRateBp(10001).ok === false, 'over');
  record('U21 抽佣拒绝负数', pricing.parseCommissionRateBp(-1).ok === false, 'negative');
  record('U22 抽佣拒绝浮点/字符串', pricing.parseCommissionRateBp(10.5).ok === false && pricing.parseCommissionRateBp('10').ok === false, 'type');
  record('U23 抽佣接受 0 与 10000 边界', pricing.parseCommissionRateBp(0).ok && pricing.parseCommissionRateBp(10000).ok, 'boundary');

  // 一致性校验：非法单价/数量必须抛错（不能算出一个「看起来正常」的快照）
  function expectThrow(fn, label) {
    try {
      fn();
      return false;
    } catch (error) {
      return true;
    }
  }

  record(
    'U24 单价为 0 / 负数时中止计算',
    expectThrow(() => pricing.computeOrderAmounts([{ unitPriceCents: 0, quantity: 1 }], {})) &&
      expectThrow(() => pricing.computeOrderAmounts([{ unitPriceCents: -5, quantity: 1 }], {}))
  );
  record(
    'U25 数量为小数 / 0 时中止计算',
    expectThrow(() => pricing.computeOrderAmounts([{ unitPriceCents: 100, quantity: 1.5 }], {})) &&
      expectThrow(() => pricing.computeOrderAmounts([{ unitPriceCents: 100, quantity: 0 }], {}))
  );
  record(
    'U26 规则里出现负数时中止计算',
    expectThrow(() => pricing.computeOrderAmounts([{ unitPriceCents: 100, quantity: 1 }], { packagingFeeCents: -1 }))
  );

  // ================= 接口测试 =================
  const tokens = {
    cust1: await login('cust01', 'cust123456'),
    cust2: await login('cust02', 'cust123456'),
    merchant: await login('merchant01', 'merchant123456'),
    merchant3: await login('merchant03', 'merchant123456'),
    rider1: await login('rider01', 'rider123456'),
    admin: await login('admin01', 'admin123456'),
    owner: await login('owner01', 'OwnerRbac2026!')
  };
  record('A1 测试账号登录成功', Object.values(tokens).every((t) => t), JSON.stringify(Object.keys(tokens).map((k) => (tokens[k] ? 1 : 0))));

  const SHOP_ID = 1;
  const createdOrderIds = [];

  const [shopBefore] = await conn.query(
    'SELECT id, packaging_fee_cents, delivery_fee_cents, commission_rate_bp, rider_fee_cents FROM shops WHERE id = ?',
    [SHOP_ID]
  );
  const [productBefore] = await conn.query(
    'SELECT id, price_cents, status FROM products WHERE shop_id = ? ORDER BY id LIMIT 1',
    [SHOP_ID]
  );
  const PRODUCT_ID = productBefore[0].id;
  const PRODUCT_PRICE = Number(productBefore[0].price_cents);

  async function setShopRules(rules) {
    await conn.query(
      'UPDATE shops SET packaging_fee_cents = ?, delivery_fee_cents = ?, commission_rate_bp = ?, rider_fee_cents = ? WHERE id = ?',
      [rules.packaging, rules.delivery, rules.commission, rules.rider, SHOP_ID]
    );
  }

  async function createOrder(custToken, extra) {
    const res = await request(
      'POST',
      '/api/orders',
      Object.assign(
        {
          shop_id: SHOP_ID,
          receiver_name: TAG + '收货人',
          receiver_phone: '13000009999',
          delivery_address: TAG + '地址',
          items: [{ product_id: PRODUCT_ID, quantity: 1 }]
        },
        extra || {}
      ),
      custToken
    );

    const id = res.body && res.body.data ? res.body.data.id : 0;
    if (id) createdOrderIds.push(id);
    return { res, id };
  }

  async function orderRow(orderId) {
    const [rows] = await conn.query(
      'SELECT total_cents, goods_amount_cents, packaging_fee_cents, delivery_fee_cents, discount_cents, ' +
        'commission_rate_bp, platform_fee_cents, merchant_income_cents, rider_fee_cents, fee_rule_version ' +
        'FROM orders WHERE id = ?',
      [orderId]
    );
    return rows[0];
  }

  try {
    // ---------- 全 0 规则：与旧行为一致 ----------
    await setShopRules({ packaging: 0, delivery: 0, commission: 0, rider: 0 });
    const zeroOrder = await createOrder(tokens.cust1);
    const zeroRow = await orderRow(zeroOrder.id);
    record(
      'A2 全 0 规则下单：实付 = 商品金额，费用全 0，版本 v1',
      zeroOrder.res.status === 200 &&
        zeroRow.total_cents === PRODUCT_PRICE &&
        zeroRow.goods_amount_cents === PRODUCT_PRICE &&
        zeroRow.platform_fee_cents === 0 &&
        zeroRow.merchant_income_cents === PRODUCT_PRICE &&
        zeroRow.rider_fee_cents === 0 &&
        zeroRow.fee_rule_version === 'v1',
      JSON.stringify(zeroRow)
    );

    // ---------- 正常公式 ----------
    await setShopRules({ packaging: 200, delivery: 300, commission: 1000, rider: 200 });
    const normalOrder = await createOrder(tokens.cust1);
    const expectedGoods = PRODUCT_PRICE;
    const expectedPlatform = Math.floor((expectedGoods * 1000 + 5000) / 10000);
    const normalRow = await orderRow(normalOrder.id);
    record(
      'A3 正常公式：实付 = 商品 + 包装 200 + 配送 300',
      normalRow.total_cents === expectedGoods + 500 &&
        normalRow.packaging_fee_cents === 200 &&
        normalRow.delivery_fee_cents === 300,
      JSON.stringify(normalRow)
    );
    record(
      'A4 平台服务费 = 商品金额 × 10%（不含包装与配送）',
      normalRow.platform_fee_cents === expectedPlatform,
      'actual=' + normalRow.platform_fee_cents + ' expected=' + expectedPlatform
    );
    record(
      'A5 商家应结 = 商品 + 包装 − 平台服务费',
      normalRow.merchant_income_cents === expectedGoods + 200 - expectedPlatform,
      'actual=' + normalRow.merchant_income_cents
    );
    record('A6 骑手配送费冻结 200，且与配送费 300 分开', normalRow.rider_fee_cents === 200 && normalRow.delivery_fee_cents === 300, JSON.stringify({ rider: normalRow.rider_fee_cents, delivery: normalRow.delivery_fee_cents }));
    record('A7 首版优惠恒为 0', normalRow.discount_cents === 0, String(normalRow.discount_cents));
    record(
      'A8 下单响应带顾客视角费用明细',
      normalOrder.res.body.data.fees &&
        normalOrder.res.body.data.fees.payable_cents === normalRow.total_cents &&
        normalOrder.res.body.data.fees.goods_amount_cents === normalRow.goods_amount_cents &&
        normalOrder.res.body.data.fees.platform_fee_cents === undefined,
      JSON.stringify(normalOrder.res.body.data.fees)
    );

    // ---------- 前端伪造费用字段无效 ----------
    const forgedOrder = await createOrder(tokens.cust1, {
      total_cents: 1,
      goods_amount_cents: 1,
      packaging_fee_cents: 0,
      delivery_fee_cents: 0,
      platform_fee_cents: 0,
      merchant_income_cents: 999999,
      rider_fee_cents: 999999,
      commission_rate_bp: 0,
      discount_cents: 100000
    });
    const forgedRow = await orderRow(forgedOrder.id);
    record(
      'A9 前端伪造所有费用字段均无效（仍按库里规则计算）',
      forgedRow.total_cents === normalRow.total_cents &&
        forgedRow.platform_fee_cents === normalRow.platform_fee_cents &&
        forgedRow.merchant_income_cents === normalRow.merchant_income_cents &&
        forgedRow.rider_fee_cents === 200 &&
        forgedRow.discount_cents === 0,
      JSON.stringify(forgedRow)
    );

    // ---------- 事务内使用最新规则 ----------
    await setShopRules({ packaging: 100, delivery: 400, commission: 500, rider: 150 });
    const freshOrder = await createOrder(tokens.cust2);
    const freshRow = await orderRow(freshOrder.id);
    record(
      'A10 下单使用事务内的最新规则（改完立刻生效）',
      freshRow.packaging_fee_cents === 100 &&
        freshRow.delivery_fee_cents === 400 &&
        freshRow.rider_fee_cents === 150 &&
        freshRow.commission_rate_bp === 500 &&
        freshRow.total_cents === PRODUCT_PRICE + 500,
      JSON.stringify(freshRow)
    );

    // ---------- 改规则不影响历史快照 ----------
    await setShopRules({ packaging: 900, delivery: 900, commission: 9000, rider: 900 });
    const afterChangeRow = await orderRow(freshOrder.id);
    record(
      'A11 下单后改规则不影响历史订单快照',
      afterChangeRow.packaging_fee_cents === 100 &&
        afterChangeRow.delivery_fee_cents === 400 &&
        afterChangeRow.commission_rate_bp === 500 &&
        afterChangeRow.rider_fee_cents === 150 &&
        afterChangeRow.total_cents === freshRow.total_cents,
      JSON.stringify(afterChangeRow)
    );

    // ---------- 商品改价不影响历史快照 ----------
    await conn.query('UPDATE products SET price_cents = ? WHERE id = ?', [PRODUCT_PRICE + 1000, PRODUCT_ID]);
    const afterPriceRow = await orderRow(freshOrder.id);
    record(
      'A12 下单后商品改价不影响历史 goods_amount',
      afterPriceRow.goods_amount_cents === freshRow.goods_amount_cents &&
        afterPriceRow.total_cents === freshRow.total_cents,
      JSON.stringify({ before: freshRow.goods_amount_cents, after: afterPriceRow.goods_amount_cents })
    );
    await conn.query('UPDATE products SET price_cents = ? WHERE id = ?', [PRODUCT_PRICE, PRODUCT_ID]);

    // ---------- 商家包装费 ----------
    const shopDetailBefore = await request('GET', '/api/merchant/shops', undefined, tokens.merchant);
    record(
      'M1 商家能看到自己店铺的平台费用规则（只读）',
      shopDetailBefore.status === 200 &&
        shopDetailBefore.body.data[0].packaging_fee_cents !== undefined &&
        shopDetailBefore.body.data[0].delivery_fee_cents !== undefined &&
        shopDetailBefore.body.data[0].commission_rate_bp !== undefined &&
        shopDetailBefore.body.data[0].rider_fee_cents !== undefined,
      JSON.stringify(shopDetailBefore.body.data[0])
    );

    const shopNow = shopDetailBefore.body.data[0];
    const upd = await request(
      'PUT',
      '/api/merchant/shops/' + SHOP_ID,
      {
        name: shopNow.name,
        address: shopNow.address || '',
        phone: shopNow.phone || '',
        status: shopNow.status,
        open_time: '',
        close_time: '',
        packaging_fee_cents: 250,
        // 商家试图顺手改平台规则：这些字段必须被忽略
        delivery_fee_cents: 99999,
        commission_rate_bp: 10000,
        rider_fee_cents: 99999
      },
      tokens.merchant
    );
    const [shopAfterMerchant] = await conn.query(
      'SELECT packaging_fee_cents, delivery_fee_cents, commission_rate_bp, rider_fee_cents FROM shops WHERE id = ?',
      [SHOP_ID]
    );
    record(
      'M2 商家可以修改自己店铺的包装费',
      upd.status === 200 && shopAfterMerchant[0].packaging_fee_cents === 250,
      'status=' + upd.status + ' row=' + JSON.stringify(shopAfterMerchant[0])
    );
    record(
      'M3 商家改不了配送费 / 抽佣 / 骑手配送费（被忽略）',
      shopAfterMerchant[0].delivery_fee_cents === 900 &&
        shopAfterMerchant[0].commission_rate_bp === 9000 &&
        shopAfterMerchant[0].rider_fee_cents === 900,
      JSON.stringify(shopAfterMerchant[0])
    );

    const updBad = await request(
      'PUT',
      '/api/merchant/shops/' + SHOP_ID,
      Object.assign({}, { name: shopNow.name, address: '', phone: '', status: 'online', open_time: '', close_time: '' }, { packaging_fee_cents: -5 }),
      tokens.merchant
    );
    record('M4 包装费负数被拒（400）', updBad.status === 400, 'status=' + updBad.status);

    const updBad2 = await request(
      'PUT',
      '/api/merchant/shops/' + SHOP_ID,
      Object.assign({}, { name: shopNow.name, address: '', phone: '', status: 'online', open_time: '', close_time: '' }, { packaging_fee_cents: 1.5 }),
      tokens.merchant
    );
    record('M5 包装费浮点数被拒（400）', updBad2.status === 400, 'status=' + updBad2.status);

    const cross = await request(
      'PUT',
      '/api/merchant/shops/' + SHOP_ID,
      { name: '越权改名', address: '', phone: '', status: 'online', open_time: '', close_time: '', packaging_fee_cents: 1 },
      tokens.merchant3
    );
    record('M6 商家不能修改别人店铺（403）', cross.status === 403, 'status=' + cross.status);

    // ---------- 管理员平台规则 ----------
    const noPerm = await request('PATCH', '/api/admin/shops/' + SHOP_ID + '/fee-rules', { delivery_fee_cents: 100 }, tokens.merchant);
    record('P1 商家不能调用平台费用规则接口（403）', noPerm.status === 403, 'status=' + noPerm.status);

    for (const [label, token] of [['顾客', tokens.cust1], ['骑手', tokens.rider1]]) {
      const res = await request('PATCH', '/api/admin/shops/' + SHOP_ID + '/fee-rules', { delivery_fee_cents: 100 }, token);
      record('P2 ' + label + '不能调用平台费用规则接口（403）', res.status === 403, 'status=' + res.status);
    }

    const listDenied = await request('GET', '/api/admin/shop-fees', undefined, tokens.cust1);
    record('P3 顾客不能读平台费用规则列表（403）', listDenied.status === 403, 'status=' + listDenied.status);

    const badValues = [
      ['负数', { delivery_fee_cents: -1 }],
      ['浮点', { delivery_fee_cents: 12.5 }],
      ['字符串', { delivery_fee_cents: '100' }],
      ['超范围', { delivery_fee_cents: 4294967296 }],
      ['抽佣超 10000', { commission_rate_bp: 10001 }],
      ['抽佣负数', { commission_rate_bp: -1 }],
      ['抽佣浮点', { commission_rate_bp: 10.5 }]
    ];
    let allRejected = true;
    const rejectedDetail = [];
    for (const [label, payload] of badValues) {
      const res = await request('PATCH', '/api/admin/shops/' + SHOP_ID + '/fee-rules', payload, tokens.admin);
      if (res.status !== 400) {
        allRejected = false;
        rejectedDetail.push(label + '->' + res.status);
      }
    }
    record('P4 非法费用/抽佣取值全部被拒（400）', allRejected, rejectedDetail.join(','));

    const emptyPatch = await request('PATCH', '/api/admin/shops/' + SHOP_ID + '/fee-rules', {}, tokens.admin);
    record('P5 什么都不提交时返回 400（不伪造成功）', emptyPatch.status === 400, 'status=' + emptyPatch.status);

    const applyFee = await request(
      'PATCH',
      '/api/admin/shops/' + SHOP_ID + '/fee-rules',
      { delivery_fee_cents: 350, commission_rate_bp: 800, rider_fee_cents: 180, reason: TAG + '调整平台费用' },
      tokens.admin
    );
    const [shopAfterAdmin] = await conn.query(
      'SELECT packaging_fee_cents, delivery_fee_cents, commission_rate_bp, rider_fee_cents FROM shops WHERE id = ?',
      [SHOP_ID]
    );
    record(
      'P6 管理员可设置配送费/抽佣/骑手配送费',
      applyFee.status === 200 &&
        shopAfterAdmin[0].delivery_fee_cents === 350 &&
        shopAfterAdmin[0].commission_rate_bp === 800 &&
        shopAfterAdmin[0].rider_fee_cents === 180,
      'status=' + applyFee.status + ' row=' + JSON.stringify(shopAfterAdmin[0])
    );
    record(
      'P7 管理员改不了商家的包装费',
      shopAfterAdmin[0].packaging_fee_cents === 250,
      String(shopAfterAdmin[0].packaging_fee_cents)
    );

    const [auditRows] = await conn.query(
      "SELECT action, target_type, target_id, reason, detail_json FROM audit_logs WHERE action = 'shop:fee-rules' ORDER BY id DESC LIMIT 1"
    );
    record(
      'P8 管理员修改费用写入审计日志（含前后数值）',
      auditRows.length === 1 &&
        auditRows[0].target_type === 'shop' &&
        String(auditRows[0].target_id) === String(SHOP_ID) &&
        String(auditRows[0].detail_json || '').indexOf('delivery_fee_cents') >= 0,
      auditRows.length ? JSON.stringify(auditRows[0]).slice(0, 160) : 'no row'
    );

    const feeList = await request('GET', '/api/admin/shop-fees?page=1&page_size=20', undefined, tokens.admin);
    record(
      'P9 管理员可以按店铺查看费用规则列表',
      feeList.status === 200 && Array.isArray(feeList.body.data.list) && feeList.body.data.list.length > 0,
      'status=' + feeList.status
    );

    // ---------- 字段可见性 ----------
    const rulesNow = { packaging: 250, delivery: 350, commission: 800, rider: 180 };
    const visibleOrder = await createOrder(tokens.cust1);
    const visibleRow = await orderRow(visibleOrder.id);

    const custDetail = await request('GET', '/api/orders/' + visibleOrder.id, undefined, tokens.cust1);
    const custFees = custDetail.body && custDetail.body.data ? custDetail.body.data.fees : null;
    record(
      'V1 顾客订单详情看到商品金额/包装费/配送费/实付',
      custDetail.status === 200 &&
        custFees &&
        custFees.goods_amount_cents === visibleRow.goods_amount_cents &&
        custFees.packaging_fee_cents === rulesNow.packaging &&
        custFees.delivery_fee_cents === rulesNow.delivery &&
        custFees.payable_cents === visibleRow.total_cents,
      JSON.stringify(custFees)
    );
    record(
      'V2 顾客看不到平台抽佣与商家应结',
      custFees && custFees.platform_fee_cents === undefined && custFees.merchant_income_cents === undefined,
      JSON.stringify(custFees)
    );

    const merchantDetail = await request('GET', '/api/merchant/orders/' + visibleOrder.id, undefined, tokens.merchant);
    const accounting = merchantDetail.body && merchantDetail.body.data ? merchantDetail.body.data.accounting : null;
    record(
      'V3 商家订单详情看到商品金额/包装费/平台服务费/商家应结',
      merchantDetail.status === 200 &&
        accounting &&
        accounting.goods_amount_cents === visibleRow.goods_amount_cents &&
        accounting.packaging_fee_cents === rulesNow.packaging &&
        accounting.platform_fee_cents === visibleRow.platform_fee_cents &&
        accounting.merchant_income_cents === visibleRow.merchant_income_cents,
      JSON.stringify(accounting)
    );
    record(
      'V4 商家看不到骑手配送费',
      accounting && accounting.rider_fee_cents === undefined,
      JSON.stringify(accounting)
    );

    const otherMerchant = await request('GET', '/api/merchant/orders/' + visibleOrder.id, undefined, tokens.merchant3);
    record('V5 商家 A/B 隔离：别的商家看不到该订单账务（403）', otherMerchant.status === 403, 'status=' + otherMerchant.status);

    const riderTasks = await request('GET', '/api/rider/tasks', undefined, tokens.rider1);
    record(
      'V6 骑手任务接口的订单字段带冻结的 rider_fee_cents',
      riderTasks.status === 200 &&
        Array.isArray(riderTasks.body.data.available) &&
        riderTasks.body.data.available.every((o) => o.rider_fee_cents !== undefined),
      'status=' + riderTasks.status
    );

    const adminDetail = await request(
      'GET',
      '/api/super-admin/orders/' + visibleOrder.id + '?reason=test19',
      undefined,
      tokens.owner
    );
    const adminOrder = adminDetail.body && adminDetail.body.data ? adminDetail.body.data : null;
    const adminFees = adminOrder ? adminOrder.fees : null;
    record(
      'V7 管理员订单排查看到完整费用快照',
      adminDetail.status === 200 &&
        adminFees &&
        adminFees.goods_amount_cents === visibleRow.goods_amount_cents &&
        adminFees.platform_fee_cents === visibleRow.platform_fee_cents &&
        adminFees.merchant_income_cents === visibleRow.merchant_income_cents &&
        adminFees.rider_fee_cents === visibleRow.rider_fee_cents &&
        adminFees.fee_rule_version === 'v1',
      adminFees ? JSON.stringify(adminFees) : 'no fees'
    );

    const custForbid = await request('GET', '/api/super-admin/orders/' + visibleOrder.id, undefined, tokens.cust1);
    record('V8 顾客不能读管理员订单排查接口（403）', custForbid.status === 403, 'status=' + custForbid.status);

    // ---------- 下单失败不留痕 ----------
    const [beforeFail] = await conn.query(
      "SELECT (SELECT COUNT(*) FROM orders) o, (SELECT COUNT(*) FROM order_status_logs) l"
    );
    await conn.query("UPDATE products SET status = 'off_sale' WHERE id = ?", [PRODUCT_ID]);
    const failOrder = await createOrder(tokens.cust1);
    await conn.query("UPDATE products SET status = ? WHERE id = ?", [productBefore[0].status, PRODUCT_ID]);
    const [afterFail] = await conn.query(
      "SELECT (SELECT COUNT(*) FROM orders) o, (SELECT COUNT(*) FROM order_status_logs) l"
    );
    record(
      'F1 下单失败（商品下架）不产生订单与状态日志',
      failOrder.res.status === 409 &&
        Number(afterFail[0].o) === Number(beforeFail[0].o) &&
        Number(afterFail[0].l) === Number(beforeFail[0].l),
      'status=' + failOrder.res.status + ' orders ' + beforeFail[0].o + '->' + afterFail[0].o
    );
    record('F2 下单失败的响应带明确错误码', errCode(failOrder.res) === 'PRODUCT_OFF_SHELF', errCode(failOrder.res));

    // ---------- 历史订单兼容 ----------
    const [legacyRows] = await conn.query(
      "SELECT id, total_cents, goods_amount_cents, merchant_income_cents, fee_rule_version, packaging_fee_cents, platform_fee_cents FROM orders WHERE fee_rule_version = 'legacy_v0' LIMIT 5"
    );
    record(
      'H1 历史订单迁移：goods_amount = 原总额、费用为 0、版本 legacy_v0',
      legacyRows.length > 0 &&
        legacyRows.every(
          (r) =>
            r.goods_amount_cents === r.total_cents &&
            r.merchant_income_cents === r.total_cents &&
            r.packaging_fee_cents === 0 &&
            r.platform_fee_cents === 0
        ),
      JSON.stringify(legacyRows.slice(0, 2))
    );
  } finally {
    // ---------- 清理 ----------
    await conn.query(
      'UPDATE shops SET packaging_fee_cents = ?, delivery_fee_cents = ?, commission_rate_bp = ?, rider_fee_cents = ? WHERE id = ?',
      [
        shopBefore[0].packaging_fee_cents,
        shopBefore[0].delivery_fee_cents,
        shopBefore[0].commission_rate_bp,
        shopBefore[0].rider_fee_cents,
        SHOP_ID
      ]
    );
    await conn.query('UPDATE products SET price_cents = ?, status = ? WHERE id = ?', [
      PRODUCT_PRICE,
      productBefore[0].status,
      PRODUCT_ID
    ]);

    if (createdOrderIds.length > 0) {
      const ph = createdOrderIds.map(() => '?').join(', ');
      await conn.query('DELETE FROM order_status_logs WHERE order_id IN (' + ph + ')', createdOrderIds);
      await conn.query('DELETE FROM order_items WHERE order_id IN (' + ph + ')', createdOrderIds);
      await conn.query('DELETE FROM orders WHERE id IN (' + ph + ')', createdOrderIds);
    }

    const [left] = await conn.query('SELECT COUNT(*) AS c FROM orders WHERE receiver_name LIKE ?', [TAG + '%']);
    record('Z1 测试订单已清理', Number(left[0].c) === 0, 'leftover=' + left[0].c);

    const [shopNow2] = await conn.query(
      'SELECT packaging_fee_cents, delivery_fee_cents, commission_rate_bp, rider_fee_cents FROM shops WHERE id = ?',
      [SHOP_ID]
    );
    record(
      'Z2 店铺费用规则已还原',
      shopNow2[0].packaging_fee_cents === shopBefore[0].packaging_fee_cents &&
        shopNow2[0].delivery_fee_cents === shopBefore[0].delivery_fee_cents &&
        shopNow2[0].commission_rate_bp === shopBefore[0].commission_rate_bp &&
        shopNow2[0].rider_fee_cents === shopBefore[0].rider_fee_cents,
      JSON.stringify(shopNow2[0])
    );

    await conn.end();

    const failed = results.filter((item) => !item.ok).length;
    fs.writeFileSync(
      path.join(__dirname, 'result-amount-split.json'),
      JSON.stringify({ total: results.length, failed, results }, null, 2),
      'utf8'
    );
    console.log('---- summary: total=' + results.length + ' failed=' + failed);
  }
}

main().catch((error) => {
  console.error('SCRIPT ERROR', error && error.stack);
  fs.writeFileSync(
    path.join(__dirname, 'result-amount-split.json'),
    JSON.stringify({ error: String(error && error.message), results }, null, 2),
    'utf8'
  );
  process.exit(1);
});
