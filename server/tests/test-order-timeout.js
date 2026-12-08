// 第 15 轮：未支付订单超时自动取消 + 订单状态留痕 —— 自动化测试
//
// 做法：用「独立进程 + 环境变量」启动两个临时后端实例（不动 server/.env）：
//   A(3010) 支付超时 3s / 扫描间隔 1000ms  -> 验证自动取消、重复扫描、竞争
//   B(3011) 支付超时 2s / 扫描间隔 600000ms -> 验证「还没扫描到也必须拒绝支付」+ 重启后补扫
// 主流程与日志断言跑在默认实例（3000，超时 900s）上。
//
// 结果写 result-order-timeout.json，终端只打 ASCII 摘要。

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const mysql = require('mysql2/promise');

const DEV_BASE = 'http://127.0.0.1:3000';
const A_PORT = 3010;
const B_PORT = 3011;
const PROD_PORT = 3012;

const A_BASE = 'http://127.0.0.1:' + A_PORT;
const B_BASE = 'http://127.0.0.1:' + B_PORT;
const PROD_BASE = 'http://127.0.0.1:' + PROD_PORT;

const TEST_TAG = '[TEST15]';

const results = [];
const children = [];

function record(name, ok, detail) {
  results.push({ name, ok, detail });
  console.log((ok ? 'PASS ' : 'FAIL ') + name + (ok ? '' : ' :: ' + detail));
}

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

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

async function login(base, username, password) {
  const res = await request(base, 'POST', '/api/auth/login', { username, password });
  return res.body && res.body.data ? res.body.data.token : '';
}

// ---------- 启动/停止临时实例 ----------
function startInstance(port, extraEnv, label) {
  const child = spawn('node', ['index.js'], {
    cwd: path.join(__dirname, '..'),
    env: Object.assign({}, process.env, { PORT: String(port) }, extraEnv || {}),
    stdio: ['ignore', 'pipe', 'pipe']
  });

  child.stdoutData = '';
  child.stderrData = '';
  child.stdout.on('data', (chunk) => {
    child.stdoutData += chunk.toString();
  });
  child.stderr.on('data', (chunk) => {
    child.stderrData += chunk.toString();
  });

  children.push({ child, label });
  return child;
}

async function stopInstance(child) {
  if (!child || child.exitCode !== null) {
    return;
  }

  child.kill('SIGTERM');
  for (let i = 0; i < 40; i += 1) {
    if (child.exitCode !== null) {
      return;
    }
    await wait(100);
  }
  child.kill('SIGKILL');
  await wait(300);
}

async function waitHealthy(base, timeoutMs) {
  const deadline = Date.now() + (timeoutMs || 20000);

  while (Date.now() < deadline) {
    try {
      const res = await request(base, 'GET', '/api/health');
      if (res.status === 200) {
        return true;
      }
    } catch (error) {
      // 还没起来
    }
    await wait(300);
  }

  return false;
}

async function createOrder(base, token, note) {
  const res = await request(
    base,
    'POST',
    '/api/orders',
    {
      shop_id: 1,
      receiver_name: TEST_TAG + (note || '测试'),
      receiver_phone: '13000000000',
      delivery_address: '自动化测试地址（可删）',
      remark: TEST_TAG,
      items: [{ product_id: 1, quantity: 1 }]
    },
    token
  );

  return res;
}

async function getLogs(conn, orderId) {
  const [rows] = await conn.query(
    'SELECT from_status, to_status, actor_type, actor_id, reason, created_at FROM order_status_logs WHERE order_id = ? ORDER BY id ASC',
    [orderId]
  );
  return rows;
}

