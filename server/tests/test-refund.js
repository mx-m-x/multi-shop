// 第 20 轮：商家接单前拒单 + 顾客已支付未接单取消 + 全额退款记录（开发模拟退款闭环）
// 结果：result-refund.json
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const mysql = require('mysql2/promise');

const BASE = 'http://127.0.0.1:3000';
const PROD_PORT = 3015;
const PROD_BASE = 'http://127.0.0.1:' + PROD_PORT;
const TAG = '[TEST20]';
const results = [];

function record(name, ok, detail) {
  results.push({ name, ok: Boolean(ok), detail });
  console.log((ok ? 'PASS ' : 'FAIL ') + name + (ok ? '' : ' :: ' + detail));
}

async function request(base, method, urlPath, body, token) {
  const headers = { 'content-type': 'application/json' };
  if (token) headers.authorization = 'Bearer ' + token;
  const sendBody = body !== undefined && method !== 'GET' && method !== 'HEAD';

  const response = await fetch(base + urlPath, {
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
  const res = await request(BASE, 'POST', '/api/auth/login', { username, password });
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

  const [pf] = await conn.query(
    'SELECT id, price_cents, status FROM products WHERE shop_id = 1 AND status = ? ORDER BY id LIMIT 1',
    ['on_sale']
  );
  const PRODUCT_ID = pf[0].id;
  const PRODUCT_PRICE = Number(pf[0].price_cents);
  const SHOP_ID = 1;

  const [shop] = await conn.query(
    'SELECT packaging_fee_cents, delivery_fee_cents, commission_rate_bp, rider_fee_cents FROM shops WHERE id = ?',
    [SHOP_ID]
  );
  const createdOrderIds = [];

  // 造一笔订单；paid=true 时走模拟支付
  async function makeOrder(custToken, paid) {
    const res = await request(BASE, 'POST', '/api/orders', {
      shop_id: SHOP_ID,
      receiver_name: TAG + '收货人',
      receiver_phone: '13000006666',
      delivery_address: TAG + '地址',
      items: [{ product_id: PRODUCT_ID, quantity: 1 }]
    }, custToken);

    const id = res.body && res.body.data ? res.body.data.id : 0;
    if (!id) {
      return { id: 0, total: 0 };
    }

    createdOrderIds.push(id);

    if (paid) {
      await request(BASE, 'POST', '/api/dev/orders/' + id + '/pay', {}, custToken);
    }

    const [rows] = await conn.query(
      'SELECT total_cents, goods_amount_cents, packaging_fee_cents, delivery_fee_cents, platform_fee_cents, ' +
        'merchant_income_cents, rider_fee_cents, status FROM orders WHERE id = ?',
      [id]
    );

    return { id, total: Number(rows[0].total_cents), snapshot: rows[0] };
  }

  async function orderRow(orderId) {
    const [rows] = await conn.query('SELECT * FROM orders WHERE id = ?', [orderId]);
    return rows[0];
  }

  async function refundsOf(orderId) {
    const [rows] = await conn.query(
      'SELECT * FROM refund_requests WHERE order_id = ? ORDER BY id',
      [orderId]
    );
    return rows;
  }

  async function logsOf(orderId) {
    const [rows] = await conn.query(
      'SELECT from_status, to_status, actor_type, reason FROM order_status_logs WHERE order_id = ? ORDER BY id',
      [orderId]
    );
    return rows;
  }

  let prodServer = null;

  try {
    // 平台规则先置为可用值（包装 200 / 配送 300 / 抽佣 1000bp / 骑手费 200）
    await conn.query(
      'UPDATE shops SET packaging_fee_cents = 200, delivery_fee_cents = 300, commission_rate_bp = 1000, rider_fee_cents = 200 WHERE id = ?',
      [SHOP_ID]
    );

    // ================= 1. 未支付取消不产生退款 =================
    const unpaid = await makeOrder(tokens.cust1, false);
    let res = await request(BASE, 'POST', '/api/orders/' + unpaid.id + '/cancel', {}, tokens.cust1);
    const unpaidRefunds = await refundsOf(unpaid.id);
    record(
      'T1 未支付取消仍然成功且不产生退款记录',
      res.status === 200 && res.body.data.refund === null && unpaidRefunds.length === 0,
      'status=' + res.status + ' refunds=' + unpaidRefunds.length
    );

    // 重复取消（未支付路径）保持原有拒绝语义
    res = await request(BASE, 'POST', '/api/orders/' + unpaid.id + '/cancel', {}, tokens.cust1);
    record('T2 未支付订单重复取消仍被拒绝（400）', res.status === 400, 'status=' + res.status);

    // ================= 2. 已支付未接单：顾客取消 =================
    const paid1 = await makeOrder(tokens.cust1, true);
    res = await request(BASE, 'POST', '/api/orders/' + paid1.id + '/cancel', { reason: TAG + '不想要了' }, tokens.cust1);
    const paid1Refunds = await refundsOf(paid1.id);
    const paid1Row = await orderRow(paid1.id);
    record(
      'T3 已支付未接单顾客取消成功',
      res.status === 200 && paid1Row.status === 'cancelled' && paid1Row.cancel_reason === 'customer_paid_cancel',
      'status=' + res.status + ' order=' + paid1Row.status + '/' + paid1Row.cancel_reason
    );
    record(
      'T4 生成一笔全额退款，金额等于订单实付',
      paid1Refunds.length === 1 &&
        Number(paid1Refunds[0].amount_cents) === paid1.total &&
        paid1Refunds[0].refund_type === 'full',
      JSON.stringify(paid1Refunds.map((r) => ({ amount: r.amount_cents, type: r.refund_type })))
    );
    record(
      'T5 退款记录带发起人类型与开发模拟渠道',
      paid1Refunds.length === 1 &&
        paid1Refunds[0].initiator_type === 'customer' &&
        paid1Refunds[0].channel === 'dev_mock' &&
        paid1Refunds[0].status === 'pending',
      JSON.stringify({ initiator: paid1Refunds[0] && paid1Refunds[0].initiator_type, channel: paid1Refunds[0] && paid1Refunds[0].channel, status: paid1Refunds[0] && paid1Refunds[0].status })
    );
    record(
      'T6 反向账务：顾客应退=实付、商家应结冲回、平台费冲回、配送费冲回、骑手费为 0',
      paid1Refunds.length === 1 &&
        Number(paid1Refunds[0].reversal_customer_cents) === paid1.total &&
        Number(paid1Refunds[0].reversal_merchant_income_cents) === Number(paid1.snapshot.merchant_income_cents) &&
        Number(paid1Refunds[0].reversal_platform_fee_cents) === Number(paid1.snapshot.platform_fee_cents) &&
        Number(paid1Refunds[0].reversal_delivery_fee_cents) === Number(paid1.snapshot.delivery_fee_cents) &&
        Number(paid1Refunds[0].reversal_rider_fee_cents) === 0 &&
        Number(paid1Refunds[0].rider_fee_incurred) === 0,
      JSON.stringify(paid1Refunds[0] && {
        customer: paid1Refunds[0].reversal_customer_cents,
        merchant: paid1Refunds[0].reversal_merchant_income_cents,
        platform: paid1Refunds[0].reversal_platform_fee_cents,
        delivery: paid1Refunds[0].reversal_delivery_fee_cents,
        rider: paid1Refunds[0].reversal_rider_fee_cents,
        incurred: paid1Refunds[0].rider_fee_incurred
      })
    );
    record(
      'T7 状态日志记录顾客身份与 customer_paid_cancel',
      (await logsOf(paid1.id)).some(
        (l) => l.to_status === 'cancelled' && l.actor_type === 'customer' && l.reason === 'customer_paid_cancel'
      ),
      JSON.stringify(await logsOf(paid1.id))
    );
    record(
      'T8 原订单费用快照未被退款改写',
      Number(paid1Row.total_cents) === Number(paid1.snapshot.total_cents) &&
        Number(paid1Row.goods_amount_cents) === Number(paid1.snapshot.goods_amount_cents) &&
        Number(paid1Row.platform_fee_cents) === Number(paid1.snapshot.platform_fee_cents) &&
        Number(paid1Row.merchant_income_cents) === Number(paid1.snapshot.merchant_income_cents) &&
        Number(paid1Row.rider_fee_cents) === Number(paid1.snapshot.rider_fee_cents),
      JSON.stringify({ total: paid1Row.total_cents, goods: paid1Row.goods_amount_cents })
    );

    // ================= 3. 重复取消幂等 =================
    res = await request(BASE, 'POST', '/api/orders/' + paid1.id + '/cancel', {}, tokens.cust1);
    const paid1RefundsAgain = await refundsOf(paid1.id);
    record(
      'T9 顾客重复取消不产生重复退款（返回当前结果）',
      res.status === 200 &&
        res.body.data.already_cancelled === true &&
        res.body.data.refund &&
        paid1RefundsAgain.length === 1,
      'status=' + res.status + ' refunds=' + paid1RefundsAgain.length
    );

    // ================= 4. 商家拒单 =================
    const paid2 = await makeOrder(tokens.cust1, true);
    res = await request(BASE, 'POST', '/api/merchant/orders/' + paid2.id + '/reject', {}, tokens.merchant);
    record('T10 商家拒单必须填写理由（400）', res.status === 400, 'status=' + res.status);

    res = await request(BASE, 'POST', '/api/merchant/orders/' + paid2.id + '/reject', { reason: TAG + '暂时做不了' }, tokens.merchant);
    const paid2Row = await orderRow(paid2.id);
    const paid2Refunds = await refundsOf(paid2.id);
    record(
      'T11 商家拒单成功：订单取消 + 原因 merchant_rejected',
      res.status === 200 && paid2Row.status === 'cancelled' && paid2Row.cancel_reason === 'merchant_rejected',
      'status=' + res.status + ' order=' + paid2Row.status + '/' + paid2Row.cancel_reason
    );
    record(
      'T12 拒单生成全额退款，发起人为商家',
      paid2Refunds.length === 1 &&
        Number(paid2Refunds[0].amount_cents) === paid2.total &&
        paid2Refunds[0].initiator_type === 'merchant' &&
        paid2Refunds[0].reason.indexOf('暂时做不了') >= 0,
      JSON.stringify(paid2Refunds[0] && { amount: paid2Refunds[0].amount_cents, initiator: paid2Refunds[0].initiator_type })
    );
    record(
      'T13 拒单写审计日志',
      (await (async () => {
        const [rows] = await conn.query(
          "SELECT target_id, target_type FROM audit_logs WHERE action = 'order:merchant-reject' AND target_id = ? ORDER BY id DESC LIMIT 1",
          [String(paid2.id)]
        );
        return rows;
      })()).length === 1,
      'audit'
    );

    // 商家重复拒单
    res = await request(BASE, 'POST', '/api/merchant/orders/' + paid2.id + '/reject', { reason: TAG + '再拒一次' }, tokens.merchant);
    const paid2RefundsAgain = await refundsOf(paid2.id);
    record(
      'T14 商家重复拒单不产生重复退款',
      (res.status === 200 || res.status === 409) && paid2RefundsAgain.length === 1,
      'status=' + res.status + ' refunds=' + paid2RefundsAgain.length
    );

    // ================= 5. 越权 =================
    const paid3 = await makeOrder(tokens.cust1, true);
    res = await request(BASE, 'POST', '/api/orders/' + paid3.id + '/cancel', {}, tokens.cust2);
    record('T15 顾客不能取消别人的订单（403）', res.status === 403, 'status=' + res.status);

    res = await request(BASE, 'POST', '/api/merchant/orders/' + paid3.id + '/reject', { reason: TAG + '越权' }, tokens.merchant3);
    record('T16 商家 A 不能拒商家 B 的订单（403）', res.status === 403, 'status=' + res.status);

    res = await request(BASE, 'POST', '/api/orders/' + paid3.id + '/cancel', {}, tokens.rider1);
    record('T17 骑手不能冒用顾客取消（403）', res.status === 403, 'status=' + res.status);

    // ================= 6. 商家已接单后两个入口都拒绝 =================
    res = await request(BASE, 'POST', '/api/merchant/orders/' + paid3.id + '/accept', {}, tokens.merchant);
    record('T18 商家接单成功（进入制作中）', res.status === 200, 'status=' + res.status);

    res = await request(BASE, 'POST', '/api/orders/' + paid3.id + '/cancel', {}, tokens.cust1);
    record(
      'T19 已接单后顾客不能取消（409 + ORDER_NOT_CANCELLABLE）',
      res.status === 409 && errCode(res) === 'ORDER_NOT_CANCELLABLE',
      'status=' + res.status + ' code=' + errCode(res)
    );

    res = await request(BASE, 'POST', '/api/merchant/orders/' + paid3.id + '/reject', { reason: TAG + '制作后再拒' }, tokens.merchant);
    record(
      'T20 已接单后商家不能再拒单（409 + ORDER_NOT_REJECTABLE）',
      res.status === 409 && errCode(res) === 'ORDER_NOT_REJECTABLE',
      'status=' + res.status + ' code=' + errCode(res)
    );

    const paid3Row = await orderRow(paid3.id);
    record(
      'T21 被拒绝的两次操作没有改动订单与退款记录',
      paid3Row.status === 'preparing' && (await refundsOf(paid3.id)).length === 0,
      'status=' + paid3Row.status
    );

    // ================= 7. 前端伪造金额无效 =================
    const paid4 = await makeOrder(tokens.cust1, true);
    res = await request(
      BASE,
      'POST',
      '/api/orders/' + paid4.id + '/cancel',
      { amount_cents: 1, refund_amount_cents: 1, total_cents: 1, refund_type: 'partial', status: 'success' },
      tokens.cust1
    );
    const paid4Refunds = await refundsOf(paid4.id);
    record(
      'T22 前端伪造退款金额/类型/状态均无效',
      res.status === 200 &&
        paid4Refunds.length === 1 &&
        Number(paid4Refunds[0].amount_cents) === paid4.total &&
        paid4Refunds[0].refund_type === 'full' &&
        paid4Refunds[0].status === 'pending',
      JSON.stringify(paid4Refunds[0] && { amount: paid4Refunds[0].amount_cents, type: paid4Refunds[0].refund_type, status: paid4Refunds[0].status })
    );

    // ================= 8. 开发模拟退款 =================
    res = await request(BASE, 'POST', '/api/dev/orders/' + paid4.id + '/refund', {}, tokens.cust1);
    record(
      'T23 开发模拟退款可以完成 success（标注为模拟）',
      res.status === 200 &&
        res.body.data.refund.status === 'success' &&
        res.body.data.refund.channel === 'dev_mock' &&
        res.body.data.refund.status_text.indexOf('模拟') >= 0 &&
        res.body.data.refund.is_simulated === true,
      JSON.stringify(res.body && res.body.data && res.body.data.refund)
    );

    res = await request(BASE, 'POST', '/api/dev/orders/' + paid4.id + '/refund', {}, tokens.cust1);
    const paid4Done = await refundsOf(paid4.id);
    record(
      'T24 模拟退款幂等：重复调用不重复生成退款，状态仍 success',
      res.status === 200 && res.body.data.changed === false && paid4Done.length === 1 && paid4Done[0].status === 'success',
      'status=' + res.status + ' changed=' + (res.body.data && res.body.data.changed) + ' refunds=' + paid4Done.length
    );
    record(
      'T25 已成功的退款不会被反向账务重复记账',
      Number(paid4Done[0].reversal_customer_cents) === paid4.total &&
        Number(paid4Done[0].reversal_merchant_income_cents) === Number(paid4.snapshot.merchant_income_cents),
      JSON.stringify({ customer: paid4Done[0].reversal_customer_cents })
    );

    // 未支付订单没有退款可模拟
    const unpaid2 = await makeOrder(tokens.cust1, false);
    res = await request(BASE, 'POST', '/api/dev/orders/' + unpaid2.id + '/refund', {}, tokens.cust1);
    record('T26 没有退款记录的订单模拟退款返回 404', res.status === 404, 'status=' + res.status);

    // ================= 9. 顾客详情能看到退款 =================
    res = await request(BASE, 'GET', '/api/orders/' + paid4.id, undefined, tokens.cust1);
    const detail = res.body && res.body.data ? res.body.data : {};
    record(
      'T27 顾客订单详情返回取消原因、退款金额、状态与退款单号',
      res.status === 200 &&
        detail.refund &&
        detail.refund.amount_cents === paid4.total &&
        detail.refund.status === 'success' &&
        typeof detail.refund.refund_no === 'string' &&
        detail.refund.refund_no.length > 0 &&
        String((detail.order && detail.order.cancel_reason_text) || '').indexOf('退款') >= 0,
      JSON.stringify(detail.refund)
    );

    // 商家能看到已取消订单与退款状态
    res = await request(BASE, 'GET', '/api/merchant/orders?scope=cancelled&page=1&page_size=20', undefined, tokens.merchant);
    const cancelledList = (res.body && res.body.data && res.body.data.list) || [];
    const paid2InList = cancelledList.find((o) => o.id === paid2.id);
    record(
      'T28 商家「已取消」分组能看到被拒单的订单与退款状态',
      res.status === 200 && Boolean(paid2InList) && paid2InList.refund_status !== null && paid2InList.cancel_reason === 'merchant_rejected',
      JSON.stringify(paid2InList || null)
    );

    res = await request(BASE, 'GET', '/api/merchant/orders/' + paid2.id, undefined, tokens.merchant);
    record(
      'T29 商家订单详情能看拒单原因与退款状态',
      res.status === 200 &&
        res.body.data.refund &&
        res.body.data.refund.status === 'pending' &&
        res.body.data.order.cancel_reason === 'merchant_rejected',
      JSON.stringify(res.body.data && res.body.data.refund)
    );

    const adminView = await request(BASE, 'GET', '/api/super-admin/orders/' + paid4.id + '?reason=test20', undefined, tokens.owner);
    record(
      'T30 管理员订单排查能看到退款记录与反向账务',
      adminView.status === 200 &&
        adminView.body.data.refund &&
        adminView.body.data.refund.amount_cents === paid4.total &&
        adminView.body.data.refund.reversal &&
        adminView.body.data.refund.reversal.customer_cents === paid4.total,
      JSON.stringify(adminView.body.data && adminView.body.data.refund)
    );

    const adminNoPerm = await request(BASE, 'GET', '/api/super-admin/orders/' + paid4.id, undefined, tokens.admin);
    record('T31 普通管理员没有订单排查权限（403）', adminNoPerm.status === 403, 'status=' + adminNoPerm.status);

    // ================= 10. 并发竞争 =================
    // 10.1 顾客取消 vs 商家接单
    const race1 = await makeOrder(tokens.cust1, true);
    const [cancelRes, acceptRes] = await Promise.all([
      request(BASE, 'POST', '/api/orders/' + race1.id + '/cancel', {}, tokens.cust1),
      request(BASE, 'POST', '/api/merchant/orders/' + race1.id + '/accept', {}, tokens.merchant)
    ]);
    const race1Row = await orderRow(race1.id);
    const race1Success = [cancelRes, acceptRes].filter((r) => r.status === 200).length;
    record(
      'T32 顾客取消 vs 商家接单：只有一方成功',
      race1Success === 1,
      'cancel=' + cancelRes.status + ' accept=' + acceptRes.status + ' final=' + race1Row.status
    );
    record(
      'T33 并发结果与订单状态一致（取消则有退款、接单则无退款）',
      (race1Row.status === 'cancelled' && (await refundsOf(race1.id)).length === 1) ||
        (race1Row.status === 'preparing' && (await refundsOf(race1.id)).length === 0),
      'status=' + race1Row.status + ' refunds=' + (await refundsOf(race1.id)).length
    );

    // 10.2 商家拒单 vs 商家接单
    const race2 = await makeOrder(tokens.cust1, true);
    const [rejectRes, acceptRes2] = await Promise.all([
      request(BASE, 'POST', '/api/merchant/orders/' + race2.id + '/reject', { reason: TAG + '并发拒单' }, tokens.merchant),
      request(BASE, 'POST', '/api/merchant/orders/' + race2.id + '/accept', {}, tokens.merchant)
    ]);
    const race2Row = await orderRow(race2.id);
    const race2Success = [rejectRes, acceptRes2].filter((r) => r.status === 200).length;
    record(
      'T34 商家拒单 vs 商家接单：只有一方成功',
      race2Success === 1,
      'reject=' + rejectRes.status + ' accept=' + acceptRes2.status + ' final=' + race2Row.status
    );

    // 10.3 顾客取消 vs 商家拒单
    const race3 = await makeOrder(tokens.cust1, true);
    const [cancelRes3, rejectRes3] = await Promise.all([
      request(BASE, 'POST', '/api/orders/' + race3.id + '/cancel', {}, tokens.cust1),
      request(BASE, 'POST', '/api/merchant/orders/' + race3.id + '/reject', { reason: TAG + '并发拒单2' }, tokens.merchant)
    ]);
    const race3Refunds = await refundsOf(race3.id);
    // 顾客取消与商家拒单都是「关闭订单」的幂等操作：先到的那一方真正执行，
    // 后到的一方拿到「已取消 + 已有退款」的当前结果（200，不重复退款），
    // 关键是只能有一笔退款、一次状态变化。
    record(
      'T35 顾客取消 vs 商家拒单：只生成一笔有效退款（后到方返回当前结果）',
      race3Refunds.length === 1 &&
        [cancelRes3, rejectRes3].every((r) => r.status === 200) &&
        (await logsOf(race3.id)).filter((l) => l.to_status === 'cancelled').length === 1,
      'cancel=' + cancelRes3.status + ' reject=' + rejectRes3.status + ' refunds=' + race3Refunds.length
    );

    // ================= 11. 生产模式：没有真实退款渠道 =================
    prodServer = spawn('node', ['index.js'], {
      cwd: path.join(__dirname, '..'),
      env: Object.assign({}, process.env, {
        PORT: String(PROD_PORT),
        NODE_ENV: 'production',
        ENABLE_DEV_PAYMENT: 'true',
        RL_LOGIN_MAX_FAILURES: '100',
        RL_REGISTER_MAX: '100',
        RL_CREATE_ORDER_MAX: '100',
        ORDER_EXPIRE_SCAN_INTERVAL_MS: '3600000'
      }),
      stdio: 'ignore'
    });

    let prodReady = false;
    for (let i = 0; i < 40; i++) {
      await new Promise((r) => setTimeout(r, 250));
      try {
        const health = await request(PROD_BASE, 'GET', '/api/health');
        if (health.status === 200) {
          prodReady = true;
          break;
        }
      } catch (error) {
        /* 还没起来 */
      }
    }
    record('T36 生产模式服务已启动（用于验证 404 与退款渠道）', prodReady, 'ready=' + prodReady);

    if (prodReady) {
      const devRefund = await request(PROD_BASE, 'POST', '/api/dev/orders/' + paid1.id + '/refund', {}, tokens.cust1);
      record('T37 生产模式模拟退款接口 404', devRefund.status === 404, 'status=' + devRefund.status);

      const devPay = await request(PROD_BASE, 'POST', '/api/dev/orders/' + paid1.id + '/pay', {}, tokens.cust1);
      record('T38 生产模式 /api/dev/orders/:id/pay 也是 404', devPay.status === 404, 'status=' + devPay.status);

      const devUsers = await request(PROD_BASE, 'GET', '/api/dev/users');
      record('T39 生产模式 /api/dev/users 仍为 404', devUsers.status === 404, 'status=' + devUsers.status);

      // 生产模式下退款记录不会被标成成功，也不会出现任何「微信退款成功」的措辞
      const prodDetail = await request(PROD_BASE, 'GET', '/api/orders/' + paid2.id, undefined, tokens.cust1);
      const prodRefund = prodDetail.body && prodDetail.body.data ? prodDetail.body.data.refund : null;
      record(
        'T40 生产环境退款仍是 pending，且文案不含「微信退款成功」',
        prodDetail.status === 200 &&
          prodRefund &&
          prodRefund.status === 'pending' &&
          String(prodRefund.status_text || '').indexOf('微信') < 0 &&
          String(prodRefund.status_text || '').indexOf('到账') < 0,
        JSON.stringify(prodRefund)
      );

      // 生产环境没有真实渠道时，服务层也必须拒绝把退款标成成功：
      // 把渠道临时改成 unavailable（在事务里改，最后回滚，不留痕迹）再尝试标记成功。
      let channelBlocked = false;
      try {
        await conn.beginTransaction();
        const [pendingRows] = await conn.query(
          'SELECT id FROM refund_requests WHERE order_id = ? ORDER BY id DESC LIMIT 1',
          [paid2.id]
        );

        if (pendingRows.length === 1) {
          await conn.query("UPDATE refund_requests SET status = 'pending', channel = 'unavailable' WHERE id = ?", [
            pendingRows[0].id
          ]);
          const { markRefundSuccess } = require(path.join(__dirname, '..', 'services/refunds.js'));
          try {
            await markRefundSuccess(conn, pendingRows[0].id, { channel: 'unavailable' });
          } catch (error) {
            channelBlocked = error && error.errorCode === 'REFUND_CHANNEL_UNAVAILABLE';
          }
        }
      } catch (error) {
        console.error('T40b 准备失败：', error && error.message);
      } finally {
        try {
          await conn.rollback();
        } catch (error) {
          /* 忽略 */
        }
      }

      record(
        'T40b 未接入真实渠道时服务层拒绝把退款标记成功',
        channelBlocked,
        'blocked=' + channelBlocked
      );
    }

    // ================= 12. 状态机整体一致性 =================
    const [consistency] = await conn.query(
      'SELECT COUNT(*) AS bad FROM orders o INNER JOIN refund_requests r ON r.order_id = o.id ' +
        "WHERE r.refund_type = 'full' AND (o.status <> 'cancelled' OR r.amount_cents <> o.total_cents)"
    );
    record('T41 所有退款记录对应的订单都是已取消且金额等于实付', Number(consistency[0].bad) === 0, 'bad=' + consistency[0].bad);

    const [orphan] = await conn.query(
      "SELECT COUNT(*) AS bad FROM refund_requests r LEFT JOIN orders o ON o.id = r.order_id WHERE o.id IS NULL"
    );
    record('T42 没有孤立退款记录', Number(orphan[0].bad) === 0, 'orphan=' + orphan[0].bad);

    const [dup] = await conn.query(
      "SELECT COUNT(*) AS bad FROM (SELECT order_id, COUNT(*) c FROM refund_requests WHERE refund_type='full' GROUP BY order_id HAVING c > 1) t"
    );
    record('T43 同一订单最多一笔全额退款', Number(dup[0].bad) === 0, 'dup=' + dup[0].bad);
  } finally {
    if (prodServer) {
      try {
        prodServer.kill('SIGKILL');
      } catch (error) {
        /* 忽略 */
      }
    }

    await conn.query(
      'UPDATE shops SET packaging_fee_cents = ?, delivery_fee_cents = ?, commission_rate_bp = ?, rider_fee_cents = ? WHERE id = ?',
      [shop[0].packaging_fee_cents, shop[0].delivery_fee_cents, shop[0].commission_rate_bp, shop[0].rider_fee_cents, SHOP_ID]
    );

    if (createdOrderIds.length > 0) {
      const ph = createdOrderIds.map(() => '?').join(', ');
      await conn.query('DELETE FROM refund_requests WHERE order_id IN (' + ph + ')', createdOrderIds);
      await conn.query('DELETE FROM order_status_logs WHERE order_id IN (' + ph + ')', createdOrderIds);
      await conn.query('DELETE FROM order_items WHERE order_id IN (' + ph + ')', createdOrderIds);
      await conn.query('DELETE FROM orders WHERE id IN (' + ph + ')', createdOrderIds);
      await conn.query("DELETE FROM audit_logs WHERE action = 'order:merchant-reject' AND target_id IN (" + ph + ')', createdOrderIds.map(String));
    }

    const [left] = await conn.query('SELECT COUNT(*) AS c FROM orders WHERE receiver_name LIKE ?', [TAG + '%']);
    record('Z1 测试订单已清理', Number(left[0].c) === 0, 'leftover=' + left[0].c);

    const [leftRefund] = await conn.query(
      'SELECT COUNT(*) AS c FROM refund_requests r LEFT JOIN orders o ON o.id = r.order_id WHERE o.id IS NULL'
    );
    record('Z2 测试退款记录已清理', Number(leftRefund[0].c) === 0, 'leftover=' + leftRefund[0].c);

    await conn.end();

    const failed = results.filter((item) => !item.ok).length;
    fs.writeFileSync(
      path.join(__dirname, 'result-refund.json'),
      JSON.stringify({ total: results.length, failed, results }, null, 2),
      'utf8'
    );
    console.log('---- summary: total=' + results.length + ' failed=' + failed);
    process.exit(failed === 0 ? 0 : 1);
  }
}

main().catch((error) => {
  console.error('SCRIPT ERROR', error && error.stack);
  fs.writeFileSync(
    path.join(__dirname, 'result-refund.json'),
    JSON.stringify({ error: String(error && error.message), results }, null, 2),
    'utf8'
  );
  process.exit(1);
});
