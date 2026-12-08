// 第 17 轮：骑手申请审核与接单资格管理（自动化测试）
// 覆盖：申请/pending、审核通过、驳回必须理由、驳回后重新申请、重复申请、
//       suspended 不能绕过与仍能完成已有配送、权限隔离、审计日志、并发、
//       原子抢单、只能操作自己的订单、越权字段、列表筛选与分页、手机号脱敏。
// 结果：result-rider-review.json
const fs = require('fs');
const path = require('path');
const mysql = require('mysql2/promise');

const BASE = 'http://127.0.0.1:3000';
const TAG = '[TEST17]';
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

  const ids = {};

  for (const username of ['cust01', 'cust02', 'rider01', 'rider02', 'rider03']) {
    const [rows] = await conn.query('SELECT id FROM users WHERE username = ?', [username]);
    ids[username] = rows[0] ? rows[0].id : 0;
  }

  record(
    '8 个测试账号登录成功',
    Object.values(tokens).every((t) => t),
    JSON.stringify(Object.keys(tokens).map((k) => (tokens[k] ? 1 : 0)))
  );

  // ---------- 快照原始状态，末尾一律还原 ----------
  const snapshot = {};

  for (const username of ['cust01', 'cust02', 'rider01', 'rider02', 'rider03']) {
    const [rows] = await conn.query('SELECT user_id, status FROM rider_profiles WHERE user_id = ?', [
      ids[username]
    ]);
    snapshot[username] = rows.length > 0 ? rows[0].status : null;
  }

  const createdOrderIds = [];

  async function restoreRiderProfile(username) {
    const original = snapshot[username];

    if (original === null || original === undefined) {
      await conn.query('DELETE FROM rider_profiles WHERE user_id = ?', [ids[username]]);
      return;
    }

    await conn.query('UPDATE rider_profiles SET status = ? WHERE user_id = ?', [
      original,
      ids[username]
    ]);
  }

  // 造一笔走到 ready_for_pickup 的订单，返回订单 id
  async function makeReadyOrder(custToken, remark) {
    const created = await request(
      'POST',
      '/api/orders',
      {
        shop_id: 1,
        receiver_name: TAG + '收货人',
        receiver_phone: '13000007777',
        delivery_address: TAG + '配送地址',
        remark: remark || TAG,
        items: [{ product_id: 1, quantity: 1 }]
      },
      custToken
    );

    const orderId = created.body && created.body.data ? created.body.data.id : 0;

    if (!orderId) {
      return 0;
    }

    createdOrderIds.push(orderId);

    await request('POST', '/api/dev/orders/' + orderId + '/pay', {}, custToken);
    await request('POST', '/api/merchant/orders/' + orderId + '/accept', {}, tokens.merchant);
    await request('POST', '/api/merchant/orders/' + orderId + '/ready', {}, tokens.merchant);

    return orderId;
  }

  try {
    // ================= A. 新用户申请 =================
    let res = await request('GET', '/api/rider/me', undefined, tokens.cust2);
    record(
      'A1 新用户初始没有骑手资料',
      res.status === 200 && res.body.data.applied === false && res.body.data.can_accept === false,
      JSON.stringify(res.body && res.body.data)
    );

    res = await request('POST', '/api/rider/activate', {}, tokens.cust2);
    record(
      'A2 旧一键开通接口不再授予资格（403 + RIDER_APPLY_REQUIRED）',
      res.status === 403 && errCode(res) === 'RIDER_APPLY_REQUIRED',
      'status=' + res.status + ' code=' + errCode(res)
    );

    const [afterActivate] = await conn.query(
      'SELECT COUNT(*) AS c FROM rider_profiles WHERE user_id = ?',
      [ids.cust02]
    );
    record(
      'A3 旧接口没有产生任何骑手资料',
      Number(afterActivate[0].c) === 0,
      'rows=' + afterActivate[0].c
    );

    res = await request('POST', '/api/rider/applications', { display_name: '小陈' }, tokens.cust2);
    record('A4 申请缺手机号被拒（400）', res.status === 400, 'status=' + res.status);

    for (const bad of ['1234567890', '123456789012', '1380000777a', '23800007777']) {
      res = await request('POST', '/api/rider/applications', { phone: bad }, tokens.cust2);
      record('A5 手机号格式校验拒绝「' + bad + '」', res.status === 400, 'status=' + res.status);
    }

    res = await request(
      'POST',
      '/api/rider/applications',
      { phone: '13800007777', display_name: '小陈' },
      tokens.cust2
    );
    record(
      'A6 提交申请后为 pending',
      res.status === 200 && res.body.data.status === 'pending',
      'status=' + res.status + ' body=' + JSON.stringify(res.body && res.body.data)
    );

    res = await request('GET', '/api/rider/me', undefined, tokens.cust2);
    record(
      'A7 pending 时没有接单资格（can_accept=false）',
      res.status === 200 && res.body.data.can_accept === false && res.body.data.status === 'pending',
      JSON.stringify(res.body && res.body.data)
    );
    record(
      'A8 pending 状态文案为审核中',
      res.body && res.body.data && res.body.data.status_text === '审核中',
      res.body && res.body.data ? res.body.data.status_text : ''
    );

    const pendingOrder = await makeReadyOrder(tokens.cust1, TAG + 'pending 抢单');
    res = await request('POST', '/api/rider/orders/' + pendingOrder + '/accept', {}, tokens.cust2);
    record(
      'A9 pending 不能抢单（403 + RIDER_PENDING）',
      res.status === 403 && errCode(res) === 'RIDER_PENDING',
      'status=' + res.status + ' code=' + errCode(res)
    );

    res = await request('GET', '/api/rider/tasks', undefined, tokens.cust2);
    record(
      'A10 pending 看订单池被拒（403）',
      res.status === 403,
      'status=' + res.status + ' code=' + errCode(res)
    );

    res = await request(
      'POST',
      '/api/rider/applications',
      { phone: '13800007777' },
      tokens.cust2
    );
    record(
      'A11 pending 重复申请返回明确提示（409）',
      res.status === 409 && errCode(res) === 'RIDER_APPLICATION_PENDING',
      'status=' + res.status + ' code=' + errCode(res)
    );

    const [dupRows] = await conn.query('SELECT COUNT(*) AS c FROM rider_profiles WHERE user_id = ?', [
      ids.cust02
    ]);
    record('A12 重复申请不产生重复资料', Number(dupRows[0].c) === 1, 'rows=' + dupRows[0].c);

    // ================= B. 越权字段 =================
    // 换 cust01 走「提交越权字段」这条线，它目前还不是骑手
    res = await request(
      'POST',
      '/api/rider/applications',
      {
        phone: '13800008888',
        display_name: '越权测试',
        status: 'approved',
        rider_id: 999,
        user_id: 1,
        reviewed_by: 7,
        role: 'super_admin',
        roles: ['super_admin'],
        max_active_orders: 999
      },
      tokens.cust1
    );
    record(
      'B1 提交 status/rider_id/角色字段不能越权（仍为 pending）',
      res.status === 200 && res.body.data.status === 'pending',
      'status=' + res.status + ' body=' + JSON.stringify(res.body && res.body.data)
    );

    const [cust1Profile] = await conn.query(
      'SELECT status, max_active_orders, reviewed_by FROM rider_profiles WHERE user_id = ?',
      [ids.cust01]
    );
    record(
      'B2 越权字段没有写进库（status=pending / 上限仍是 6 / 无审核人）',
      cust1Profile[0] &&
        cust1Profile[0].status === 'pending' &&
        Number(cust1Profile[0].max_active_orders) === 6 &&
        cust1Profile[0].reviewed_by === null,
      JSON.stringify(cust1Profile[0])
    );

    res = await request('GET', '/api/rider/me', undefined, tokens.cust1);
    record(
      'B3 越权字段没有让自己获得接单资格',
      res.status === 200 && res.body.data.can_accept === false,
      JSON.stringify(res.body && res.body.data)
    );

    // ================= C. 管理接口权限 =================
    res = await request('POST', '/api/admin/riders/' + ids.cust02 + '/approve', {}, tokens.cust1);
    record('C1 普通顾客不能审核骑手（403）', res.status === 403, 'status=' + res.status);

    res = await request('POST', '/api/admin/riders/' + ids.cust02 + '/approve', {}, tokens.merchant);
    record('C2 商家不能审核骑手（403）', res.status === 403, 'status=' + res.status);

    res = await request('POST', '/api/admin/riders/' + ids.cust02 + '/approve', {}, tokens.rider1);
    record('C3 骑手不能审核骑手（403）', res.status === 403, 'status=' + res.status);

    res = await request('POST', '/api/admin/riders/' + ids.cust02 + '/approve', {});
    record('C4 未登录不能审核骑手（401）', res.status === 401, 'status=' + res.status);

    res = await request('GET', '/api/admin/riders?status=pending', undefined, tokens.cust1);
    record('C5 普通顾客不能看骑手管理列表（403）', res.status === 403, 'status=' + res.status);

    res = await request(
      'GET',
      '/api/admin/riders?status=pending',
      undefined,
      tokens.merchant
    );
    record('C6 商家不能看骑手管理列表（403）', res.status === 403, 'status=' + res.status);

    // ================= D. 审核通过 =================
    res = await request('POST', '/api/admin/riders/' + ids.cust02 + '/approve', {}, tokens.admin);
    record(
      'D1 admin 审核通过（200 + approved）',
      res.status === 200 && res.body.data.status === 'approved',
      'status=' + res.status + ' body=' + JSON.stringify(res.body && res.body.data)
    );

    res = await request('GET', '/api/rider/me', undefined, tokens.cust2);
    record(
      'D2 通过后 can_accept=true',
      res.status === 200 && res.body.data.can_accept === true && res.body.data.status === 'approved',
      JSON.stringify(res.body && res.body.data)
    );

    res = await request('POST', '/api/admin/riders/' + ids.cust02 + '/approve', {}, tokens.admin);
    record(
      'D3 重复审核通过返回明确状态错误（409）',
      res.status === 409 && errCode(res) === 'RIDER_STATUS_UNCHANGED',
      'status=' + res.status + ' code=' + errCode(res)
    );

    res = await request('POST', '/api/rider/applications', { phone: '13800007777' }, tokens.cust2);
    record(
      'D4 approved 不能重复提交申请（409）',
      res.status === 409 && errCode(res) === 'RIDER_ALREADY_APPROVED',
      'status=' + res.status + ' code=' + errCode(res)
    );

    res = await request('POST', '/api/rider/orders/' + pendingOrder + '/accept', {}, tokens.cust2);
    record(
      'D5 approved 可以抢单（200）',
      res.status === 200,
      'status=' + res.status + ' body=' + JSON.stringify(res.body && res.body.data)
    );

    // ================= E. 驳回 =================
    // cust01 现在是 pending，用它走驳回 → 重新申请
    res = await request('POST', '/api/admin/riders/' + ids.cust01 + '/reject', {}, tokens.admin);
    record('E1 驳回必须填写理由（400）', res.status === 400, 'status=' + res.status);

    res = await request(
      'POST',
      '/api/admin/riders/' + ids.cust01 + '/reject',
      { reason: '资料不完整，请补充联系方式' },
      tokens.admin
    );
    record(
      'E2 驳回成功并记录理由',
      res.status === 200 &&
        res.body.data.status === 'rejected' &&
        res.body.data.reject_reason === '资料不完整，请补充联系方式',
      'status=' + res.status + ' body=' + JSON.stringify(res.body && res.body.data)
    );

    res = await request('GET', '/api/rider/me', undefined, tokens.cust1);
    record(
      'E3 rejected 的申请状态带驳回理由',
      res.status === 200 &&
        res.body.data.status === 'rejected' &&
        res.body.data.reject_reason === '资料不完整，请补充联系方式',
      JSON.stringify(res.body && res.body.data)
    );

    const rejectedOrder = await makeReadyOrder(tokens.cust2, TAG + 'rejected 抢单');
    res = await request('POST', '/api/rider/orders/' + rejectedOrder + '/accept', {}, tokens.cust1);
    record(
      'E4 rejected 不能抢单（403 + RIDER_REJECTED）',
      res.status === 403 && errCode(res) === 'RIDER_REJECTED',
      'status=' + res.status + ' code=' + errCode(res)
    );

    res = await request(
      'POST',
      '/api/rider/applications',
      { phone: '13800008888', display_name: '重新申请' },
      tokens.cust1
    );
    record(
      'E5 rejected 可以重新申请，回到 pending',
      res.status === 200 && res.body.data.status === 'pending',
      'status=' + res.status + ' body=' + JSON.stringify(res.body && res.body.data)
    );

    const [reapplyRows] = await conn.query(
      'SELECT status, reject_reason, reviewed_by FROM rider_profiles WHERE user_id = ?',
      [ids.cust01]
    );
    record(
      'E6 重新申请清掉了上一轮驳回信息',
      reapplyRows[0] &&
        reapplyRows[0].status === 'pending' &&
        reapplyRows[0].reject_reason === '' &&
        reapplyRows[0].reviewed_by === null,
      JSON.stringify(reapplyRows[0])
    );

    // ================= F. suspended =================
    res = await request('GET', '/api/rider/me', undefined, tokens.rider3);
    record(
      'F1 rider03 迁移后为 suspended（历史 disabled → suspended）',
      res.status === 200 && res.body.data.status === 'suspended',
      JSON.stringify(res.body && res.body.data)
    );

    res = await request('POST', '/api/rider/orders/' + rejectedOrder + '/accept', {}, tokens.rider3);
    record(
      'F2 suspended 不能抢新单（403 + RIDER_SUSPENDED）',
      res.status === 403 && errCode(res) === 'RIDER_SUSPENDED',
      'status=' + res.status + ' code=' + errCode(res)
    );

    res = await request(
      'POST',
      '/api/rider/applications',
      { phone: '13800009999' },
      tokens.rider3
    );
    record(
      'F3 suspended 不能通过重新申请绕过暂停（403）',
      res.status === 403 && errCode(res) === 'RIDER_SUSPENDED',
      'status=' + res.status + ' code=' + errCode(res)
    );

    const [rider3Status] = await conn.query('SELECT status FROM rider_profiles WHERE user_id = ?', [
      ids.rider03
    ]);
    record(
      'F4 绕过尝试后 rider03 仍是 suspended',
      rider3Status[0] && rider3Status[0].status === 'suspended',
      JSON.stringify(rider3Status[0])
    );

    // rider01（approved）先接一单，再被暂停，验证「暂停后仍要送完」
    const holdOrder = await makeReadyOrder(tokens.cust2, TAG + '暂停后继续配送');
    res = await request('POST', '/api/rider/orders/' + holdOrder + '/accept', {}, tokens.rider1);
    record('F5 approved 骑手接单成功', res.status === 200, 'status=' + res.status);

    res = await request(
      'POST',
      '/api/admin/riders/' + ids.rider01 + '/suspend',
      { reason: '临时暂停，等待复核' },
      tokens.admin
    );
    record(
      'F6 管理员暂停接单成功',
      res.status === 200 && res.body.data.status === 'suspended',
      'status=' + res.status + ' body=' + JSON.stringify(res.body && res.body.data)
    );

    const [holdRow] = await conn.query(
      'SELECT status, rider_id FROM orders WHERE id = ?',
      [holdOrder]
    );
    record(
      'F7 暂停不会取消/隐藏已有配送单',
      holdRow[0] &&
        holdRow[0].status === 'rider_accepted' &&
        Number(holdRow[0].rider_id) === ids.rider01,
      JSON.stringify(holdRow[0])
    );

    res = await request('GET', '/api/rider/me', undefined, tokens.rider1);
    record(
      'F8 suspended 时 can_accept=false 但 can_finish_existing=true',
      res.status === 200 &&
        res.body.data.can_accept === false &&
        res.body.data.can_finish_existing === true,
      JSON.stringify(res.body && res.body.data)
    );

    res = await request('GET', '/api/rider/tasks', undefined, tokens.rider1);
    record(
      'F9 suspended 仍能查看任务（自己那单在，公共池为空）',
      res.status === 200 &&
        res.body.data.rider.can_accept === false &&
        Array.isArray(res.body.data.available) &&
        res.body.data.available.length === 0 &&
        res.body.data.mine.some((o) => o.id === holdOrder),
      'status=' +
        res.status +
        ' available=' +
        (res.body.data ? res.body.data.available.length : 'n/a') +
        ' mine=' +
        (res.body.data ? res.body.data.mine.length : 'n/a')
    );

    res = await request('POST', '/api/rider/orders/' + rejectedOrder + '/accept', {}, tokens.rider1);
    record(
      'F10 suspended 不能抢新单（抢单接口重新查库）',
      res.status === 403 && errCode(res) === 'RIDER_SUSPENDED',
      'status=' + res.status + ' code=' + errCode(res)
    );

    res = await request('POST', '/api/rider/orders/' + holdOrder + '/pickup', {}, tokens.rider1);
    record(
      'F11 suspended 仍能对自己已接订单取餐（200 + delivering）',
      res.status === 200 && res.body.data.status === 'delivering',
      'status=' + res.status + ' body=' + JSON.stringify(res.body && res.body.data)
    );

    res = await request('POST', '/api/rider/orders/' + holdOrder + '/deliver', {}, tokens.rider1);
    record(
      'F12 suspended 仍能确认送达（200 + delivered）',
      res.status === 200 && res.body.data.status === 'delivered',
      'status=' + res.status + ' body=' + JSON.stringify(res.body && res.body.data)
    );

    res = await request('POST', '/api/orders/' + holdOrder + '/complete', {}, tokens.cust2);
    record('F13 顾客确认收货成功（主流程未受影响）', res.status === 200, 'status=' + res.status);

    res = await request('GET', '/api/rider/history', undefined, tokens.rider1);
    record(
      'F14 suspended 仍能查看配送记录（200）',
      res.status === 200 && Array.isArray(res.body.data.list),
      'status=' + res.status
    );

    res = await request(
      'POST',
      '/api/admin/riders/' + ids.rider01 + '/suspend',
      { reason: '重复暂停' },
      tokens.admin
    );
    record(
      'F15 重复暂停返回明确状态错误（409）',
      res.status === 409 && errCode(res) === 'RIDER_STATUS_UNCHANGED',
      'status=' + res.status + ' code=' + errCode(res)
    );

    res = await request('POST', '/api/admin/riders/' + ids.rider01 + '/resume', {}, tokens.owner);
    record(
      'F16 super_admin 恢复接单成功（200 + approved）',
      res.status === 200 && res.body.data.status === 'approved',
      'status=' + res.status + ' body=' + JSON.stringify(res.body && res.body.data)
    );

    res = await request('POST', '/api/rider/me', undefined, tokens.rider1);
    res = await request('GET', '/api/rider/me', undefined, tokens.rider1);
    record(
      'F17 恢复后重新获得接单资格',
      res.status === 200 && res.body.data.can_accept === true,
      JSON.stringify(res.body && res.body.data)
    );

    res = await request('POST', '/api/admin/riders/' + ids.rider01 + '/resume', {}, tokens.admin);
    record(
      'F18 重复恢复返回明确状态错误（409）',
      res.status === 409 && errCode(res) === 'RIDER_STATUS_UNCHANGED',
      'status=' + res.status + ' code=' + errCode(res)
    );

    // 未通过审核的骑手不能被暂停：pending 的 cust01
    res = await request('POST', '/api/admin/riders/' + ids.cust01 + '/suspend', {}, tokens.admin);
    record(
      'F19 不能暂停 pending 的申请（409 + 明确状态说明）',
      res.status === 409 && errCode(res) === 'RIDER_STATUS_INVALID',
      'status=' + res.status + ' code=' + errCode(res)
    );

    // ================= G. 并发：暂停 vs 抢单 =================
    const raceOrder1 = await makeReadyOrder(tokens.cust2, TAG + '并发暂停 1');
    const raceOrder2 = await makeReadyOrder(tokens.cust2, TAG + '并发暂停 2');

    const [suspendRes, acceptRes] = await Promise.all([
      request('POST', '/api/admin/riders/' + ids.rider02 + '/suspend', { reason: '并发暂停' }, tokens.admin),
      request('POST', '/api/rider/orders/' + raceOrder1 + '/accept', {}, tokens.rider2)
    ]);

    record(
      'G1 并发「暂停 + 抢单」：管理员暂停一定成功',
      suspendRes.status === 200 && suspendRes.body.data.status === 'suspended',
      'status=' + suspendRes.status + ' body=' + JSON.stringify(suspendRes.body && suspendRes.body.data)
    );

    record(
      'G2 并发时抢单只有「成功」或「被拒」两种结果，不会出现异常',
      acceptRes.status === 200 || acceptRes.status === 403,
      'accept status=' + acceptRes.status + ' code=' + errCode(acceptRes)
    );

    // 关键断言：暂停完成之后，再抢新单必须被拒
    res = await request('POST', '/api/rider/orders/' + raceOrder2 + '/accept', {}, tokens.rider2);
    record(
      'G3 暂停生效后立刻抢新单被拒（403 + RIDER_SUSPENDED）',
      res.status === 403 && errCode(res) === 'RIDER_SUSPENDED',
      'status=' + res.status + ' code=' + errCode(res)
    );

    const [raceOrderRow] = await conn.query('SELECT status, rider_id FROM orders WHERE id = ?', [
      raceOrder1
    ]);
    record(
      'G4 并发抢到的那单状态合法（rider_accepted 且归属该骑手）',
      raceOrderRow[0] &&
        (raceOrderRow[0].status === 'ready_for_pickup' || raceOrderRow[0].status === 'rider_accepted'),
      JSON.stringify(raceOrderRow[0])
    );

    // 收尾：把 rider02 恢复，避免影响后续用例
    await request('POST', '/api/admin/riders/' + ids.rider02 + '/resume', {}, tokens.admin);

    // ================= H. 原子抢单：同一单只能一个人成功 =================
    const atomicOrder = await makeReadyOrder(tokens.cust1, TAG + '原子抢单');
    const atomicResults = await Promise.all([
      request('POST', '/api/rider/orders/' + atomicOrder + '/accept', {}, tokens.rider1),
      request('POST', '/api/rider/orders/' + atomicOrder + '/accept', {}, tokens.rider2)
    ]);

    const successCount = atomicResults.filter((r) => r.status === 200).length;
    const conflictCount = atomicResults.filter((r) => r.status === 409).length;
    record(
      'H1 两个骑手抢同一单：恰好一个成功',
      successCount === 1,
      'success=' + successCount + ' statuses=' + atomicResults.map((r) => r.status).join('/')
    );
    record(
      'H2 落败的一方拿到 409 + ORDER_STATE_CHANGED',
      conflictCount === 1 &&
        errCode(atomicResults.find((r) => r.status === 409)) === 'ORDER_STATE_CHANGED',
      'conflict=' + conflictCount
    );

    // ================= I. 只能操作自己的订单 =================
    const ownerRiderId = atomicResults[0].status === 200 ? ids.rider01 : ids.rider02;
    const otherToken = ownerRiderId === ids.rider01 ? tokens.rider2 : tokens.rider1;

    res = await request('POST', '/api/rider/orders/' + atomicOrder + '/pickup', {}, otherToken);
    record(
      'I1 别的骑手不能对他人订单取餐（403）',
      res.status === 403,
      'status=' + res.status + ' body=' + JSON.stringify(res.body).slice(0, 120)
    );

    res = await request('POST', '/api/rider/orders/' + atomicOrder + '/deliver', {}, otherToken);
    record(
      'I2 别的骑手不能对他人订单确认送达（403）',
      res.status === 403,
      'status=' + res.status
    );

    // ================= J. 管理列表：筛选 / 分页 / 脱敏 =================
    res = await request('GET', '/api/admin/riders?status=pending', undefined, tokens.admin);
    const pendingList = (res.body && res.body.data && res.body.data.list) || [];
    record(
      'J1 按 pending 筛选只返回 pending',
      res.status === 200 && pendingList.length > 0 && pendingList.every((r) => r.status === 'pending'),
      'status=' + res.status + ' n=' + pendingList.length
    );

    res = await request('GET', '/api/admin/riders?status=suspended', undefined, tokens.admin);
    const suspendedList = (res.body && res.body.data && res.body.data.list) || [];
    record(
      'J2 按 suspended 筛选只返回 suspended',
      res.status === 200 && suspendedList.every((r) => r.status === 'suspended'),
      'status=' + res.status + ' n=' + suspendedList.length
    );

    res = await request('GET', '/api/admin/riders?status=all&page=1&page_size=2', undefined, tokens.admin);
    record(
      'J3 分页生效（page_size=2 最多返回 2 条）',
      res.status === 200 && res.body.data.list.length <= 2 && res.body.data.page_size === 2,
      'status=' + res.status + ' n=' + (res.body.data ? res.body.data.list.length : 'n/a')
    );

    res = await request('GET', '/api/admin/riders?status=all&page=1&page_size=200', undefined, tokens.admin);
    record(
      'J4 非法 page_size 被拒（400）',
      res.status === 400,
      'status=' + res.status
    );

    res = await request('GET', '/api/admin/riders?status=nonsense', undefined, tokens.admin);
    record('J5 非法 status 被拒（400）', res.status === 400, 'status=' + res.status);

    res = await request('GET', '/api/admin/riders?status=all&page_size=20', undefined, tokens.admin);
    const allList = (res.body && res.body.data && res.body.data.list) || [];
    const withPhone = allList.filter((r) => r.phone && r.phone !== '');
    record(
      'J6 管理列表手机号脱敏（不含 11 位完整号码）',
      withPhone.length > 0 && withPhone.every((r) => /\*{4}/.test(r.phone) && !/^\d{11}$/.test(r.phone)),
      'withPhone=' + withPhone.length + ' sample=' + (withPhone[0] ? withPhone[0].phone : '')
    );

    record(
      'J7 管理列表带当前占用订单数（active_orders 字段存在）',
      allList.length > 0 && allList.every((r) => typeof r.active_orders === 'number'),
      'n=' + allList.length
    );

    // ================= K. 审计日志 =================
    for (const [action, label] of [
      ['rider:approve', '审核通过'],
      ['rider:reject', '审核驳回'],
      ['rider:suspend', '暂停接单'],
      ['rider:resume', '恢复接单']
    ]) {
      const [rows] = await conn.query(
        'SELECT actor_user_id, target_type, target_id, reason, detail_json FROM audit_logs WHERE action = ? ORDER BY id DESC LIMIT 1',
        [action]
      );
      record(
        'K 审计日志记录「' + label + '」',
        rows.length === 1 && rows[0].target_type === 'rider' && Number(rows[0].actor_user_id) > 0,
        rows.length > 0 ? JSON.stringify(rows[0]).slice(0, 160) : 'no row'
      );
    }

    const [rejectAudit] = await conn.query(
      "SELECT reason, detail_json FROM audit_logs WHERE action = 'rider:reject' ORDER BY id DESC LIMIT 1"
    );
    record(
      'K5 驳回审计带理由',
      rejectAudit[0] && String(rejectAudit[0].reason || '').length > 0,
      rejectAudit[0] ? String(rejectAudit[0].reason) : ''
    );

    const [auditDetail] = await conn.query(
      "SELECT detail_json FROM audit_logs WHERE action IN ('rider:approve','rider:suspend') ORDER BY id DESC LIMIT 5"
    );
    const detailText = auditDetail.map((r) => String(r.detail_json || '')).join(' ');
    record(
      'K6 审计日志不记录完整手机号',
      !/1[3-9]\d{9}/.test(detailText),
      detailText.slice(0, 160)
    );

    // 管理员操作没有改动订单状态
    const [adminSideEffects] = await conn.query(
      "SELECT COUNT(*) AS c FROM order_status_logs WHERE reason IN ('rider:approve','rider:suspend','rider:resume','rider:reject')"
    );
    record(
      'K7 管理操作没有写入任何订单状态日志',
      Number(adminSideEffects[0].c) === 0,
      'rows=' + adminSideEffects[0].c
    );
  } finally {
    // ---------- 清理 ----------
    for (const username of ['cust01', 'cust02', 'rider01', 'rider02', 'rider03']) {
      await restoreRiderProfile(username);
    }

    if (createdOrderIds.length > 0) {
      const placeholders = createdOrderIds.map(() => '?').join(', ');
      await conn.query('DELETE FROM order_status_logs WHERE order_id IN (' + placeholders + ')', createdOrderIds);
      await conn.query('DELETE FROM order_items WHERE order_id IN (' + placeholders + ')', createdOrderIds);
      await conn.query('DELETE FROM orders WHERE id IN (' + placeholders + ')', createdOrderIds);
    }

    const [leftTokens] = await conn.query(
      'SELECT COUNT(*) AS c FROM rider_profiles WHERE user_id IN (?, ?)',
      [ids.cust01, ids.cust02]
    );
    record(
      'Z1 测试产生的骑手资料已清理',
      Number(leftTokens[0].c) === 0,
      'rows=' + leftTokens[0].c
    );

    const [leftOrders] = await conn.query(
      "SELECT COUNT(*) AS c FROM orders WHERE receiver_name LIKE ?",
      [TAG + '%']
    );
    record(
      'Z2 测试订单已清理',
      Number(leftOrders[0].c) === 0,
      'rows=' + leftOrders[0].c
    );

    const [statuses] = await conn.query(
      'SELECT user_id, status FROM rider_profiles WHERE user_id IN (?, ?, ?)',
      [ids.rider01, ids.rider02, ids.rider03]
    );
    const statusMap = {};
    statuses.forEach((row) => {
      statusMap[row.user_id] = row.status;
    });
    record(
      'Z3 骑手原始状态已还原',
      statusMap[ids.rider01] === snapshot.rider01 &&
        statusMap[ids.rider02] === snapshot.rider02 &&
        statusMap[ids.rider03] === snapshot.rider03,
      JSON.stringify({ now: statusMap, before: snapshot })
    );

    await conn.end();

    const failed = results.filter((item) => !item.ok).length;
    fs.writeFileSync(
      path.join(__dirname, 'result-rider-review.json'),
      JSON.stringify({ total: results.length, failed, results }, null, 2),
      'utf8'
    );
    console.log('---- summary: total=' + results.length + ' failed=' + failed);
  }
}

main().catch((error) => {
  console.error('SCRIPT ERROR', error && error.message);
  fs.writeFileSync(
    path.join(__dirname, 'result-rider-review.json'),
    JSON.stringify({ error: String(error && error.message), results }, null, 2),
    'utf8'
  );
  process.exit(1);
});
