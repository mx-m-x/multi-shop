// 第 25 轮 B 包：商家自助入驻开关 + 系统所有者手动开店/绑商家
//
// 覆盖：
//   1. 默认配置下申请接口 403 SHOP_APPLY_CLOSED（前端入口隐藏由页面套件覆盖）
//   2. 开关打开后可以正常提交申请
//   3. 系统所有者开店（按手机号）全流程
//   4. 按手机号绑定商家、重复绑定拒绝
//   5. 权限：普通管理员/顾客/商家都不能开店
//   6. 审计日志
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const mysql = require('mysql2/promise');

const BASE = 'http://127.0.0.1:3000';
const OPEN_BASE = 'http://127.0.0.1:3018';
const TAG = '[TEST25B]';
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

async function login(base, username, password) {
  const res = await request(base, 'POST', '/api/auth/login', { username, password });
  return res.body && res.body.data ? res.body.data.token : '';
}

async function waitForHealth(base, timeoutMs) {
  const deadline = Date.now() + (timeoutMs || 20000);

  while (Date.now() < deadline) {
    try {
      const res = await request(base, 'GET', '/api/health');
      if (res.status === 200) return true;
    } catch (error) {
      // 等待启动
    }
    await new Promise((r) => setTimeout(r, 300));
  }

  return false;
}