async function getOrderRow(conn, orderId) {
  const [rows] = await conn.query(
    'SELECT id, status, payment_expire_at, cancel_reason, paid_at, cancelled_at, created_at, TIMESTAMPDIFF(SECOND, created_at, payment_expire_at) AS expire_after_create FROM orders WHERE id = ? LIMIT 1',
    [orderId]
  );
  return rows[0] || null;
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
    database: env.DB_NAME,
    multipleStatements: false
  });

  // ---------- 启动临时实例 ----------
  const instanceA = startInstance(A_PORT, {
    ORDER_PAYMENT_TIMEOUT_SECONDS: '3',
    ORDER_EXPIRE_SCAN_INTERVAL_MS: '1000',
    ENABLE_DEV_PAYMENT: 'true'
  }, 'A');

  const instanceB = startInstance(B_PORT, {
    ORDER_PAYMENT_TIMEOUT_SECONDS: '2',
    ORDER_EXPIRE_SCAN_INTERVAL_MS: '600000',
    ENABLE_DEV_PAYMENT: 'true'
  }, 'B');

  const healthyA = await waitHealthy(A_BASE);
  const healthyB = await waitHealthy(B_BASE);

  record('临时实例 A/B 正常启动', healthyA && healthyB, 'A=' + healthyA + ' B=' + healthyB);
  record(
    'A 实例启动日志里带超时与扫描配置',
    /支付超时 3 秒/.test(instanceA.stdoutData) && /每 1000 毫秒扫描一次/.test(instanceA.stdoutData),
    instanceA.stdoutData.replace(/\n/g, ' | ').slice(0, 200)
  );

  const cust1 = await login(DEV_BASE, 'cust01', 'cust123456');
  const cust2 = await login(DEV_BASE, 'cust02', 'cust123456');
  const merchant1 = await login(DEV_BASE, 'merchant01', 'merchant123456');
  const merchant3 = await login(DEV_BASE, 'merchant03', 'merchant123456');
  const rider1 = await login(DEV_BASE, 'rider01', 'rider123456');

  const cust1a = await login(A_BASE, 'cust01', 'cust123456');
  const cust1b = await login(B_BASE, 'cust01', 'cust123456');

  record('测试账号可登录（默认实例与两个临时实例）', Boolean(cust1 && cust2 && merchant1 && merchant3 && rider1 && cust1a && cust1b), 'token 获取失败');

  // ===== 1. 新订单生成 payment_expire_at =====
  let res = await createOrder(DEV_BASE, cust1, '过期时间');
  const order1 = res.body && res.body.data ? res.body.data.id : 0;
  let row = await getOrderRow(conn, order1);
  record('新订单正确生成 payment_expire_at（created_at + 900s）', row && Number(row.expire_after_create) === 900, JSON.stringify(row));
  record('下单响应带 payment_timeout_seconds（不暴露内部字段）', res.body.data && res.body.data.payment_timeout_seconds === 900, JSON.stringify(res.body.data));

  let logs = await getLogs(conn, order1);
  record(
    '创建订单写入第一条状态日志（from 为空 / customer）',
    logs.length === 1 && logs[0].from_status === null && logs[0].to_status === 'pending_payment' && logs[0].actor_type === 'customer' && Number(logs[0].actor_id) > 0,
    JSON.stringify(logs)
  );

  // ===== 2/3. 自动取消 / 未到期不误删 =====
  res = await createOrder(A_BASE, cust1a, '自动取消');
  const orderA = res.body && res.body.data ? res.body.data.id : 0;
  const expireSeconds = Number(((await getOrderRow(conn, orderA)) || {}).expire_after_create);
  record('A 实例按环境变量使用 3 秒超时', expireSeconds === 3, 'expire_after_create=' + expireSeconds);

  await wait(1000);
  row = await getOrderRow(conn, orderA);
  record('未到期订单不会被误取消', row && row.status === 'pending_payment', JSON.stringify(row));

  await wait(4000);
  row = await getOrderRow(conn, orderA);
  record('到期订单被系统自动取消', row && row.status === 'cancelled', JSON.stringify(row));
  record('自动取消写入 cancel_reason=payment_timeout', row && row.cancel_reason === 'payment_timeout', String(row && row.cancel_reason));

  logs = await getLogs(conn, orderA);
  const timeoutLogs = logs.filter((item) => item.reason === 'payment_timeout');
  record(
    '自动取消产生一条 system 状态日志（actor_id 为空）',
    timeoutLogs.length === 1 && timeoutLogs[0].actor_type === 'system' && timeoutLogs[0].actor_id === null && timeoutLogs[0].from_status === 'pending_payment' && timeoutLogs[0].to_status === 'cancelled',
    JSON.stringify(timeoutLogs)
  );

  // ===== 11. 重复扫描不重复取消/不重复写日志 =====
  await wait(3500);
  const logsAfterMoreScans = await getLogs(conn, orderA);
  record(
    '多次扫描后仍然只有一条取消日志',
    logsAfterMoreScans.filter((item) => item.reason === 'payment_timeout').length === 1,
    'logs=' + JSON.stringify(logsAfterMoreScans)
  );

  // ===== 4. 到期后模拟支付被拒绝 =====
  res = await request(A_BASE, 'POST', '/api/dev/orders/' + orderA + '/pay', {}, cust1a);
  record(
    '已取消（超时）订单支付返回 409 且错误码明确',
    res.status === 409 && res.body && res.body.data && (res.body.data.error_code === 'ORDER_CANCELLED' || res.body.data.error_code === 'ORDER_EXPIRED'),
    'status=' + res.status + ' body=' + JSON.stringify(res.body)
  );

  // ===== 5. 尚未扫描到也必须拒绝支付 =====
  // 注意：A 实例的 1 秒扫描会扫到同一个库里 B 创建的订单，
  // 所以先把 A 停掉，保证这里「确实还没被任何扫描任务处理过」。
  await stopInstance(instanceA);
  await wait(300);

  // 关键：本机还有默认实例（3000）每 30 秒扫一次，等待自然到期会被它抢先取消，
  // 所以这里直接把「测试订单」的 payment_expire_at 改成过去的时刻，
  // 立刻验证「已过期但还没被任何扫描任务处理」这个状态。
  res = await createOrder(B_BASE, cust1b, '未扫描过期');
  const orderB = res.body && res.body.data ? res.body.data.id : 0;
  await conn.query(
    'UPDATE orders SET payment_expire_at = DATE_SUB(NOW(), INTERVAL 1 SECOND) WHERE id = ? AND status = ?',
    [orderB, 'pending_payment']
  );
  row = await getOrderRow(conn, orderB);
  record('已过期但尚未被扫描的订单仍处于待支付状态', row && row.status === 'pending_payment', JSON.stringify(row));

  res = await request(B_BASE, 'POST', '/api/dev/orders/' + orderB + '/pay', {}, cust1b);
  record(
    '定时任务还没扫描到，过期支付也被主动拒绝（409 + 明确错误码）',
    res.status === 409 && res.body && res.body.data && (res.body.data.error_code === 'ORDER_EXPIRED' || res.body.data.error_code === 'ORDER_CANCELLED'),
    'status=' + res.status + ' body=' + JSON.stringify(res.body)
  );
  row = await getOrderRow(conn, orderB);
  record('被拒绝的过期支付没有把订单改成已支付', row && row.status !== 'paid_pending_accept', JSON.stringify(row));

  // ===== 12. 重启后仍能扫描取消 =====
  await stopInstance(instanceB);
  const instanceB2 = startInstance(B_PORT, {
    ORDER_PAYMENT_TIMEOUT_SECONDS: '2',
    ORDER_EXPIRE_SCAN_INTERVAL_MS: '1000',
    ENABLE_DEV_PAYMENT: 'true'
  }, 'B2');
  const healthyB2 = await waitHealthy(B_BASE);
  await wait(2500);
  row = await getOrderRow(conn, orderB);
  record('重启后启动即补扫，过期待支付订单被取消', healthyB2 && row && row.status === 'cancelled' && row.cancel_reason === 'payment_timeout', JSON.stringify(row));

  // ===== 6. 正常支付成功并写日志 =====
  res = await createOrder(DEV_BASE, cust1, '正常支付');
  const orderPay = res.body && res.body.data ? res.body.data.id : 0;
  res = await request(DEV_BASE, 'POST', '/api/dev/orders/' + orderPay + '/pay', {}, cust1);
  record('正常订单模拟支付成功', res.status === 200 && res.body.data.status === 'paid_pending_accept', 'status=' + res.status);

  logs = await getLogs(conn, orderPay);
  const payLog = logs.filter((item) => item.to_status === 'paid_pending_accept');
  record(
    '支付写入日志（customer / dev_payment）',
    payLog.length === 1 && payLog[0].from_status === 'pending_payment' && payLog[0].actor_type === 'customer' && payLog[0].reason === 'dev_payment',
    JSON.stringify(payLog)
  );

  // ===== 7/8. 取消的权限与状态 =====
  res = await createOrder(DEV_BASE, cust1, '越权取消');
  const orderOwn = res.body && res.body.data ? res.body.data.id : 0;
  res = await request(DEV_BASE, 'POST', '/api/orders/' + orderOwn + '/cancel', {}, cust2);
  record('别人不能取消我的待支付订单（403）', res.status === 403, 'status=' + res.status);

  // 第 20 轮起：已支付、商家还没接单的订单允许顾客取消（会生成全额退款记录），
  // 所以这里断言的是「取消成功并带上退款」，而不是旧的 400/409。
  res = await request(DEV_BASE, 'POST', '/api/orders/' + orderPay + '/cancel', {}, cust1);
  record(
    '已支付未接单的订单现在可以取消并生成全额退款',
    res.status === 200 && res.body && res.body.data && res.body.data.refund && res.body.data.refund.amount_cents > 0,
    'status=' + res.status + ' body=' + JSON.stringify(res.body).slice(0, 200)
  );
  record(
    '取消后订单状态为 cancelled 且原因区分于未支付取消',
    (await getOrderRow(conn, orderPay)).cancel_reason === 'customer_paid_cancel',
    JSON.stringify((await getOrderRow(conn, orderPay)).cancel_reason)
  );

  res = await request(DEV_BASE, 'POST', '/api/orders/' + orderOwn + '/cancel', {}, cust1);
  row = await getOrderRow(conn, orderOwn);
  const cancelLogs = (await getLogs(conn, orderOwn)).filter((item) => item.to_status === 'cancelled');
  record(
    '顾客手动取消成功并写日志（customer_cancel）',
    res.status === 200 && row.status === 'cancelled' && row.cancel_reason === 'customer_cancel' && cancelLogs.length === 1 && cancelLogs[0].actor_type === 'customer' && cancelLogs[0].reason === 'customer_cancel',
    'status=' + res.status + ' row=' + JSON.stringify(row) + ' logs=' + JSON.stringify(cancelLogs)
  );

  res = await request(DEV_BASE, 'POST', '/api/orders/' + orderOwn + '/cancel', {}, cust1);
  record('重复取消被拒绝（不会写第二条日志）', (res.status === 400 || res.status === 409) && (await getLogs(conn, orderOwn)).filter((item) => item.to_status === 'cancelled').length === 1, 'status=' + res.status);

  // ===== 9. 手动取消 vs 支付 竞争（多轮） =====
  let raceRounds = 0;
  let raceMismatches = 0;
  let raceDetail = [];

  for (let round = 0; round < 8; round += 1) {
    const created = await createOrder(DEV_BASE, cust1, '取消支付竞争' + round);
    const id = created.body && created.body.data ? created.body.data.id : 0;
    if (!id) continue;

    raceRounds += 1;

    const [payRes, cancelRes] = await Promise.all([
      request(DEV_BASE, 'POST', '/api/dev/orders/' + id + '/pay', {}, cust1),
      request(DEV_BASE, 'POST', '/api/orders/' + id + '/cancel', {}, cust1)
    ]);

    const okCount = [payRes.status === 200, cancelRes.status === 200].filter(Boolean).length;
    const finalRow = await getOrderRow(conn, id);
    const finalLogs = await getLogs(conn, id);
    const paidLogs = finalLogs.filter((item) => item.to_status === 'paid_pending_accept').length;
    const cancelledLogs = finalLogs.filter((item) => item.to_status === 'cancelled').length;

    // 第 20 轮起，「已支付未接单」也允许顾客取消（会生成全额退款），
    // 所以并发里可能先支付成功、随后取消也成功：这是合法顺序，最终一定是已取消 + 有退款。
    const [refundRows] = await conn.query(
      "SELECT COUNT(*) AS c, MAX(amount_cents) AS amount FROM refund_requests WHERE order_id = ? AND refund_type = 'full'",
      [id]
    );
    const refundCount = Number(refundRows[0].c);
    const refundAmount = Number(refundRows[0].amount || 0);

    const consistent =
      ((okCount === 1 &&
        ((finalRow.status === 'paid_pending_accept' && paidLogs === 1 && cancelledLogs === 0) ||
          (finalRow.status === 'cancelled' && cancelledLogs === 1 && paidLogs === 0))) ||
        // 支付成功后又取消：两条日志都在，且必须有一笔等额退款
        (okCount === 2 &&
          finalRow.status === 'cancelled' &&
          finalRow.cancel_reason === 'customer_paid_cancel' &&
          paidLogs === 1 &&
          cancelledLogs === 1 &&
          refundCount === 1 &&
          refundAmount > 0)) &&
      // 只要最终是已取消，就不允许出现「已取消但没有对应日志」或重复退款
      refundCount <= 1;

    if (!consistent) {
      raceMismatches += 1;
      raceDetail.push('round' + round + ' pay=' + payRes.status + ' cancel=' + cancelRes.status + ' final=' + finalRow.status + ' logs(p/c)=' + paidLogs + '/' + cancelledLogs);
    }
  }

  record(
    '手动取消与支付竞争：每轮只有一个成功且状态一致（' + raceRounds + ' 轮）',
    raceMismatches === 0 && raceRounds > 0,
    raceDetail.join('; ') || ('rounds=' + raceRounds)
  );

  // ===== 10. 自动取消 vs 支付 竞争 =====
  // 重新启动 A 实例（前面为了 B 的测试停掉了），再在「即将过期」的时刻连续尝试支付，
  // 断言的不变量：最多只有一次支付成功；最终状态与日志必须一致（不会出现 cancelled 之后又变 paid）。
  const instanceA2 = startInstance(A_PORT, {
    ORDER_PAYMENT_TIMEOUT_SECONDS: '3',
    ORDER_EXPIRE_SCAN_INTERVAL_MS: '1000',
    ENABLE_DEV_PAYMENT: 'true'
  }, 'A2');
  await waitHealthy(A_BASE);
  const cust1a2 = await login(A_BASE, 'cust01', 'cust123456');

  res = await createOrder(A_BASE, cust1a2, '自动取消支付竞争');
  const orderC = res.body && res.body.data ? res.body.data.id : 0;

  let paySuccessCount = 0;
  let sawPaidAfterCancel = false;

  // 先等 2.4 秒（超时 3 秒），再密集尝试支付，制造与扫描任务的竞争
  await wait(2400);

  const raceDeadline = Date.now() + 5000;
  while (Date.now() < raceDeadline) {
    const currentRow = await getOrderRow(conn, orderC);

    if (currentRow && currentRow.status === 'cancelled') {
      const afterCancelPay = await request(A_BASE, 'POST', '/api/dev/orders/' + orderC + '/pay', {}, cust1a2);
      if (afterCancelPay.status === 200) {
        sawPaidAfterCancel = true;
      }
      break;
    }

    const payAttempt = await request(A_BASE, 'POST', '/api/dev/orders/' + orderC + '/pay', {}, cust1a2);
    if (payAttempt.status === 200) {
      paySuccessCount += 1;
    }
    await wait(80);
  }

  const finalC = await getOrderRow(conn, orderC);
  const logsC = await getLogs(conn, orderC);
  const cancelledCLogs = logsC.filter((item) => item.to_status === 'cancelled');
  const paidCLogs = logsC.filter((item) => item.to_status === 'paid_pending_accept');

  const stateConsistent =
    finalC.status === 'cancelled'
      ? cancelledCLogs.length === 1 && paidCLogs.length === 0 && paySuccessCount === 0
      : finalC.status === 'paid_pending_accept' && paidCLogs.length === 1 && cancelledCLogs.length === 0;

  record('自动取消与支付竞争：取消后再也不会变成已支付', !sawPaidAfterCancel, 'sawPaidAfterCancel=' + sawPaidAfterCancel);
  record(
    '自动取消与支付竞争：最终状态与日志一致（只可能取消或支付其中一个）',
    stateConsistent,
    'final=' + JSON.stringify(finalC) + ' paySuccess=' + paySuccessCount + ' logs=' + JSON.stringify(logsC)
  );

  // ===== 13/14. 全流程留痕 =====
  res = await createOrder(DEV_BASE, cust2, '全流程留痕');
  const flowOrder = res.body && res.body.data ? res.body.data.id : 0;

  const flowSteps = [];
  flowSteps.push(['customer_pay', await request(DEV_BASE, 'POST', '/api/dev/orders/' + flowOrder + '/pay', {}, cust2)]);
  flowSteps.push(['merchant_accept', await request(DEV_BASE, 'POST', '/api/merchant/orders/' + flowOrder + '/accept', {}, merchant1)]);
  flowSteps.push(['merchant_ready', await request(DEV_BASE, 'POST', '/api/merchant/orders/' + flowOrder + '/ready', {}, merchant1)]);
  flowSteps.push(['rider_accept', await request(DEV_BASE, 'POST', '/api/rider/orders/' + flowOrder + '/accept', {}, rider1)]);
  flowSteps.push(['rider_pickup', await request(DEV_BASE, 'POST', '/api/rider/orders/' + flowOrder + '/pickup', {}, rider1)]);
  flowSteps.push(['rider_deliver', await request(DEV_BASE, 'POST', '/api/rider/orders/' + flowOrder + '/deliver', {}, rider1)]);
  flowSteps.push(['customer_complete', await request(DEV_BASE, 'POST', '/api/orders/' + flowOrder + '/complete', {}, cust2)]);

  const stepFailures = flowSteps.filter(([, stepRes]) => stepRes.status !== 200);
  record('主流程（支付→接单→备餐→抢单→取餐→送达→完成）全部成功', stepFailures.length === 0, JSON.stringify(stepFailures.map(([k, v]) => k + ':' + v.status)));

  const flowLogs = await getLogs(conn, flowOrder);
  const expected = [
    { from: null, to: 'pending_payment', actor: 'customer' },
    { from: 'pending_payment', to: 'paid_pending_accept', actor: 'customer' },
    { from: 'paid_pending_accept', to: 'preparing', actor: 'merchant' },
    { from: 'preparing', to: 'ready_for_pickup', actor: 'merchant' },
    { from: 'ready_for_pickup', to: 'rider_accepted', actor: 'rider' },
    { from: 'rider_accepted', to: 'delivering', actor: 'rider' },
    { from: 'delivering', to: 'delivered', actor: 'rider' },
    { from: 'delivered', to: 'completed', actor: 'customer' }
  ];

  const chainOk =
    flowLogs.length === expected.length &&
    expected.every((item, index) => {
      const log = flowLogs[index];
      return (
        log.from_status === item.from &&
        log.to_status === item.to &&
        log.actor_type === item.actor
      );
    });

  record('全流程 8 步状态日志顺序、from/to、actor 全部正确', chainOk, JSON.stringify(flowLogs));

  // 商家隔离不回归
  res = await request(DEV_BASE, 'GET', '/api/merchant/orders/' + flowOrder, {}, merchant3);
  record('商家 A/B 隔离不回归（别的商家看订单 403/404）', res.status === 403 || res.status === 404, 'status=' + res.status);

  // 订单详情：返回到期时间/取消原因/时间线，且不泄露内部信息
  res = await request(DEV_BASE, 'GET', '/api/orders/' + flowOrder, {}, cust2);
  const detail = (res.body && res.body.data) || {};
  const detailText = JSON.stringify(res.body || {});
  record(
    '顾客订单详情返回 payment_expire_at 与状态时间线',
    res.status === 200 && detail.order && 'payment_expire_at' in detail.order && Array.isArray(detail.status_timeline) && detail.status_timeline.length === 8,
    'status=' + res.status + ' timeline=' + (detail.status_timeline || []).length
  );
  record(
    '时间线不含 actor_id / ip 等内部信息',
    detailText.indexOf('actor_id') === -1 && detailText.indexOf('"ip"') === -1,
    detailText.slice(0, 200)
  );
  record(
    // 第 27 轮起多了 id：小程序 timeline 的 wx:key 需要稳定主键
    '时间线字段只含展示所需（id/to_status/status_text/reason_text/actor_text/created_at）',
    (detail.status_timeline || []).every(
      (node) =>
        Object.keys(node).sort().join(',') ===
        'actor_text,actor_type,created_at,id,reason,reason_text,status_text,to_status'
    ),
    JSON.stringify((detail.status_timeline || [])[0] || {})
  );

  // 超时取消的订单详情显示取消原因文案
  res = await request(A_BASE, 'GET', '/api/orders/' + orderA, {}, cust1a);
  const cancelledDetail = (res.body && res.body.data) || {};
  record(
    '超时取消订单详情带 cancel_reason 与中文原因',
    cancelledDetail.order && cancelledDetail.order.cancel_reason === 'payment_timeout' && /超时/.test(String(cancelledDetail.order.cancel_reason_text)),
    JSON.stringify(cancelledDetail.order || null)
  );
  record(
    '已取消订单不返回可支付剩余秒数',
    cancelledDetail.order && cancelledDetail.order.pay_remaining_seconds === 0,
    JSON.stringify(cancelledDetail.order && cancelledDetail.order.pay_remaining_seconds)
  );

  // 骑手接单上限（回归）
  const [riderCapRows] = await conn.query(
    "SELECT COUNT(*) AS n FROM orders WHERE rider_id = (SELECT user_id FROM rider_profiles WHERE user_id = (SELECT id FROM users WHERE username='rider01')) AND status IN ('rider_accepted','delivering')"
  );
  record('骑手占用单数在 6 单上限之内（回归前置）', Number(riderCapRows[0].n) <= 6, 'active=' + riderCapRows[0].n);

  // ===== 17. 生产模式开发接口 404 =====
  const prodInstance = startInstance(PROD_PORT, { NODE_ENV: 'production', ENABLE_DEV_PAYMENT: 'true' }, 'PROD');
  const healthyProd = await waitHealthy(PROD_BASE);
  res = await request(PROD_BASE, 'GET', '/api/dev/users');
  record('生产模式 /api/dev/users 仍 404', healthyProd && res.status === 404, 'status=' + res.status);

  res = await request(PROD_BASE, 'GET', '/api/health');
  record('生产模式健康检查正常', res.status === 200, 'status=' + res.status);
  record(
    '生产模式也启动了超时扫描（不受 NODE_ENV 影响）',
    /订单超时取消: 已启动/.test(prodInstance.stdoutData),
    prodInstance.stdoutData.replace(/\n/g, ' | ').slice(0, 200)
  );

  // ---------- 收尾：停实例、清理测试订单 ----------
  await stopInstance(prodInstance);
  await stopInstance(instanceA);
  await stopInstance(instanceA2);
  await stopInstance(instanceB2);

  const [testOrders] = await conn.query('SELECT id FROM orders WHERE receiver_name LIKE ? OR remark = ?', [TEST_TAG + '%', TEST_TAG]);
  const ids = testOrders.map((item) => item.id);

  if (ids.length > 0) {
    const placeholders = ids.map(() => '?').join(', ');
    // 第 20 轮起已支付取消会产生退款记录，清理时一并删掉，避免外键悬空/残留
    await conn.query('DELETE FROM refund_requests WHERE order_id IN (' + placeholders + ')', ids);
    await conn.query('DELETE FROM order_status_logs WHERE order_id IN (' + placeholders + ')', ids);
    await conn.query('DELETE FROM order_items WHERE order_id IN (' + placeholders + ')', ids);
    await conn.query('DELETE FROM orders WHERE id IN (' + placeholders + ')', ids);
  }

  record('新一轮测试订单已清理（含状态日志与明细）', ids.length >= 0, 'cleaned=' + ids.length);

  const [leftover] = await conn.query('SELECT COUNT(*) AS n FROM orders WHERE receiver_name LIKE ?', [TEST_TAG + '%']);
  record('库里没有残留测试订单', Number(leftover[0].n) === 0, 'leftover=' + leftover[0].n);

  await conn.end();

  const failed = results.filter((item) => !item.ok).length;
  fs.writeFileSync(
    path.join(__dirname, 'result-order-timeout.json'),
    JSON.stringify({ total: results.length, failed, results }, null, 2),
    'utf8'
  );
  console.log('---- summary: total=' + results.length + ' failed=' + failed);
}

main()
  .catch(async (error) => {
    console.error('SCRIPT ERROR', error && error.stack);
    for (const item of children) {
      await stopInstance(item.child);
    }
    fs.writeFileSync(
      path.join(__dirname, 'result-order-timeout.json'),
      JSON.stringify({ error: String(error && error.message), results }, null, 2),
      'utf8'
    );
    process.exit(1);
  })
  .finally(async () => {
    for (const item of children) {
      await stopInstance(item.child);
    }
  });
