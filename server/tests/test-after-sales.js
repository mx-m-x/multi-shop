// 第 24 轮：商家接单后、骑手接单前的「顾客取消申请 + 商家审核」（接口 + 数据库 + 并发）
// 覆盖：可申请/不可申请状态、原因必填、重复申请、待审核锁（商家 ready / 骑手抢单）、
//       同意后取消+全额退款+反向账务+费用快照不变、拒绝后流程恢复、越权、
//       重复同意/拒绝不重复退款、并发竞争、审计、主流程回归。
// 结果：result-after-sales.json
const fs = require('fs');
const path = require('path');
const mysql = require('mysql2/promise');

const BASE = 'http://127.0.0.1:3000';
const TAG = '[TEST24]';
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

function dataOf(res) {
  return (res.body && res.body.data) || {};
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
    merchant2: await login('merchant02', 'merchant123456'),
    rider1: await login('rider01', 'rider123456'),
    rider2: await login('rider02', 'rider123456'),
    admin: await login('admin01', 'admin123456'),
    owner: await login('owner01', 'OwnerRbac2026!')
  };

  record(
    'S1 测试账号登录成功',
    Object.values(tokens).every((t) => t),
    JSON.stringify(Object.keys(tokens).map((k) => (tokens[k] ? 1 : 0)))
  );

  const createdOrderIds = [];
  const createdAfterSaleIds = [];

  function track(res) {
    const afterSale = dataOf(res).after_sale;
    if (afterSale && afterSale.id) createdAfterSaleIds.push(afterSale.id);
    return afterSale;
  }

  // 下单 + 支付 + 商家接单（preparing）
  async function makePreparingOrder(custToken, remark) {
    const created = await request(
      'POST',
      '/api/orders',
      {
        shop_id: 1,
        receiver_name: TAG + '收货人',
        receiver_phone: '13000002222',
        delivery_address: TAG + '配送地址',
        remark: remark || TAG,
        items: [{ product_id: 1, quantity: 1 }]
      },
      custToken
    );

    const orderId = created.body && created.body.data ? created.body.data.id : 0;
    if (!orderId) return 0;

    createdOrderIds.push(orderId);

    await request('POST', '/api/dev/orders/' + orderId + '/pay', {}, custToken);
    await request('POST', '/api/merchant/orders/' + orderId + '/accept', {}, tokens.merchant);

    return orderId;
  }

  async function makeReadyOrder(custToken, remark) {
    const orderId = await makePreparingOrder(custToken, remark);
    if (!orderId) return 0;
    await request('POST', '/api/merchant/orders/' + orderId + '/ready', {}, tokens.merchant);
    return orderId;
  }

  async function applyCancel(orderId, custToken, reason) {
    return request(
      'POST',
      '/api/orders/' + orderId + '/after-sales',
      { type: 'cancel_full', reason: reason === undefined ? TAG + '不想要了' : reason },
      custToken
    );
  }

  async function feeSnapshot(orderId) {
    const [rows] = await conn.query(
      'SELECT total_cents, goods_amount_cents, packaging_fee_cents, delivery_fee_cents, ' +
        'discount_cents, commission_rate_bp, platform_fee_cents, merchant_income_cents, rider_fee_cents, fee_rule_version ' +
        'FROM orders WHERE id = ?',
      [orderId]
    );
    return JSON.stringify(rows[0] || null);
  }

  try {
    // ================= A. 可申请 / 不可申请 =================
    const orderPreparing = await makePreparingOrder(tokens.cust1, TAG + '准备中订单');
    let res = await applyCancel(orderPreparing, tokens.cust1);
    const afterSaleA = track(res);

    record(
      'A1 preparing 订单可以申请取消（申请为 pending，订单状态不变）',
      res.status === 200 &&
        res.body.code === 0 &&
        afterSaleA &&
        afterSaleA.status === 'pending' &&
        afterSaleA.type === 'cancel_full',
      JSON.stringify(res.body).slice(0, 240)
    );

    const [orderStatusAfterApply] = await conn.query('SELECT status FROM orders WHERE id = ?', [orderPreparing]);
    record(
      'A2 申请后订单主状态仍是 preparing（审核中不是订单状态）',
      orderStatusAfterApply[0].status === 'preparing',
      orderStatusAfterApply[0].status
    );

    const orderReady = await makeReadyOrder(tokens.cust1, TAG + '待接单订单');
    res = await applyCancel(orderReady, tokens.cust1, TAG + '临时有事');
    const afterSaleB = track(res);
    record(
      'A3 ready_for_pickup 订单可以申请取消',
      res.status === 200 && afterSaleB && afterSaleB.status === 'pending',
      JSON.stringify(res.body).slice(0, 200)
    );

    // rider_accepted 及以后不能申请
    const orderRider = await makeReadyOrder(tokens.cust1, TAG + '骑手接单后订单');
    await request('POST', '/api/rider/orders/' + orderRider + '/accept', {}, tokens.rider1);
    res = await applyCancel(orderRider, tokens.cust1);
    record(
      'A4 rider_accepted 不能申请取消（409 + 联系平台提示）',
      res.status === 409 && errCode(res) === 'AFTER_SALES_NOT_APPLICABLE' &&
        String(res.body.message).indexOf('联系平台') >= 0,
      'status=' + res.status + ' msg=' + (res.body && res.body.message)
    );

    await request('POST', '/api/rider/orders/' + orderRider + '/pickup', {}, tokens.rider1);
    res = await applyCancel(orderRider, tokens.cust1);
    record('A5 delivering 不能申请取消', res.status === 409, 'status=' + res.status);

    await request('POST', '/api/rider/orders/' + orderRider + '/deliver', {}, tokens.rider1);
    res = await applyCancel(orderRider, tokens.cust1);
    record('A6 delivered 不能申请取消', res.status === 409, 'status=' + res.status);

    await request('POST', '/api/orders/' + orderRider + '/complete', {}, tokens.cust1);
    res = await applyCancel(orderRider, tokens.cust1);
    record('A7 completed 不能申请取消', res.status === 409, 'status=' + res.status);

    // 未支付 / 已支付未接单 / 已取消
    const unpaid = await request(
      'POST',
      '/api/orders',
      {
        shop_id: 1,
        receiver_name: TAG + '未支付',
        receiver_phone: '13000002222',
        delivery_address: TAG + '地址',
        remark: TAG + '未支付',
        items: [{ product_id: 1, quantity: 1 }]
      },
      tokens.cust1
    );
    const unpaidId = unpaid.body && unpaid.body.data ? unpaid.body.data.id : 0;
    if (unpaidId) createdOrderIds.push(unpaidId);

    res = await applyCancel(unpaidId, tokens.cust1);
    record(
      'A8 pending_payment 不能申请（提示直接取消）',
      res.status === 409 && String(res.body.message).indexOf('直接取消') >= 0,
      'status=' + res.status + ' msg=' + (res.body && res.body.message)
    );

    await request('POST', '/api/orders/' + unpaidId + '/cancel', {}, tokens.cust1);
    res = await applyCancel(unpaidId, tokens.cust1);
    record('A9 已取消订单不能申请取消', res.status === 409, 'status=' + res.status);

    const paidOnly = await request(
      'POST',
      '/api/orders',
      {
        shop_id: 1,
        receiver_name: TAG + '已支付未接单',
        receiver_phone: '13000002222',
        delivery_address: TAG + '地址',
        remark: TAG + '已支付未接单',
        items: [{ product_id: 1, quantity: 1 }]
      },
      tokens.cust1
    );
    const paidOnlyId = paidOnly.body && paidOnly.body.data ? paidOnly.body.data.id : 0;
    if (paidOnlyId) createdOrderIds.push(paidOnlyId);
    await request('POST', '/api/dev/orders/' + paidOnlyId + '/pay', {}, tokens.cust1);

    res = await applyCancel(paidOnlyId, tokens.cust1);
    record(
      'A10 paid_pending_accept 不能申请（提示商家还没接单可直接取消）',
      res.status === 409 && String(res.body.message).indexOf('直接取消') >= 0,
      'status=' + res.status + ' msg=' + (res.body && res.body.message)
    );

    // ================= B. 入参与越权 =================
    res = await applyCancel(orderReady, tokens.cust2);
    record('B1 顾客不能申请别人的订单（403）', res.status === 403, 'status=' + res.status);

    res = await request('POST', '/api/orders/' + orderReady + '/after-sales', { type: 'cancel_full', reason: 'x' }, tokens.merchant);
    record('B2 商家不能代替顾客申请（403）', res.status === 403, 'status=' + res.status);

    res = await request('POST', '/api/orders/' + orderReady + '/after-sales', { type: 'cancel_full', reason: 'x' }, tokens.rider1);
    record('B3 骑手不能代替顾客申请（403）', res.status === 403, 'status=' + res.status);

    const orderReason = await makePreparingOrder(tokens.cust1, TAG + '原因校验订单');
    res = await request('POST', '/api/orders/' + orderReason + '/after-sales', { type: 'cancel_full', reason: '   ' }, tokens.cust1);
    record(
      'B4 申请原因必填（400）',
      res.status === 400 && String(res.body.message).indexOf('必须填写原因') >= 0,
      'status=' + res.status + ' msg=' + (res.body && res.body.message)
    );

    res = await request(
      'POST',
      '/api/orders/' + orderReason + '/after-sales',
      { type: 'cancel_full', reason: 'x'.repeat(256) },
      tokens.cust1
    );
    record('B5 申请原因超长被拒（400，上限 255 字）', res.status === 400, 'status=' + res.status);

    res = await request(
      'POST',
      '/api/orders/' + orderReason + '/after-sales',
      { type: 'partial_refund', reason: '只退一部分' },
      tokens.cust1
    );
    record('B6 本轮只支持 cancel_full，其它类型被拒（400）', res.status === 400, 'status=' + res.status);

    // 重复申请
    res = await request(
      'POST',
      '/api/orders/' + orderReady + '/after-sales',
      { type: 'cancel_full', reason: TAG + '再申请一次' },
      tokens.cust1
    );
    record(
      'B7 同一订单重复申请返回 409 AFTER_SALES_PENDING（不新增记录）',
      res.status === 409 && errCode(res) === 'AFTER_SALES_PENDING',
      'status=' + res.status + ' code=' + errCode(res)
    );

    const [dupRows] = await conn.query("SELECT COUNT(*) AS c FROM after_sales WHERE order_id = ? AND status = 'pending'", [orderReady]);
    record('B8 待审核申请在库里仍然只有一条', Number(dupRows[0].c) === 1, 'rows=' + dupRows[0].c);

    let dupError = orderReady > 0 ? '' : 'ORDER_ID_INVALID';
    try {
      if (orderReady > 0) {
        await conn.query(
          "INSERT INTO after_sales (order_id, type, status, reason, requested_by) VALUES (?, 'cancel_full', 'pending', ?, 1)",
          [orderReady, TAG + '重复插入探针']
        );
      }
    } catch (error) {
      dupError = error.code || '';
    }
    record('B9 唯一键兜底：同一订单不能有第二条待审核申请', dupError === 'ER_DUP_ENTRY', 'code=' + dupError);

    let typeCheckError = orderReason > 0 ? '' : 'ORDER_ID_INVALID';
    try {
      if (orderReason > 0) {
        await conn.query(
          "INSERT INTO after_sales (order_id, type, status, reason, requested_by) VALUES (?, 'partial_refund', 'pending', ?, 1)",
          [orderReason, TAG + '非法类型探针']
        );
      }
    } catch (error) {
      typeCheckError = error.code || '';
    }
    record('B10 数据库 CHECK 拦住非法售后类型', typeCheckError === 'ER_CHECK_CONSTRAINT_VIOLATED', 'code=' + typeCheckError);

    // ================= C. 待审核期间的锁 =================
    res = await request('POST', '/api/merchant/orders/' + orderPreparing + '/ready', {}, tokens.merchant);
    const pendingReadyRes = res;
    record(
      'C1 待审核时商家不能标记制作完成（409 AFTER_SALES_PENDING）',
      pendingReadyRes.status === 409 && errCode(pendingReadyRes) === 'AFTER_SALES_PENDING',
      'status=' + pendingReadyRes.status + ' code=' + errCode(pendingReadyRes)
    );

    res = await request('POST', '/api/rider/orders/' + orderReady + '/accept', {}, tokens.rider1);
    record(
      'C2 待审核时骑手不能抢单（409 AFTER_SALES_PENDING）',
      res.status === 409 && errCode(res) === 'AFTER_SALES_PENDING',
      'status=' + res.status + ' code=' + errCode(res)
    );

    const [stillPreparing] = await conn.query('SELECT status FROM orders WHERE id = ?', [orderPreparing]);
    const [stillReady] = await conn.query('SELECT status, rider_id FROM orders WHERE id = ?', [orderReady]);
    record(
      'C3 两次被拒后订单状态与骑手归属都没变',
      stillPreparing[0].status === 'preparing' && stillReady[0].status === 'ready_for_pickup' && stillReady[0].rider_id === null,
      JSON.stringify({ preparing: stillPreparing[0].status, ready: stillReady[0].status, rider: stillReady[0].rider_id })
    );

    // ================= C4/C5. 不能绕过申请直接改状态 =================
    const orderDirect = await makePreparingOrder(tokens.cust1, TAG + '直接改状态探针');

    res = await request('POST', '/api/orders/' + orderDirect + '/cancel', {}, tokens.cust1);
    record(
      'C4 顾客不能直接用旧取消接口取消 preparing 订单（409，必须走申请）',
      res.status === 409,
      'status=' + res.status + ' code=' + errCode(res)
    );

    res = await request('POST', '/api/merchant/orders/' + orderDirect + '/reject', { reason: '绕过申请' }, tokens.merchant);
    record(
      'C5 商家不能直接用旧拒单接口拒掉 preparing 订单（409，必须走审核）',
      res.status === 409,
      'status=' + res.status + ' code=' + errCode(res)
    );

    const [directRow] = await conn.query('SELECT status FROM orders WHERE id = ?', [orderDirect]);
    record(
      'C6 两次被拒后订单状态仍是 preparing（没有任何旁路把订单改成取消）',
      directRow[0].status === 'preparing',
      directRow[0].status
    );

    // ================= D. 商家同意 =================
    const snapshotBeforeApprove = await feeSnapshot(orderPreparing);
    const [refundsBefore] = await conn.query('SELECT COUNT(*) AS c FROM refund_requests WHERE order_id = ?', [orderPreparing]);

    res = await request(
      'POST',
      '/api/merchant/after-sales/' + afterSaleA.id + '/approve',
      { merchant_note: '顾客理由合理' },
      tokens.merchant
    );
    const approved = dataOf(res);

    record(
      'D1 商家同意后订单变为 cancelled，取消原因为「顾客申请取消经商家同意」',
      res.status === 200 &&
        approved.status === 'cancelled' &&
        approved.cancel_reason === 'customer_cancel_approved',
      JSON.stringify(res.body).slice(0, 240)
    );

    const [orderAfterApprove] = await conn.query('SELECT status, cancel_reason, rider_id FROM orders WHERE id = ?', [orderPreparing]);
    record(
      'D2 库里订单已取消且没有骑手（rider_id 为空）',
      orderAfterApprove[0].status === 'cancelled' &&
        orderAfterApprove[0].cancel_reason === 'customer_cancel_approved' &&
        orderAfterApprove[0].rider_id === null,
      JSON.stringify(orderAfterApprove[0])
    );

    const [refundRows] = await conn.query(
      'SELECT id, refund_type, amount_cents, status, channel, reversal_customer_cents, reversal_merchant_income_cents, ' +
        'reversal_platform_fee_cents, reversal_delivery_fee_cents, reversal_rider_fee_cents, rider_fee_incurred, order_status_before ' +
        'FROM refund_requests WHERE order_id = ?',
      [orderPreparing]
    );
    const refund = refundRows[0] || {};
    const [orderFee] = await conn.query('SELECT total_cents, merchant_income_cents, platform_fee_cents, delivery_fee_cents FROM orders WHERE id = ?', [orderPreparing]);

    record(
      'D3 生成一笔全额退款，金额等于订单实付',
      refundRows.length === 1 &&
        refund.refund_type === 'full' &&
        Number(refund.amount_cents) === Number(orderFee[0].total_cents) &&
        refund.order_status_before === 'preparing',
      JSON.stringify({ amount: refund.amount_cents, total: orderFee[0].total_cents, before: refund.order_status_before })
    );

    record(
      'D4 反向账务与「接单前全额退款」口径一致（骑手费为 0、未发生）',
      Number(refund.reversal_customer_cents) === Number(orderFee[0].total_cents) &&
        Number(refund.reversal_merchant_income_cents) === Number(orderFee[0].merchant_income_cents) &&
        Number(refund.reversal_platform_fee_cents) === Number(orderFee[0].platform_fee_cents) &&
        Number(refund.reversal_delivery_fee_cents) === Number(orderFee[0].delivery_fee_cents) &&
        Number(refund.reversal_rider_fee_cents) === 0 &&
        Number(refund.rider_fee_incurred) === 0,
      JSON.stringify(refund)
    );

    record(
      'D5 开发环境走模拟渠道，退款记录待处理（不宣称微信已退款）',
      refund.channel === 'dev_mock' && refund.status === 'pending',
      JSON.stringify({ channel: refund.channel, status: refund.status })
    );

    record(
      'D6 原订单费用快照未被修改',
      (await feeSnapshot(orderPreparing)) === snapshotBeforeApprove,
      'before=' + snapshotBeforeApprove + ' after=' + (await feeSnapshot(orderPreparing))
    );

    const [afterSaleRows] = await conn.query(
      'SELECT status, merchant_note, reviewed_by, reviewed_at, refund_id FROM after_sales WHERE id = ?',
      [afterSaleA.id]
    );
    record(
      'D7 申请记录变为 approved，落审核人 / 审核时间 / 退款单 id',
      afterSaleRows[0].status === 'approved' &&
        afterSaleRows[0].merchant_note === '顾客理由合理' &&
        afterSaleRows[0].reviewed_by !== null &&
        Boolean(afterSaleRows[0].reviewed_at) &&
        Number(afterSaleRows[0].refund_id) === Number(refund.id),
      JSON.stringify(afterSaleRows[0])
    );

    const [auditApprove] = await conn.query(
      "SELECT action, target_type, target_id FROM audit_logs WHERE action = 'order:after-sale:approve' AND target_id = ?",
      [String(afterSaleA.id)]
    );
    record(
      'D8 同意操作写了审计日志',
      auditApprove.length === 1 && auditApprove[0].target_type === 'after_sale',
      JSON.stringify(auditApprove)
    );

    // 顾客侧看到的状态
    res = await request('GET', '/api/orders/' + orderPreparing, undefined, tokens.cust1);
    const custView = dataOf(res);
    record(
      'D9 顾客详情显示已取消、取消原因与退款状态',
      res.status === 200 &&
        custView.order.status === 'cancelled' &&
        custView.order.cancel_reason_text.indexOf('商家同意') >= 0 &&
        custView.refund &&
        custView.refund.amount_cents === Number(orderFee[0].total_cents) &&
        custView.refund.status === 'pending' &&
        custView.refund.is_simulated === true,
      JSON.stringify({ status: custView.order && custView.order.status, refund: custView.refund && custView.refund.status })
    );
    record(
      'D10 顾客详情里的申请状态为「商家已同意取消」',
      custView.after_sale && custView.after_sale.status === 'approved' && custView.after_sale.status_text.indexOf('同意') >= 0,
      JSON.stringify(custView.after_sale)
    );

    // 重复同意
    res = await request('POST', '/api/merchant/after-sales/' + afterSaleA.id + '/approve', {}, tokens.merchant);
    const [refundsAfterRepeat] = await conn.query('SELECT COUNT(*) AS c FROM refund_requests WHERE order_id = ?', [orderPreparing]);
    record(
      'D11 重复同意不重复退款（仍只有一笔，返回 already_approved）',
      res.status === 200 &&
        dataOf(res).already_approved === true &&
        Number(refundsAfterRepeat[0].c) === Number(refundsBefore[0].c) + 1,
      'status=' + res.status + ' refunds=' + refundsAfterRepeat[0].c
    );

    res = await request(
      'POST',
      '/api/merchant/after-sales/' + afterSaleA.id + '/reject',
      { merchant_note: '想反悔' },
      tokens.merchant
    );
    record(
      'D12 已同意的申请不能改成拒绝（409 AFTER_SALES_NOT_PENDING）',
      res.status === 409 && errCode(res) === 'AFTER_SALES_NOT_PENDING',
      'status=' + res.status + ' code=' + errCode(res)
    );

    res = await request('POST', '/api/rider/orders/' + orderPreparing + '/accept', {}, tokens.rider1);
    record(
      'D13 同意取消后骑手抢这一单失败（订单已取消）',
      res.status === 409,
      'status=' + res.status
    );

    // ================= E. 商家拒绝 =================
    const orderReject = await makePreparingOrder(tokens.cust1, TAG + '拒绝流程订单');
    res = await applyCancel(orderReject, tokens.cust1, TAG + '突然不想要了');
    const afterSaleReject = track(res);

    res = await request('POST', '/api/merchant/after-sales/' + afterSaleReject.id + '/reject', {}, tokens.merchant);
    record(
      'E1 拒绝必须填写理由（400）',
      res.status === 400 && String(res.body.message).indexOf('必须填写理由') >= 0,
      'status=' + res.status + ' msg=' + (res.body && res.body.message)
    );

    res = await request(
      'POST',
      '/api/merchant/after-sales/' + afterSaleReject.id + '/reject',
      { merchant_note: '本单已下锅，无法取消' },
      tokens.merchant
    );
    record(
      'E2 商家拒绝成功，订单保持 preparing',
      res.status === 200 && dataOf(res).order_status === 'preparing' &&
        dataOf(res).after_sale.status === 'rejected',
      JSON.stringify(res.body).slice(0, 200)
    );

    const [rejectOrderStatus] = await conn.query('SELECT status FROM orders WHERE id = ?', [orderReject]);
    const [rejectRefunds] = await conn.query('SELECT COUNT(*) AS c FROM refund_requests WHERE order_id = ?', [orderReject]);
    record(
      'E3 拒绝不产生退款，订单状态不变',
      rejectOrderStatus[0].status === 'preparing' && Number(rejectRefunds[0].c) === 0,
      JSON.stringify({ status: rejectOrderStatus[0].status, refunds: rejectRefunds[0].c })
    );

    // 拒绝后可以继续原流程
    res = await request('POST', '/api/merchant/orders/' + orderReject + '/ready', {}, tokens.merchant);
    record(
      'E4 拒绝后商家可以继续标记制作完成',
      res.status === 200 && dataOf(res).status === 'ready_for_pickup',
      'status=' + res.status
    );

    res = await request('POST', '/api/rider/orders/' + orderReject + '/accept', {}, tokens.rider1);
    record(
      'E5 拒绝后骑手可以正常抢单',
      res.status === 200 && dataOf(res).status === 'rider_accepted',
      'status=' + res.status + ' body=' + JSON.stringify(res.body).slice(0, 120)
    );

    const [auditReject] = await conn.query(
      "SELECT action, target_type FROM audit_logs WHERE action = 'order:after-sale:reject' AND target_id = ?",
      [String(afterSaleReject.id)]
    );
    record('E6 拒绝操作写了审计日志', auditReject.length === 1, JSON.stringify(auditReject));

    res = await request(
      'POST',
      '/api/merchant/after-sales/' + afterSaleReject.id + '/reject',
      { merchant_note: '再拒一次' },
      tokens.merchant
    );
    record(
      'E7 重复拒绝幂等（already_rejected）',
      res.status === 200 && dataOf(res).already_rejected === true,
      'status=' + res.status
    );

    res = await request('POST', '/api/merchant/after-sales/' + afterSaleReject.id + '/approve', {}, tokens.merchant);
    record(
      'E8 已拒绝的申请不能再同意（409）',
      res.status === 409 && errCode(res) === 'AFTER_SALES_NOT_PENDING',
      'status=' + res.status + ' code=' + errCode(res)
    );

    // 顾客侧看到拒绝理由
    res = await request('GET', '/api/orders/' + orderReject, undefined, tokens.cust1);
    record(
      'E9 顾客详情能看到拒绝理由，订单继续（未被取消）',
      dataOf(res).after_sale &&
        dataOf(res).after_sale.status === 'rejected' &&
        dataOf(res).after_sale.merchant_note.indexOf('已下锅') >= 0 &&
        dataOf(res).order.status === 'rider_accepted',
      JSON.stringify({ after_sale: dataOf(res).after_sale, order: dataOf(res).order && dataOf(res).order.status }).slice(0, 260)
    );

    // ================= F. 审核权限 =================
    const orderAudit = await makePreparingOrder(tokens.cust1, TAG + '越权审核订单');
    res = await applyCancel(orderAudit, tokens.cust1);
    const afterSaleAudit = track(res);

    res = await request('POST', '/api/merchant/after-sales/' + afterSaleAudit.id + '/approve', {}, tokens.merchant2);
    record('F1 商家 A 不能审核商家 B 的申请（403）', res.status === 403, 'status=' + res.status);

    res = await request('POST', '/api/merchant/after-sales/' + afterSaleAudit.id + '/reject', { merchant_note: 'x' }, tokens.merchant2);
    record('F2 商家 A 不能拒绝商家 B 的申请（403）', res.status === 403, 'status=' + res.status);

    res = await request('POST', '/api/merchant/after-sales/' + afterSaleAudit.id + '/approve', {}, tokens.cust1);
    record('F3 顾客不能自己审核自己的申请（403）', res.status === 403, 'status=' + res.status);

    res = await request('POST', '/api/merchant/after-sales/' + afterSaleAudit.id + '/approve', {}, tokens.rider1);
    record('F4 骑手不能审核申请（403）', res.status === 403, 'status=' + res.status);

    // 伪造字段无效
    res = await request(
      'POST',
      '/api/orders/' + orderAudit + '/after-sales',
      {
        type: 'cancel_full',
        reason: TAG + '伪造字段',
        merchant_id: 999,
        rider_id: 999,
        reviewed_by: 999,
        status: 'approved',
        refund_amount: 1
      },
      tokens.cust1
    );
    record(
      'F5 申请时伪造 merchant_id / rider_id / reviewed_by / status / 金额全部无效（仍 409 已有待审核）',
      res.status === 409 && errCode(res) === 'AFTER_SALES_PENDING',
      'status=' + res.status + ' code=' + errCode(res)
    );

    res = await request(
      'POST',
      '/api/merchant/after-sales/' + afterSaleAudit.id + '/approve',
      { merchant_id: 999, reviewed_by: 999, status: 'rejected', refund_amount: 1 },
      tokens.merchant
    );
    const [auditRow] = await conn.query('SELECT status, reviewed_by, refund_id FROM after_sales WHERE id = ?', [afterSaleAudit.id]);
    const [auditRefund] = await conn.query('SELECT amount_cents FROM refund_requests WHERE order_id = ?', [orderAudit]);
    record(
      'F6 审核时伪造字段无效：状态 approved、审核人是真实商家、退款金额取快照',
      res.status === 200 &&
        auditRow[0].status === 'approved' &&
        Number(auditRow[0].reviewed_by) !== 999 &&
        Number(auditRefund[0].amount_cents) === Number(orderFee[0].total_cents),
      JSON.stringify({ after_sale: auditRow[0], refundAmount: auditRefund[0].amount_cents })
    );

    // ================= G. 并发竞争 =================
    // G1 申请 vs 抢单：只有一个成功
    let applyWin = 0;
    let acceptWin = 0;
    let mixed = 0;

    for (let round = 0; round < 4; round += 1) {
      const orderId = await makeReadyOrder(tokens.cust1, TAG + '并发申请抢单' + round);
      if (!orderId) continue;

      const [applyRes, acceptRes] = await Promise.all([
        request('POST', '/api/orders/' + orderId + '/after-sales', { type: 'cancel_full', reason: TAG + '并发申请' }, tokens.cust1),
        request('POST', '/api/rider/orders/' + orderId + '/accept', {}, tokens.rider1)
      ]);

      const applyOk = applyRes.status === 200;
      const acceptOk = acceptRes.status === 200;

      if (applyOk && !acceptOk) applyWin += 1;
      if (acceptOk && !applyOk) acceptWin += 1;
      if (applyOk && acceptOk) mixed += 1;

      if (applyOk) {
        const afterSale = track(applyRes);
        const [row] = await conn.query('SELECT status, rider_id FROM orders WHERE id = ?', [orderId]);
        if (row[0].status !== 'ready_for_pickup' || row[0].rider_id !== null) mixed += 1;
        if (afterSale) createdAfterSaleIds.push(afterSale.id);
      }

      if (!applyOk && !acceptOk) mixed += 1;
    }

    record(
      'G1 申请与抢单并发：只有一个成功（' + applyWin + ' 次申请胜 / ' + acceptWin + ' 次抢单胜）',
      mixed === 0 && applyWin + acceptWin === 4,
      JSON.stringify({ applyWin, acceptWin, mixed })
    );

    // G2 同意 vs 抢单：只有一个成功，且不会出现「已取消但被接单」
    let approveWin = 0;
    let acceptWin2 = 0;
    let mixed2 = 0;

    for (let round = 0; round < 3; round += 1) {
      const orderId = await makeReadyOrder(tokens.cust1, TAG + '并发同意抢单' + round);
      if (!orderId) continue;

      const applyRes = await request(
        'POST',
        '/api/orders/' + orderId + '/after-sales',
        { type: 'cancel_full', reason: TAG + '并发同意' },
        tokens.cust1
      );
      const afterSale = track(applyRes);
      if (!afterSale) {
        mixed2 += 1;
        continue;
      }

      const [approveRes, acceptRes] = await Promise.all([
        request('POST', '/api/merchant/after-sales/' + afterSale.id + '/approve', {}, tokens.merchant),
        request('POST', '/api/rider/orders/' + orderId + '/accept', {}, tokens.rider1)
      ]);

      const approveOk = approveRes.status === 200;
      const acceptOk = acceptRes.status === 200;

      if (approveOk && !acceptOk) approveWin += 1;
      if (acceptOk && !approveOk) acceptWin2 += 1;

      const [row] = await conn.query('SELECT status, rider_id FROM orders WHERE id = ?', [orderId]);
      const [refundCount] = await conn.query('SELECT COUNT(*) AS c FROM refund_requests WHERE order_id = ?', [orderId]);

      // 一致性：要么「已取消 + 无骑手 + 有退款」，要么「骑手已接单 + 无退款」
      const cancelledOk = row[0].status === 'cancelled' && row[0].rider_id === null && Number(refundCount[0].c) === 1;
      const acceptedOk = row[0].status === 'rider_accepted' && row[0].rider_id !== null;

      if (!cancelledOk && !acceptedOk) mixed2 += 1;
      if (approveOk && acceptOk) mixed2 += 1;
    }

    record(
      'G2 同意与抢单并发：只有一个成功，订单与退款记录一致（' + approveWin + ' 次同意胜 / ' + acceptWin2 + ' 次抢单胜）',
      mixed2 === 0 && approveWin + acceptWin2 === 3,
      JSON.stringify({ approveWin, acceptWin: acceptWin2, mixed: mixed2 })
    );

    // G3 审核与订单推进并发：待审核期间 ready 一定被拒
    let promoteWin = 0;
    let approveWin3 = 0;
    let inconsistent = 0;

    for (let round = 0; round < 3; round += 1) {
      const orderId = await makePreparingOrder(tokens.cust1, TAG + '并发推进审核' + round);
      if (!orderId) continue;

      const applyRes = await request(
        'POST',
        '/api/orders/' + orderId + '/after-sales',
        { type: 'cancel_full', reason: TAG + '并发推进' },
        tokens.cust1
      );
      const afterSale = track(applyRes);
      if (!afterSale) {
        inconsistent += 1;
        continue;
      }

      const [readyRes, approveRes] = await Promise.all([
        request('POST', '/api/merchant/orders/' + orderId + '/ready', {}, tokens.merchant),
        request('POST', '/api/merchant/after-sales/' + afterSale.id + '/approve', {}, tokens.merchant)
      ]);

      const readyOk = readyRes.status === 200;
      const approveOk = approveRes.status === 200;

      if (readyOk) promoteWin += 1;
      if (approveOk) approveWin3 += 1;

      const [row] = await conn.query('SELECT status FROM orders WHERE id = ?', [orderId]);

      // 允许的两种收敛结果：
      //   approve 先成功 → 订单 cancelled，ready 必然 409；
      //   ready 先成功（理论上不可能，因为存在 pending）→ 那 approve 还能从 ready_for_pickup 取消
      if (!(row[0].status === 'cancelled' || row[0].status === 'ready_for_pickup')) {
        inconsistent += 1;
      }

      if (readyOk) {
        // 只要 ready 成功了，那说明当时没有 pending —— 本用例里不该发生
        inconsistent += 1;
      }
    }

    record(
      'G3 审核与订单推进并发：待审核期间「制作完成」一律被拒，最终订单已被取消',
      inconsistent === 0 && approveWin3 === 3,
      JSON.stringify({ promoteWin, approveWin: approveWin3, inconsistent })
    );

    // ================= H. 主流程回归（本套件内快速走一遍） =================
    const flowOrder = await makeReadyOrder(tokens.cust1, TAG + '主流程回归');
    await request('POST', '/api/rider/orders/' + flowOrder + '/accept', {}, tokens.rider1);
    await request('POST', '/api/rider/orders/' + flowOrder + '/pickup', {}, tokens.rider1);
    await request('POST', '/api/rider/orders/' + flowOrder + '/deliver', {}, tokens.rider1);
    const completeRes = await request('POST', '/api/orders/' + flowOrder + '/complete', {}, tokens.cust1);
    const [flowRow] = await conn.query('SELECT status FROM orders WHERE id = ?', [flowOrder]);

    record(
      'H1 下单 → 支付 → 接单 → 制作 → 抢单 → 取餐 → 送达 → 完成 仍然走得通',
      completeRes.status === 200 && flowRow[0].status === 'completed',
      'status=' + completeRes.status + ' order=' + flowRow[0].status
    );

    // 商家待处理申请列表
    res = await request('GET', '/api/merchant/after-sales?status=pending&page=1&page_size=10', undefined, tokens.merchant);
    record(
      'H2 商家待处理申请列表可用（含订单号与顾客原因）',
      res.status === 200 && Array.isArray(dataOf(res).list),
      'len=' + ((dataOf(res).list || []).length)
    );

    res = await request('GET', '/api/merchant/after-sales?status=bogus', undefined, tokens.merchant);
    record('H3 商家列表非法 status 被拒（400）', res.status === 400, 'status=' + res.status);

    // 管理端只读
    res = await request('GET', '/api/super-admin/orders/' + orderReject + '?reason=' + encodeURIComponent(TAG), undefined, tokens.owner);
    record(
      'H4 管理端订单排查能看到申请记录，但只读（没有强制同意/退款字段）',
      res.status === 200 &&
        Array.isArray(dataOf(res).after_sales) &&
        dataOf(res).after_sales.length >= 1 &&
        dataOf(res).after_sales[0].read_only === true,
      JSON.stringify((dataOf(res).after_sales || [])[0] || null).slice(0, 200)
    );

    res = await request('GET', '/api/super-admin/orders/' + orderReject, undefined, tokens.admin);
    record('H4b 普通管理员没有订单排查权限（403，沿用既有权限）', res.status === 403, 'status=' + res.status);

    // 顾客查看自己的申请记录
    res = await request('GET', '/api/orders/' + orderReject + '/after-sales', undefined, tokens.cust1);
    record(
      'H5 顾客可以查看自己订单的申请记录',
      res.status === 200 && (dataOf(res).list || []).length >= 1,
      'len=' + ((dataOf(res).list || []).length)
    );

    res = await request('GET', '/api/orders/' + orderReject + '/after-sales', undefined, tokens.cust2);
    record('H6 顾客不能查看别人订单的申请记录（403）', res.status === 403, 'status=' + res.status);
  } finally {
    // ---------- 清理 ----------
    if (createdAfterSaleIds.length > 0) {
      const placeholders = createdAfterSaleIds.map(() => '?').join(', ');
      await conn.query('DELETE FROM after_sales WHERE id IN (' + placeholders + ')', createdAfterSaleIds);
    }

    await conn.query('DELETE FROM after_sales WHERE reason LIKE ?', [TAG + '%']);

    if (createdOrderIds.length > 0) {
      const placeholders = createdOrderIds.map(() => '?').join(', ');
      await conn.query('DELETE FROM after_sales WHERE order_id IN (' + placeholders + ')', createdOrderIds);
      await conn.query('DELETE FROM delivery_issues WHERE order_id IN (' + placeholders + ')', createdOrderIds);
      await conn.query('DELETE FROM refund_requests WHERE order_id IN (' + placeholders + ')', createdOrderIds);
      await conn.query('DELETE FROM order_status_logs WHERE order_id IN (' + placeholders + ')', createdOrderIds);
      await conn.query('DELETE FROM order_items WHERE order_id IN (' + placeholders + ')', createdOrderIds);
      await conn.query('DELETE FROM orders WHERE id IN (' + placeholders + ')', createdOrderIds);
    }

    const [leftOrders] = await conn.query('SELECT COUNT(*) AS c FROM orders WHERE receiver_name LIKE ?', [TAG + '%']);
    record('Z1 测试订单已清理', Number(leftOrders[0].c) === 0, 'rows=' + leftOrders[0].c);

    const [leftAfterSales] = await conn.query(
      'SELECT COUNT(*) AS c FROM after_sales a LEFT JOIN orders o ON o.id = a.order_id WHERE o.id IS NULL'
    );
    record('Z2 没有残留的售后申请（无孤立记录）', Number(leftAfterSales[0].c) === 0, 'rows=' + leftAfterSales[0].c);

    const [leftRefunds] = await conn.query(
      'SELECT COUNT(*) AS c FROM refund_requests r LEFT JOIN orders o ON o.id = r.order_id WHERE o.id IS NULL'
    );
    record('Z3 没有残留的退款记录（无孤立记录）', Number(leftRefunds[0].c) === 0, 'rows=' + leftRefunds[0].c);

    await conn.end();

    const failed = results.filter((item) => !item.ok).length;
    fs.writeFileSync(
      path.join(__dirname, 'result-after-sales.json'),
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
    path.join(__dirname, 'result-after-sales.json'),
    JSON.stringify({ error: String(error && error.message), results }, null, 2),
    'utf8'
  );
  process.exit(1);
});