function startOpenServer() {
  return spawn('node', ['index.js'], {
    cwd: path.join(__dirname, '..'),
    env: Object.assign({}, process.env, {
      PORT: '3018',
      NODE_ENV: 'development',
      ENABLE_DEV_PAYMENT: 'true',
      SHOP_SELF_APPLY_ENABLED: 'true',
      WECHAT_PAY_ENABLED: 'false'
    }),
    stdio: ['ignore', 'pipe', 'pipe']
  });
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
    cust1: await login(BASE, 'cust01', 'cust123456'),
    cust2: await login(BASE, 'cust02', 'cust123456'),
    owner: await login(BASE, 'owner01', 'OwnerRbac2026!'),
    admin: await login(BASE, 'admin01', 'admin123456'),
    merchant: await login(BASE, 'merchant01', 'merchant123456')
  };

  record(
    'B1 测试账号登录成功',
    Object.values(tokens).every((t) => t),
    JSON.stringify(Object.keys(tokens).map((k) => (tokens[k] ? 1 : 0)))
  );

  // 记录原始状态，末尾还原
  const userIds = {};
  const phoneSnapshot = {};

  for (const username of ['cust01', 'cust02']) {
    const [rows] = await conn.query('SELECT id, phone FROM users WHERE username = ?', [username]);
    userIds[username] = rows[0].id;
    phoneSnapshot[username] = rows[0].phone;
  }

  const createdShopIds = [];
  const createdMerchantIds = [];

  try {
    // ================= 一、默认配置：开关关闭 =================
    let res = await request(BASE, 'GET', '/api/app/config');
    record(
      'B2 默认配置下公开配置返回 shop_self_apply_enabled=false',
      res.status === 200 && res.body.data.shop_self_apply_enabled === false,
      JSON.stringify(res.body.data)
    );

    // 确保测试账号没有商家记录，才能走到「开关关闭」分支
    const [preMerchants] = await conn.query(
      'SELECT id FROM merchants WHERE user_id IN (?, ?)',
      [userIds.cust01, userIds.cust02]
    );

    if (preMerchants.length > 0) {
      record('B3 前置检查：测试账号已有商家记录（跳过开关关闭用例）', false, JSON.stringify(preMerchants));
    } else {
      res = await request(BASE, 'POST', '/api/merchant-applications', { name: TAG + '测试商家' }, tokens.cust1);
      record(
        'B3 开关关闭时提交商家申请返回 403 SHOP_APPLY_CLOSED',
        res.status === 403 &&
          res.body.code === 'SHOP_APPLY_CLOSED' &&
          res.body.data &&
          res.body.data.error_code === 'SHOP_APPLY_CLOSED',
        JSON.stringify(res.body)
      );

      const [leftMerchants] = await conn.query('SELECT COUNT(*) AS c FROM merchants WHERE user_id = ?', [
        userIds.cust01
      ]);
      record('B4 开关关闭时不产生任何商家申请记录', Number(leftMerchants[0].c) === 0, 'rows=' + leftMerchants[0].c);
    }

    // ================= 二、开关打开：可以申请 =================
    const openApp = startOpenServer();
    const openBooted = await waitForHealth(OPEN_BASE, 25000);

    record('B5 开启入驻开关的服务能正常启动', openBooted, 'boot');

    if (openBooted) {
      try {
        res = await request(OPEN_BASE, 'GET', '/api/app/config');
        record(
          'B6 开关打开后公开配置返回 shop_self_apply_enabled=true',
          res.status === 200 && res.body.data.shop_self_apply_enabled === true,
          JSON.stringify(res.body.data)
        );

        const openToken = await login(OPEN_BASE, 'cust02', 'cust123456');
        res = await request(OPEN_BASE, 'POST', '/api/merchant-applications', { name: TAG + '开关打开商家' }, openToken);
        record(
          'B7 开关打开时可以正常提交商家申请（pending）',
          res.status === 200 && res.body.data && res.body.data.status === 'pending',
          JSON.stringify(res.body).slice(0, 160)
        );

        const [pendingRows] = await conn.query('SELECT id, status FROM merchants WHERE user_id = ?', [userIds.cust02]);
        if (pendingRows.length > 0) createdMerchantIds.push(pendingRows[0].id);
        record(
          'B8 申请记录落库为 pending（管理员仍需审核）',
          pendingRows.length === 1 && pendingRows[0].status === 'pending',
          JSON.stringify(pendingRows[0] || null)
        );

        res = await request(OPEN_BASE, 'POST', '/api/merchant-applications', { name: TAG + '重复申请' }, openToken);
        record('B9 重复申请被拒（409，已有申请在审核）', res.status === 409, 'status=' + res.status);
      } finally {
        openApp.kill('SIGKILL');
      }
    }

    // 清掉 B7 产生的 pending 申请，避免影响后面的绑定用例
    if (createdMerchantIds.length > 0) {
      await conn.query('DELETE FROM merchants WHERE id IN (' + createdMerchantIds.map(() => '?').join(', ') + ')', createdMerchantIds);
      createdMerchantIds.length = 0;
    }

    // ================= 三、权限隔离 =================
    res = await request(
      BASE,
      'POST',
      '/api/super-admin/shops',
      { name: TAG + '越权店铺', address: TAG + '地址', merchant_id: 1 },
      tokens.admin
    );
    record(
      'B10 普通管理员没有 system:shops:manage，开店被拒（403）',
      res.status === 403,
      'status=' + res.status
    );

    res = await request(
      BASE,
      'POST',
      '/api/super-admin/shops',
      { name: TAG + '顾客店铺', address: TAG + '地址', merchant_id: 1 },
      tokens.cust1
    );
    record('B11 顾客不能开店（403）', res.status === 403, 'status=' + res.status);

    res = await request(
      BASE,
      'POST',
      '/api/super-admin/shops',
      { name: TAG + '商家店铺', address: TAG + '地址', merchant_id: 1 },
      tokens.merchant
    );
    record('B12 商家不能自己开店（403）', res.status === 403, 'status=' + res.status);

    // ================= 四、管理员开店 + 绑商家 =================
    res = await request(BASE, 'POST', '/api/super-admin/shops', { name: TAG + '缺归属' }, tokens.owner);
    record(
      'B13 开店既没有 merchant_id 也没有手机号时返回 400',
      res.status === 400,
      'status=' + res.status + ' msg=' + (res.body && res.body.message)
    );

    // 手机号未登记 → 404
    res = await request(
      BASE,
      'POST',
      '/api/super-admin/shops',
      { name: TAG + '未登记手机号', address: TAG + '地址', phone: '13200001111' },
      tokens.owner
    );
    record(
      'B14 按未登记的手机号开店返回 404 USER_NOT_FOUND',
      res.status === 404 && res.body.data.error_code === 'USER_NOT_FOUND',
      JSON.stringify(res.body).slice(0, 160)
    );

    // 给 cust01 登记手机号（真实业务里由客服核对后录入）
    await conn.query('UPDATE users SET phone = ? WHERE id = ?', ['13200002222', userIds.cust01]);

    res = await request(
      BASE,
      'POST',
      '/api/super-admin/shops',
      {
        name: TAG + '一号店铺',
        address: TAG + '店铺地址1',
        contact_phone: '010-88886666',
        open_time: '09:00',
        close_time: '22:00',
        packaging_fee_cents: 200,
        delivery_fee_cents: 500,
        commission_rate_bp: 1200,
        rider_fee_cents: 300,
        phone: '13200002222',
        merchant_name: TAG + '一号商家'
      },
      tokens.owner
    );

    const shopA = (res.body && res.body.data) || {};
    if (shopA.shop_id) createdShopIds.push(shopA.shop_id);
    if (shopA.merchant_id) createdMerchantIds.push(shopA.merchant_id);

    record(
      'B15 系统所有者按手机号开店成功，并自动创建 approved 商家身份',
      res.status === 200 && shopA.shop_id > 0 && shopA.merchant_id > 0,
      JSON.stringify(res.body).slice(0, 200)
    );

    const [shopARow] = await conn.query(
      'SELECT id, name, address, open_time, close_time, packaging_fee_cents, delivery_fee_cents, ' +
        'commission_rate_bp, rider_fee_cents, status, merchant_id, owner_user_id FROM shops WHERE id = ?',
      [shopA.shop_id]
    );
    const shop = shopARow[0] || {};

    record(
      'B16 店铺字段与费用规则按提交值落库',
      shop.name === TAG + '一号店铺' &&
        shop.packaging_fee_cents === 200 &&
        shop.delivery_fee_cents === 500 &&
        shop.commission_rate_bp === 1200 &&
        shop.rider_fee_cents === 300 &&
        String(shop.open_time).indexOf('09:00') === 0 &&
        String(shop.close_time).indexOf('22:00') === 0,
      JSON.stringify(shop)
    );

    const [merchantRow] = await conn.query('SELECT id, user_id, name, status FROM merchants WHERE id = ?', [
      shopA.merchant_id
    ]);
    record(
      'B17 商家身份为 approved 且绑定到该账号',
      merchantRow[0].status === 'approved' && Number(merchantRow[0].user_id) === userIds.cust01,
      JSON.stringify(merchantRow[0])
    );

    record(
      'B18 店铺归属正确（merchant_id 与 owner_user_id）',
      Number(shop.merchant_id) === Number(shopA.merchant_id) && Number(shop.owner_user_id) === userIds.cust01,
      JSON.stringify({ merchant: shop.merchant_id, owner: shop.owner_user_id })
    );

    const [auditCreate] = await conn.query(
      "SELECT action, target_type, target_id FROM audit_logs WHERE action = 'shop:create' AND target_id = ?",
      [String(shopA.shop_id)]
    );
    record('B19 开店写审计日志 shop:create', auditCreate.length === 1, JSON.stringify(auditCreate));

    // 商家现在能用商家接口了（开店后立刻可用）
    const cust1TokenForMerchant = tokens.cust1;
    res = await request(BASE, 'GET', '/api/merchant/shops', undefined, cust1TokenForMerchant);
    record(
      'B20 被绑定的账号立刻能以商家身份访问商家接口',
      res.status === 200 && Array.isArray(res.body.data) && res.body.data.length === 1,
      JSON.stringify(res.body).slice(0, 160)
    );

    // 重复绑定：同一个商家不能再绑第二个店
    const [shopBRaw] = await conn.query('SELECT id FROM shops WHERE merchant_id = ? ORDER BY id LIMIT 1', [
      shopA.merchant_id
    ]);

    res = await request(
      BASE,
      'POST',
      '/api/super-admin/shops',
      { name: TAG + '二号店铺', address: TAG + '地址2', merchant_id: shopA.merchant_id },
      tokens.owner
    );
    const shopB = (res.body && res.body.data) || {};
    if (shopB.shop_id) createdShopIds.push(shopB.shop_id);
    record(
      'B21 用已有 merchant_id 也能开店（第二个店用于测试重复绑定）',
      res.status === 200 && shopB.shop_id > 0,
      JSON.stringify(res.body).slice(0, 160)
    );

    // 给 cust02 登记手机号，尝试把同一个商家再绑一个店（应该被「一商家一店」拦住）
    await conn.query('UPDATE users SET phone = ? WHERE id = ?', ['13200003333', userIds.cust02]);

    res = await request(
      BASE,
      'POST',
      '/api/super-admin/shops/' + shopB.shop_id + '/bind-merchant',
      { phone: '13200002222' },
      tokens.owner
    );
    record(
      'B22 同一商家绑定第二个店铺被拒（409 MERCHANT_ALREADY_BOUND）',
      res.status === 409 && res.body.data.error_code === 'MERCHANT_ALREADY_BOUND',
      JSON.stringify(res.body).slice(0, 160)
    );

    // 用另一个账号绑到二号店铺：应成功
    res = await request(
      BASE,
      'POST',
      '/api/super-admin/shops/' + shopB.shop_id + '/bind-merchant',
      { phone: '13200003333', merchant_name: TAG + '二号商家' },
      tokens.owner
    );
    const bindB = (res.body && res.body.data) || {};
    if (bindB.merchant_id) createdMerchantIds.push(bindB.merchant_id);

    record(
      'B23 按手机号把新账号绑定到店铺成功',
      res.status === 200 && bindB.merchant_id > 0 && bindB.merchant_created === true,
      JSON.stringify(res.body).slice(0, 200)
    );

    const [shopBAfter] = await conn.query('SELECT merchant_id, owner_user_id FROM shops WHERE id = ?', [shopB.shop_id]);
    record(
      'B24 店铺的 merchant_id / owner_user_id 已更新为绑定账号',
      Number(shopBAfter[0].owner_user_id) === userIds.cust02 && Number(shopBAfter[0].merchant_id) === Number(bindB.merchant_id),
      JSON.stringify(shopBAfter[0])
    );

    const [auditBind] = await conn.query(
      "SELECT action, target_id FROM audit_logs WHERE action = 'shop:bind-merchant' AND target_id = ?",
      [String(shopB.shop_id)]
    );
    record('B25 绑定写审计日志 shop:bind-merchant', auditBind.length === 1, JSON.stringify(auditBind));

    // 绑定时的手机号格式校验
    res = await request(
      BASE,
      'POST',
      '/api/super-admin/shops/' + shopB.shop_id + '/bind-merchant',
      { phone: '123' },
      tokens.owner
    );
    record('B26 非法手机号被拒（400）', res.status === 400, 'status=' + res.status);

    // 已绑定店铺的商家再绑同一店铺：应返回 409（不是自己的店才算重复）
    res = await request(
      BASE,
      'POST',
      '/api/super-admin/shops/' + shopB.shop_id + '/bind-merchant',
      { phone: '13200003333' },
      tokens.owner
    );
    // 同一个商家重复绑「同一家店」是幂等的（不是「绑定其他店」），返回 200 且不新增记录
    const [dupBindMerchantRows] = await conn.query('SELECT COUNT(*) AS c FROM merchants WHERE user_id = ?', [
      userIds.cust02
    ]);
    record(
      'B27 同一商家重复绑定同一店铺是幂等操作（200，不新增商家记录）',
      res.status === 200 &&
        res.body.data.merchant_id === bindB.merchant_id &&
        Number(dupBindMerchantRows[0].c) === 1,
      'status=' + res.status + ' merchants=' + dupBindMerchantRows[0].c
    );
  } finally {
    // ---------- 清理 ----------
    if (createdShopIds.length > 0) {
      const placeholders = createdShopIds.map(() => '?').join(', ');
      await conn.query('DELETE FROM shops WHERE id IN (' + placeholders + ')', createdShopIds);
    }

    if (createdMerchantIds.length > 0) {
      const placeholders = createdMerchantIds.map(() => '?').join(', ');
      await conn.query('DELETE FROM merchants WHERE id IN (' + placeholders + ')', createdMerchantIds);
    }

    for (const username of ['cust01', 'cust02']) {
      await conn.query('UPDATE users SET phone = ? WHERE id = ?', [phoneSnapshot[username], userIds[username]]);
    }

    const [leftShops] = await conn.query('SELECT COUNT(*) AS c FROM shops WHERE name LIKE ?', [TAG + '%']);
    record('Z1 测试店铺已清理', Number(leftShops[0].c) === 0, 'rows=' + leftShops[0].c);

    const [leftMerchants] = await conn.query('SELECT COUNT(*) AS c FROM merchants WHERE name LIKE ?', [TAG + '%']);
    record('Z2 测试商家已清理', Number(leftMerchants[0].c) === 0, 'rows=' + leftMerchants[0].c);

    const [leftPhones] = await conn.query('SELECT COUNT(*) AS c FROM users WHERE phone IN (?, ?)', [
      '13200002222',
      '13200003333'
    ]);
    record('Z3 测试手机号已还原', Number(leftPhones[0].c) === 0, 'rows=' + leftPhones[0].c);

    await conn.end();

    const failed = results.filter((item) => !item.ok).length;
    fs.writeFileSync(
      path.join(__dirname, 'result-shop-open.json'),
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
    path.join(__dirname, 'result-shop-open.json'),
    JSON.stringify({ error: String(error && error.message), results }, null, 2),
    'utf8'
  );
  process.exit(1);
});
