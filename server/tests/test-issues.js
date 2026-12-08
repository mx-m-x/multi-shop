// 第 23 轮：配送异常上报与人工处理（接口 + 数据库层自动化测试）
// 覆盖：可上报状态、幂等、resolved 后可重申、越权、非法入参、suspended 仍可上报、
//       管理员筛选/分页/详情脱敏、权限隔离、处理流转与审计、顾客只见通用提示、
//       以及「异常不改变订单/骑手/费用/退款」的硬校验。
// 结果：result-issues.json
const fs = require('fs');
const path = require('path');
const mysql = require('mysql2/promise');

const BASE = 'http://127.0.0.1:3000';
const TAG = '[TEST23]';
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

function dataOf(res) {
  return (res.body && res.body.data) || {};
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
    rider1: await login('rider01', 'rider123456'),
    rider2: await login('rider02', 'rider123456'),
    rider3: await login('rider03', 'rider123456'),
    admin: await login('admin01', 'admin123456'),
    owner: await login('owner01', 'OwnerRbac2026!')
  };

  record(
    'I1 测试账号登录成功',
    Object.values(tokens).every((t) => t),
    JSON.stringify(Object.keys(tokens).map((k) => (tokens[k] ? 1 : 0)))
  );

  const ids = {};

  for (const username of ['cust01', 'rider01', 'rider02', 'rider03']) {
    const [rows] = await conn.query('SELECT id FROM users WHERE username = ?', [username]);
    ids[username] = rows[0] ? rows[0].id : 0;
  }

  const createdOrderIds = [];
  const createdIssueIds = [];
  const rider3Snapshots = [];

  // 造一笔走到 ready_for_pickup 的订单
  async function makeReadyOrder(custToken, remark) {
    const created = await request(
      'POST',
      '/api/orders',
      {
        shop_id: 1,
        receiver_name: TAG + '收货人',
        receiver_phone: '13000001111',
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
    await request('POST', '/api/merchant/orders/' + orderId + '/ready', {}, tokens.merchant);

    return orderId;
  }

  async function reportIssue(orderId, riderToken, payload) {
    return request('POST', '/api/rider/orders/' + orderId + '/issues', payload, riderToken);
  }

  async function orderSnapshot(orderId) {
    const [rows] = await conn.query(
      'SELECT status, rider_id, total_cents, goods_amount_cents, packaging_fee_cents, delivery_fee_cents, ' +
        'platform_fee_cents, merchant_income_cents, rider_fee_cents, commission_rate_bp ' +
        'FROM orders WHERE id = ?',
      [orderId]
    );
    const [refundRows] = await conn.query(
      'SELECT COUNT(*) AS c FROM refund_requests WHERE order_id = ?',
      [orderId]
    );

    return JSON.stringify({ order: rows[0] || null, refunds: Number(refundRows[0].c) });
  }

  try {
    // ================= A. rider_accepted 可上报 =================
    const orderA = await makeReadyOrder(tokens.cust1, TAG + '主流程订单A');
    let res = await request('POST', '/api/rider/orders/' + orderA + '/accept', {}, tokens.rider1);
    record('A1 骑手接单成功（订单 A 进入 rider_accepted）', res.status === 200 && dataOf(res).status === 'rider_accepted', 'status=' + res.status);

    const snapshotBefore = await orderSnapshot(orderA);

    res = await reportIssue(orderA, tokens.rider1, {
      issue_type: 'merchant_not_ready',
      description: '商家一直没出餐'
    });
    const issueA = dataOf(res).issue || {};
    if (issueA.id) createdIssueIds.push(issueA.id);

    record(
      'A2 当前骑手可以对 rider_accepted 订单上报异常',
      res.status === 200 && res.body.code === 0 && dataOf(res).reused === false && issueA.status === 'open',
      JSON.stringify(res.body).slice(0, 220)
    );
    record(
      'A3 回报里带异常类型与状态的中文文案',
      issueA.issue_type === 'merchant_not_ready' &&
        issueA.issue_type_text === '商家未出餐或无法取餐' &&
        issueA.status_text === '待处理',
      JSON.stringify(issueA)
    );
    record(
      'A4 骑手视图不含管理员内部字段（admin_note / processed_by）',
      issueA.admin_note === undefined && issueA.processed_by === undefined && issueA.resolved_by === undefined,
      JSON.stringify(Object.keys(issueA))
    );

    const [dbRowsA] = await conn.query(
      'SELECT order_id, rider_user_id, issue_type, description, status, admin_note, processed_by, resolved_by, created_at, updated_at FROM delivery_issues WHERE id = ?',
      [issueA.id]
    );
    const rowA = dbRowsA[0] || {};

    record(
      'A5 落库字段正确（订单 / 骑手 / 类型 / 描述 / open / 未处理）',
      Number(rowA.order_id) === Number(orderA) &&
        Number(rowA.rider_user_id) === ids.rider01 &&
        rowA.issue_type === 'merchant_not_ready' &&
        rowA.description === '商家一直没出餐' &&
        rowA.status === 'open' &&
        rowA.processed_by === null &&
        rowA.resolved_by === null &&
        Boolean(rowA.created_at) && Boolean(rowA.updated_at),
      JSON.stringify(rowA)
    );

    record(
      'A6 上报异常没有改变订单：状态 / 骑手 / 费用快照 / 退款记录全部不变',
      (await orderSnapshot(orderA)) === snapshotBefore,
      'before=' + snapshotBefore + ' after=' + (await orderSnapshot(orderA))
    );

    const [logCountA] = await conn.query(
      "SELECT COUNT(*) AS c FROM order_status_logs WHERE order_id = ? AND reason LIKE '%issue%'",
      [orderA]
    );
    record('A7 上报异常没有写任何订单状态日志', Number(logCountA[0].c) === 0, 'rows=' + logCountA[0].c);

    // ================= B. 重复上报幂等 =================
    res = await reportIssue(orderA, tokens.rider1, {
      issue_type: 'customer_unreachable',
      description: '尝试换成别的类型'
    });

    record(
      'B1 同一订单重复上报返回已有记录（reused=true，不新增）',
      res.status === 200 && dataOf(res).reused === true && Number(dataOf(res).issue.id) === Number(issueA.id),
      JSON.stringify(res.body).slice(0, 220)
    );

    const [dupA] = await conn.query('SELECT COUNT(*) AS c FROM delivery_issues WHERE order_id = ?', [orderA]);
    record('B2 该订单在库里仍然只有一条异常记录', Number(dupA[0].c) === 1, 'rows=' + dupA[0].c);

    // ================= C. 越权与不可上报状态 =================
    const orderC = await makeReadyOrder(tokens.cust1, TAG + '未分配订单C');
    res = await reportIssue(orderC, tokens.rider1, { issue_type: 'other', description: '未分配' });
    record(
      'C1 未分配骑手的订单不能上报（403）',
      res.status === 403,
      'status=' + res.status + ' body=' + JSON.stringify(res.body).slice(0, 160)
    );

    res = await reportIssue(orderA, tokens.rider2, { issue_type: 'other', description: '冒用' });
    record('C2 其他骑手不能冒用上报（403）', res.status === 403, 'status=' + res.status);

    res = await reportIssue(orderA, tokens.cust2, { issue_type: 'other', description: '顾客冒用' });
    record('C3 顾客不能冒用骑手上报（403）', res.status === 403, 'status=' + res.status);

    res = await reportIssue(orderA, tokens.merchant, { issue_type: 'other', description: '商家冒用' });
    record('C4 商家不能冒用骑手上报（403）', res.status === 403, 'status=' + res.status);

    // 订单 C 取消后（未支付取消）依然不能上报
    await request('POST', '/api/orders/' + orderC + '/cancel', {}, tokens.cust1);
    res = await reportIssue(orderC, tokens.rider1, { issue_type: 'other', description: '已取消' });
    record('C5 已取消订单不能上报', res.status === 403 || res.status === 409, 'status=' + res.status);

    // 伪造字段被忽略
    res = await reportIssue(orderA, tokens.rider1, {
      issue_type: 'other',
      description: '伪造字段',
      rider_user_id: ids.rider02,
      status: 'resolved',
      admin_note: '前端伪造的备注'
    });

    record(
      'C6 前端伪造的 rider_user_id / status / admin_note 一律不生效（幂等返回原记录）',
      res.status === 200 && dataOf(res).reused === true && Number(dataOf(res).issue.id) === Number(issueA.id),
      JSON.stringify(res.body).slice(0, 200)
    );

    const [forgeRows] = await conn.query(
      'SELECT rider_user_id, status, admin_note FROM delivery_issues WHERE id = ?',
      [issueA.id]
    );
    record(
      'C7 库里仍记录在真实骑手名下，状态仍为 open，备注为空',
      Number(forgeRows[0].rider_user_id) === ids.rider01 &&
        forgeRows[0].status === 'open' &&
        forgeRows[0].admin_note === '',
      JSON.stringify(forgeRows[0])
    );

    // ================= D. delivering 可上报 =================
    const orderB = await makeReadyOrder(tokens.cust1, TAG + '配送中订单B');
    await request('POST', '/api/rider/orders/' + orderB + '/accept', {}, tokens.rider1);
    res = await request('POST', '/api/rider/orders/' + orderB + '/pickup', {}, tokens.rider1);
    record('D1 订单 B 已取餐进入 delivering', res.status === 200 && dataOf(res).status === 'delivering', 'status=' + res.status);

    res = await reportIssue(orderB, tokens.rider1, {
      issue_type: 'address_problem',
      description: '小区门牌找不到'
    });
    const issueB = dataOf(res).issue || {};
    if (issueB.id) createdIssueIds.push(issueB.id);

    record(
      'D2 当前骑手可以对 delivering 订单上报异常',
      res.status === 200 && res.body.code === 0 && dataOf(res).reused === false && issueB.status === 'open',
      JSON.stringify(res.body).slice(0, 200)
    );

    // ================= E. 入参校验 =================
    const orderE = await makeReadyOrder(tokens.cust1, TAG + '校验订单E');
    await request('POST', '/api/rider/orders/' + orderE + '/accept', {}, tokens.rider1);

    res = await reportIssue(orderE, tokens.rider1, { issue_type: 'other', description: '   ' });
    record(
      'E1 选择 other 但不填说明被拒绝（400）',
      res.status === 400 && String(res.body.message || '').indexOf('必须填写异常说明') >= 0,
      'status=' + res.status + ' msg=' + (res.body && res.body.message)
    );

    res = await reportIssue(orderE, tokens.rider1, { issue_type: 'bogus_type', description: 'x' });
    record('E2 非法异常类型被拒绝（400）', res.status === 400, 'status=' + res.status);

    res = await reportIssue(orderE, tokens.rider1, { issue_type: 'food_damaged', description: 'x'.repeat(501) });
    record('E3 说明超长被拒绝（400，上限 500 字）', res.status === 400, 'status=' + res.status + ' msg=' + (res.body && res.body.message));

    res = await reportIssue(orderE, tokens.rider1, { issue_type: 'food_damaged' });
    const issueE = dataOf(res).issue || {};
    if (issueE.id) createdIssueIds.push(issueE.id);
    record(
      'E4 非 other 类型允许不填说明',
      res.status === 200 && res.body.code === 0 && issueE.description === '',
      JSON.stringify(res.body).slice(0, 200)
    );

    // 数据库层约束兜底：类型/状态枚举 + other 必须有说明
    let checkError = '';
    try {
      await conn.query(
        "INSERT INTO delivery_issues (order_id, rider_user_id, issue_type, description, status) VALUES (?, ?, 'bogus', 'x', 'open')",
        [orderE, ids.rider01]
      );
    } catch (error) {
      checkError = error.code || '';
    }
    record('E5 数据库 CHECK 拦住非法异常类型', checkError === 'ER_CHECK_CONSTRAINT_VIOLATED', 'code=' + checkError);

    let otherError = '';
    try {
      await conn.query(
        "INSERT INTO delivery_issues (order_id, rider_user_id, issue_type, description, status) VALUES (?, ?, 'other', '', 'open')",
        [orderE, ids.rider01]
      );
    } catch (error) {
      otherError = error.code || '';
    }
    record('E6 数据库 CHECK 拦住「other 但没有说明」', otherError === 'ER_CHECK_CONSTRAINT_VIOLATED', 'code=' + otherError);

    // ================= F. resolved 后可重新上报 =================
    res = await request(
      'POST',
      '/api/admin/delivery-issues/' + issueA.id + '/resolve',
      { admin_note: '已联系商家补做出餐' },
      tokens.admin
    );
    record('F1 管理员处理完成订单 A 的异常', res.status === 200 && dataOf(res).issue.status === 'resolved', JSON.stringify(res.body).slice(0, 200));

    res = await request('GET', '/api/orders/' + orderA, undefined, tokens.cust1);
    record(
      'F2 处理完成后顾客侧异常提示消失',
      res.status === 200 && dataOf(res).delivery_issue === null,
      JSON.stringify(dataOf(res).delivery_issue)
    );

    res = await reportIssue(orderA, tokens.rider1, {
      issue_type: 'customer_unreachable',
      description: '这次是联系不上顾客'
    });
    const issueA2 = dataOf(res).issue || {};
    if (issueA2.id) createdIssueIds.push(issueA2.id);

    record(
      'F3 resolved 之后可以针对新情况重新上报（新记录、新 id）',
      res.status === 200 &&
        res.body.code === 0 &&
        dataOf(res).reused === false &&
        issueA2.status === 'open' &&
        Number(issueA2.id) !== Number(issueA.id),
      JSON.stringify(res.body).slice(0, 200)
    );

    const [countsA] = await conn.query(
      "SELECT status, COUNT(*) AS c FROM delivery_issues WHERE order_id = ? GROUP BY status",
      [orderA]
    );
    const statusMap = {};
    countsA.forEach((row) => {
      statusMap[row.status] = Number(row.c);
    });
    record(
      'F4 该订单库里 = 1 条 resolved + 1 条 open（历史保留）',
      statusMap.resolved === 1 && statusMap.open === 1,
      JSON.stringify(statusMap)
    );

    let activeDupError = '';
    try {
      await conn.query(
        "INSERT INTO delivery_issues (order_id, rider_user_id, issue_type, description, status) VALUES (?, ?, 'food_damaged', 'x', 'open')",
        [orderA, ids.rider01]
      );
    } catch (error) {
      activeDupError = error.code || '';
    }
    record(
      'F5 唯一键保证同一订单只能有一条未解决异常',
      activeDupError === 'ER_DUP_ENTRY',
      'code=' + activeDupError
    );

    // ================= G. suspended 骑手仍可上报 =================
    // 先记下 rider03 的原始状态，并把环境拉回 approved：
    // 库里可能残留上一轮测试留下的 suspended，本套件不依赖外部状态。
    const [r3Profile] = await conn.query('SELECT status FROM rider_profiles WHERE user_id = ?', [ids.rider03]);
    rider3Snapshots.push(r3Profile.length > 0 ? r3Profile[0].status : null);

    if (r3Profile.length === 0 || r3Profile[0].status !== 'approved') {
      await request('POST', '/api/admin/riders/' + ids.rider03 + '/resume', { reason: TAG + '预备' }, tokens.admin);
    }

    const orderG = await makeReadyOrder(tokens.cust1, TAG + '暂停骑手订单G');
    res = await request('POST', '/api/rider/orders/' + orderG + '/accept', {}, tokens.rider3);
    record('G1 rider03 接单成功（先确保其资格为 approved）', res.status === 200 && dataOf(res).status === 'rider_accepted', 'status=' + res.status + ' body=' + JSON.stringify(res.body).slice(0, 160));

    res = await request(
      'POST',
      '/api/admin/riders/' + ids.rider03 + '/suspend',
      { reason: TAG + '压测暂停' },
      tokens.admin
    );
    record('G2 管理员暂停 rider03 接单资格', res.status === 200, 'status=' + res.status);

    res = await reportIssue(orderG, tokens.rider3, {
      issue_type: 'food_damaged',
      description: '包装破损'
    });
    const issueG = dataOf(res).issue || {};
    if (issueG.id) createdIssueIds.push(issueG.id);
    record(
      'G3 suspended 骑手对已有配送订单仍可上报异常',
      res.status === 200 && res.body.code === 0 && issueG.status === 'open',
      JSON.stringify(res.body).slice(0, 200)
    );

    res = await request('POST', '/api/rider/orders/' + orderC + '/accept', {}, tokens.rider3);
    record(
      'G4 suspended 骑手仍然不能抢新单（403 RIDER_SUSPENDED）',
      res.status === 403 && errCode(res) === 'RIDER_SUSPENDED',
      'status=' + res.status + ' code=' + errCode(res)
    );

    await request('POST', '/api/admin/riders/' + ids.rider03 + '/resume', {}, tokens.admin);

    // ================= H. 管理员列表 / 筛选 / 详情 =================
    res = await request('GET', '/api/admin/delivery-issues?status=all&page=1&page_size=20', undefined, tokens.admin);
    const listData = dataOf(res);
    const list = listData.list || [];
    const myRow = list.find((row) => Number(row.id) === Number(issueB.id)) || {};

    record(
      'H1 管理员列表可用并返回订单号 / 店铺 / 骑手 / 类型 / 状态',
      res.status === 200 &&
        res.body.code === 0 &&
        list.length > 0 &&
        Boolean(myRow.order_no) &&
        Boolean(myRow.shop_name) &&
        myRow.issue_type_text === '地址不清或无法找到交付位置' &&
        Boolean(myRow.status_text) &&
        Boolean(myRow.order_status_text),
      JSON.stringify(myRow).slice(0, 260)
    );

    const listJson = JSON.stringify(list);
    record(
      'H2 列表不返回手机号与详细地址',
      listJson.indexOf('receiver_phone') === -1 &&
        listJson.indexOf('delivery_address') === -1 &&
        listJson.indexOf('13000001111') === -1,
      'keys=' + JSON.stringify(Object.keys(myRow))
    );

    res = await request('GET', '/api/admin/delivery-issues?status=open&page=1&page_size=20', undefined, tokens.admin);
    const openOnly = (dataOf(res).list || []).every((row) => row.status === 'open');
    record('H3 status=open 筛选只返回待处理', res.status === 200 && openOnly, 'len=' + (dataOf(res).list || []).length);

    res = await request(
      'GET',
      '/api/admin/delivery-issues?status=all&issue_type=food_damaged&page=1&page_size=20',
      undefined,
      tokens.admin
    );
    const typed = dataOf(res).list || [];
    record(
      'H4 按异常类型筛选生效',
      res.status === 200 && typed.length > 0 && typed.every((row) => row.issue_type === 'food_damaged'),
      JSON.stringify(typed.map((row) => row.issue_type))
    );

    res = await request('GET', '/api/admin/delivery-issues?date_from=2026-13-40', undefined, tokens.admin);
    record('H5 非法日期被拒绝（400）', res.status === 400, 'status=' + res.status);

    res = await request('GET', '/api/admin/delivery-issues?status=all&page=1&page_size=1', undefined, tokens.admin);
    record(
      'H6 分页：page_size=1 时只给一条且 has_more 正确',
      res.status === 200 && (dataOf(res).list || []).length === 1 && dataOf(res).has_more === true,
      JSON.stringify({ len: (dataOf(res).list || []).length, has_more: dataOf(res).has_more, total: dataOf(res).total })
    );

    res = await request('GET', '/api/admin/delivery-issues/' + issueB.id, undefined, tokens.admin);
    const detail = dataOf(res).issue || {};
    record(
      'H7 详情返回脱敏手机号与脱敏地址，且不含完整手机号',
      res.status === 200 &&
        String(detail.customer_phone_masked || '').indexOf('****') > 0 &&
        String(detail.delivery_address_masked || '').indexOf('***') > 0 &&
        JSON.stringify(detail).indexOf('13000001111') === -1 &&
        JSON.stringify(detail).indexOf(TAG + '配送地址') === -1,
      JSON.stringify({ phone: detail.customer_phone_masked, addr: detail.delivery_address_masked })
    );
    record(
      'H8 详情明确标注没有自动取消 / 退款 / 改派 / 改状态能力',
      detail.automation &&
        detail.automation.cancels_order === false &&
        detail.automation.refunds_money === false &&
        detail.automation.reassigns_rider === false &&
        detail.automation.changes_order_status === false,
      JSON.stringify(detail.automation)
    );

    // ================= I. 权限隔离 =================
    for (const [label, token] of [
      ['顾客', tokens.cust1],
      ['商家', tokens.merchant],
      ['骑手', tokens.rider1]
    ]) {
      res = await request('GET', '/api/admin/delivery-issues', undefined, token);
      record('I2 ' + label + '不能查看配送异常列表（403）', res.status === 403, 'status=' + res.status);
    }

    res = await request(
      'POST',
      '/api/admin/delivery-issues/' + issueB.id + '/resolve',
      { admin_note: '顾客越权' },
      tokens.cust1
    );
    record('I3 顾客不能处理配送异常（403）', res.status === 403, 'status=' + res.status);

    res = await request(
      'POST',
      '/api/admin/delivery-issues/' + issueB.id + '/processing',
      {},
      tokens.merchant
    );
    record('I4 商家不能处理配送异常（403）', res.status === 403, 'status=' + res.status);

    res = await request('GET', '/api/admin/delivery-issues?status=all', undefined, tokens.owner);
    record('I5 系统所有者（super_admin）可以查看', res.status === 200, 'status=' + res.status);

    // 骑手只能看自己上报的
    res = await request('GET', '/api/rider/issues?page=1&page_size=20', undefined, tokens.rider2);
    const rider2List = dataOf(res).list || [];
    record(
      'I6 骑手接口只返回自己上报的异常',
      res.status === 200 && rider2List.every((row) => Number(row.id) !== Number(issueB.id)),
      JSON.stringify(rider2List.map((row) => row.id))
    );

    res = await request('GET', '/api/rider/issues?page=1&page_size=20', undefined, tokens.rider1);
    const rider1List = dataOf(res).list || [];
    const rider1Json = JSON.stringify(rider1List);
    record(
      'I7 骑手列表包含自己上报的记录且不含 admin_note / processed_by',
      res.status === 200 &&
        rider1List.some((row) => Number(row.id) === Number(issueB.id)) &&
        rider1Json.indexOf('admin_note') === -1 &&
        rider1Json.indexOf('processed_by') === -1,
      'keys=' + JSON.stringify(Object.keys(rider1List[0] || {}))
    );

    res = await request('GET', '/api/rider/issues?status=bogus', undefined, tokens.rider1);
    record('I8 骑手列表非法 status 筛选被拒绝（400）', res.status === 400, 'status=' + res.status);

    // ================= J. 处理流转与审计 =================
    const beforeOrderB = await orderSnapshot(orderB);

    res = await request(
      'POST',
      '/api/admin/delivery-issues/' + issueB.id + '/processing',
      {},
      tokens.admin
    );
    record(
      'J1 open → processing 成功，记录处理人',
      res.status === 200 &&
        dataOf(res).issue.status === 'processing' &&
        dataOf(res).issue.status_text === '处理中',
      JSON.stringify(res.body).slice(0, 200)
    );

    // 处理中阶段顾客仍然只看到那一句通用提示
    res = await request('GET', '/api/orders/' + orderB, undefined, tokens.cust1);
    record(
      'J1b processing 阶段顾客仍只看到统一提示（无内部信息）',
      res.status === 200 &&
        dataOf(res).delivery_issue &&
        dataOf(res).delivery_issue.notice === '配送异常，平台正在处理' &&
        Object.keys(dataOf(res).delivery_issue).length === 1,
      JSON.stringify(dataOf(res).delivery_issue)
    );

    const [procRows] = await conn.query(
      'SELECT processed_by, processed_at FROM delivery_issues WHERE id = ?',
      [issueB.id]
    );
    record(
      'J2 处理人 / 处理时间落库',
      procRows[0].processed_by !== null && Boolean(procRows[0].processed_at),
      JSON.stringify(procRows[0])
    );

    res = await request('POST', '/api/admin/delivery-issues/' + issueB.id + '/processing', {}, tokens.admin);
    record(
      'J3 重复标记处理中被拒绝（409 ISSUE_ALREADY_PROCESSING）',
      res.status === 409 && errCode(res) === 'ISSUE_ALREADY_PROCESSING',
      'status=' + res.status + ' code=' + errCode(res)
    );

    res = await request('POST', '/api/admin/delivery-issues/' + issueB.id + '/resolve', {}, tokens.admin);
    record(
      'J4 处理完成必须填写处理结果（400）',
      res.status === 400 && String(res.body.message || '').indexOf('必须填写处理结果') >= 0,
      'status=' + res.status + ' msg=' + (res.body && res.body.message)
    );

    res = await request(
      'POST',
      '/api/admin/delivery-issues/' + issueB.id + '/resolve',
      { admin_note: '已电话指导骑手找到门牌，配送完成' },
      tokens.admin
    );
    record(
      'J5 processing → resolved 成功，处理结果落库',
      res.status === 200 &&
        dataOf(res).issue.status === 'resolved' &&
        dataOf(res).issue.status_text === '已处理完成',
      JSON.stringify(res.body).slice(0, 200)
    );

    const [resolvedRows] = await conn.query(
      'SELECT admin_note, resolved_by, resolved_at FROM delivery_issues WHERE id = ?',
      [issueB.id]
    );
    record(
      'J6 处理结果 / 完成人 / 完成时间落库',
      resolvedRows[0].admin_note === '已电话指导骑手找到门牌，配送完成' &&
        resolvedRows[0].resolved_by !== null &&
        Boolean(resolvedRows[0].resolved_at),
      JSON.stringify(resolvedRows[0])
    );

    res = await request(
      'POST',
      '/api/admin/delivery-issues/' + issueB.id + '/resolve',
      { admin_note: '重复处理' },
      tokens.admin
    );
    record(
      'J7 resolved 不能重复处理（409 ISSUE_ALREADY_RESOLVED）',
      res.status === 409 && errCode(res) === 'ISSUE_ALREADY_RESOLVED',
      'status=' + res.status + ' code=' + errCode(res)
    );

    res = await request('POST', '/api/admin/delivery-issues/' + issueB.id + '/processing', {}, tokens.admin);
    record(
      'J8 resolved 不能改回处理中（409）',
      res.status === 409,
      'status=' + res.status + ' code=' + errCode(res)
    );

    const [noteAfter] = await conn.query('SELECT admin_note FROM delivery_issues WHERE id = ?', [issueB.id]);
    record(
      'J9 被拒绝的重复处理没有改写已有处理结果',
      noteAfter[0].admin_note === '已电话指导骑手找到门牌，配送完成',
      noteAfter[0].admin_note
    );

    record(
      'J10 处理动作没有改变订单状态 / 骑手 / 费用快照 / 退款记录',
      (await orderSnapshot(orderB)) === beforeOrderB,
      'before=' + beforeOrderB + ' after=' + (await orderSnapshot(orderB))
    );

    const [auditRows] = await conn.query(
      "SELECT action, target_type, target_id, detail_json FROM audit_logs WHERE action IN ('order:issue:processing','order:issue:resolve') AND target_id = ? ORDER BY id",
      [String(issueB.id)]
    );
    record(
      'J11 处理动作写了审计日志（processing + resolve）',
      auditRows.length === 2 &&
        auditRows[0].action === 'order:issue:processing' &&
        auditRows[1].action === 'order:issue:resolve' &&
        auditRows[0].target_type === 'delivery_issue',
      JSON.stringify(auditRows.map((r) => r.action))
    );

    const auditJson = JSON.stringify(auditRows);
    record(
      'J12 审计 detail 不含手机号 / 地址',
      auditJson.indexOf('13000001111') === -1 && auditJson.indexOf(TAG + '配送地址') === -1,
      auditJson.slice(0, 200)
    );

    // ================= K. 顾客可见性 =================
    res = await request('GET', '/api/orders/' + orderE, undefined, tokens.cust1);
    const customerNav = dataOf(res);
    record(
      'K1 存在 open 异常时顾客只看到「配送异常，平台正在处理」这一句',
      res.status === 200 &&
        customerNav.delivery_issue &&
        customerNav.delivery_issue.notice === '配送异常，平台正在处理' &&
        Object.keys(customerNav.delivery_issue).length === 1,
      JSON.stringify(customerNav.delivery_issue)
    );

    const customerJson = JSON.stringify(customerNav);
    record(
      'K2 顾客响应里没有异常类型、处理备注、管理员信息',
      customerJson.indexOf('admin_note') === -1 &&
        customerJson.indexOf('processed_by') === -1 &&
        customerJson.indexOf('已电话指导骑手找到门牌') === -1,
      'len=' + customerJson.length
    );

    res = await request('GET', '/api/orders/' + orderA, undefined, tokens.cust2);
    record('K3 顾客看别人的订单仍然被拒绝（403）', res.status === 403, 'status=' + res.status);

    res = await request('GET', '/api/rider/tasks', undefined, tokens.rider1);
    const mine = dataOf(res).mine || [];
    const taskB = mine.find((item) => Number(item.id) === Number(orderB)) || {};
    const taskA = mine.find((item) => Number(item.id) === Number(orderA)) || {};
    record(
      'K4 骑手任务列表：未解决异常有提示且不可重复上报，已解决后提示消失并可再次上报',
      Boolean(taskA.issue) &&
        taskA.issue.status === 'open' &&
        taskA.can_report_issue === false &&
        taskB.issue === null &&
        taskB.can_report_issue === true,
      JSON.stringify({ B: taskB.issue, Bcan: taskB.can_report_issue, A: taskA.issue, Acan: taskA.can_report_issue })
    );

    // ================= L. 已送达 / 已完成不能上报 =================
    const orderL = await makeReadyOrder(tokens.cust1, TAG + '已送达订单L');
    await request('POST', '/api/rider/orders/' + orderL + '/accept', {}, tokens.rider1);
    await request('POST', '/api/rider/orders/' + orderL + '/pickup', {}, tokens.rider1);
    await request('POST', '/api/rider/orders/' + orderL + '/deliver', {}, tokens.rider1);

    res = await reportIssue(orderL, tokens.rider1, { issue_type: 'food_damaged' });
    record(
      'L1 已送达（delivered）订单不能上报异常（409）',
      res.status === 409 && errCode(res) === 'ORDER_STATUS_NOT_REPORTABLE',
      'status=' + res.status + ' code=' + errCode(res)
    );

    await request('POST', '/api/orders/' + orderL + '/complete', {}, tokens.cust1);
    res = await reportIssue(orderL, tokens.rider1, { issue_type: 'food_damaged' });
    record(
      'L2 已完成（completed）订单不能上报异常（409）',
      res.status === 409 && errCode(res) === 'ORDER_STATUS_NOT_REPORTABLE',
      'status=' + res.status + ' code=' + errCode(res)
    );

    // 主流程未回归：带着未解决异常，骑手仍然能按原规则取餐 → 送达
    const pickupE = await request('POST', '/api/rider/orders/' + orderE + '/pickup', {}, tokens.rider1);
    const deliverE = await request('POST', '/api/rider/orders/' + orderE + '/deliver', {}, tokens.rider1);
    const [statusE] = await conn.query('SELECT status FROM orders WHERE id = ?', [orderE]);

    record(
      'L3 存在未解决异常时，骑手仍能正常取餐与送达（异常不阻断履约）',
      pickupE.status === 200 &&
        pickupE.body.data.status === 'delivering' &&
        deliverE.status === 200 &&
        deliverE.body.data.status === 'delivered' &&
        statusE[0].status === 'delivered',
      JSON.stringify({ pickup: pickupE.status, deliver: deliverE.status, final: statusE[0].status })
    );

    // 管理端页面对参数的错误处理
    res = await request('GET', '/api/admin/delivery-issues/999999999', undefined, tokens.admin);
    record('L4 不存在的异常 id 返回 404', res.status === 404, 'status=' + res.status);

    res = await request('GET', '/api/admin/delivery-issues?status=bogus', undefined, tokens.admin);
    record('L5 管理员列表非法 status 返回 400', res.status === 400, 'status=' + res.status);
  } finally {
    // ---------- 清理 ----------
    if (createdIssueIds.length > 0) {
      const placeholders = createdIssueIds.map(() => '?').join(', ');
      await conn.query('DELETE FROM delivery_issues WHERE id IN (' + placeholders + ')', createdIssueIds);
    }

    if (createdOrderIds.length > 0) {
      const placeholders = createdOrderIds.map(() => '?').join(', ');
      await conn.query('DELETE FROM delivery_issues WHERE order_id IN (' + placeholders + ')', createdOrderIds);
      await conn.query('DELETE FROM refund_requests WHERE order_id IN (' + placeholders + ')', createdOrderIds);
      await conn.query('DELETE FROM order_status_logs WHERE order_id IN (' + placeholders + ')', createdOrderIds);
      await conn.query('DELETE FROM order_items WHERE order_id IN (' + placeholders + ')', createdOrderIds);
      await conn.query('DELETE FROM orders WHERE id IN (' + placeholders + ')', createdOrderIds);
    }

    // rider03 状态还原
    if (rider3Snapshots.length > 0) {
      await conn.query('UPDATE rider_profiles SET status = ? WHERE user_id = ?', [
        rider3Snapshots[0] || 'approved',
        ids.rider03
      ]);
    }

    const [leftIssues] = await conn.query(
      'SELECT COUNT(*) AS c FROM delivery_issues WHERE order_id IN (SELECT id FROM orders WHERE receiver_name LIKE ?)',
      [TAG + '%']
    );
    record('Z1 测试产生的配送异常记录已清理', Number(leftIssues[0].c) === 0, 'rows=' + leftIssues[0].c);

    const [leftOrders] = await conn.query('SELECT COUNT(*) AS c FROM orders WHERE receiver_name LIKE ?', [TAG + '%']);
    record('Z2 测试订单已清理', Number(leftOrders[0].c) === 0, 'rows=' + leftOrders[0].c);

    const [leftProfile] = await conn.query('SELECT status FROM rider_profiles WHERE user_id = ?', [ids.rider03]);
    const expectedR3 = rider3Snapshots.length > 0 ? rider3Snapshots[0] : null;
    record(
      'Z3 rider03 接单资格已还原为运行前的状态（' + String(expectedR3) + '）',
      leftProfile.length === 0 || leftProfile[0].status === expectedR3,
      JSON.stringify(leftProfile[0] || null) + ' expected=' + expectedR3
    );

    await conn.end();

    const failed = results.filter((item) => !item.ok).length;
    fs.writeFileSync(
      path.join(__dirname, 'result-issues.json'),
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
    path.join(__dirname, 'result-issues.json'),
    JSON.stringify({ error: String(error && error.message), results }, null, 2),
    'utf8'
  );
  process.exit(1);
});
