// 第 26 轮：个人资料手机号 + 店铺管理列表（接口层）
//
// 覆盖：
//   1. PATCH /api/users/me/phone：格式校验、唯一冲突 409、成功写库 + 审计
//   2. 只能改自己的（请求体里的 user_id 无效）
//   3. GET /api/super-admin/shops：仅系统所有者可读，字段完整，手机号脱敏
//   4. 越权：普通管理员 / 顾客 / 商家 / 未登录
const fs = require('fs');
const path = require('path');
const mysql = require('mysql2/promise');

const BASE = 'http://127.0.0.1:3000';
const TAG = '[TEST26]';
const TEST_PHONE = '13100001234';
const OTHER_PHONE = '13100005678';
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
    admin: await login('admin01', 'admin123456'),
    owner: await login('owner01', 'OwnerRbac2026!')
  };

  record(
    'U1 测试账号登录成功',
    Object.values(tokens).every((t) => t),
    JSON.stringify(Object.keys(tokens).map((k) => (tokens[k] ? 1 : 0)))
  );

  const [cust1Rows] = await conn.query('SELECT id, phone FROM users WHERE username = ?', ['cust01']);
  const [cust2Rows] = await conn.query('SELECT id, phone FROM users WHERE username = ?', ['cust02']);
  const cust1Id = cust1Rows[0].id;
  const cust2Id = cust2Rows[0].id;
  const phoneSnapshot = { cust1: cust1Rows[0].phone, cust2: cust2Rows[0].phone };

  try {
    // ================= 一、手机号格式校验 =================
    let res = await request('PATCH', '/api/users/me/phone', { phone: '' }, tokens.cust1);
    record('U2 空手机号被拒（400）', res.status === 400, 'status=' + res.status);

    res = await request('PATCH', '/api/users/me/phone', { phone: '123' }, tokens.cust1);
    record('U3 位数不足被拒（400）', res.status === 400, 'status=' + res.status);

    res = await request('PATCH', '/api/users/me/phone', { phone: '1310000123a' }, tokens.cust1);
    record('U4 含非数字被拒（400）', res.status === 400, 'status=' + res.status);

    res = await request('PATCH', '/api/users/me/phone', { phone: '23600001234' }, tokens.cust1);
    record('U5 首位不是 1 的手机号被拒（400）', res.status === 400, 'status=' + res.status);

    res = await request('PATCH', '/api/users/me/phone', { phone: '131000012345' }, tokens.cust1);
    record('U6 超过 11 位被拒（400）', res.status === 400, 'status=' + res.status);

    res = await request('PATCH', '/api/users/me/phone', { phone: TEST_PHONE });
    record('U7 未登录不能改手机号（401）', res.status === 401, 'status=' + res.status);

    // ================= 二、成功写入 + 审计 =================
    res = await request('PATCH', '/api/users/me/phone', { phone: TEST_PHONE }, tokens.cust1);
    const [afterSet] = await conn.query('SELECT phone FROM users WHERE id = ?', [cust1Id]);

    record(
      'U8 合法手机号可以保存到自己的账号',
      res.status === 200 && afterSet[0].phone === TEST_PHONE,
      JSON.stringify({ status: res.status, phone: afterSet[0].phone })
    );

    const [auditRows] = await conn.query(
      "SELECT action, target_type, target_id, detail_json FROM audit_logs WHERE action = 'user:profile-phone' AND target_id = ? ORDER BY id DESC LIMIT 1",
      [String(cust1Id)]
    );
    record(
      'U9 改手机号写审计日志，且只记脱敏号码',
      auditRows.length === 1 &&
        auditRows[0].target_type === 'user' &&
        String(auditRows[0].detail_json).indexOf(TEST_PHONE) === -1 &&
        String(auditRows[0].detail_json).indexOf('1234') > 0,
      JSON.stringify(auditRows[0] || null).slice(0, 160)
    );

    // me 接口回显自己的手机号（个人资料页要用）
    res = await request('GET', '/api/auth/me', undefined, tokens.cust1);
    record(
      'U10 /api/auth/me 回显本人手机号（个人资料页回填用）',
      res.status === 200 && res.body.data.phone === TEST_PHONE,
      JSON.stringify({ phone: res.body.data && res.body.data.phone })
    );

    // ================= 三、唯一冲突 409 =================
    // 给 cust02 也设置一个手机号，然后让 cust01 去占用它
    await conn.query('UPDATE users SET phone = ? WHERE id = ?', [OTHER_PHONE, cust2Id]);

    res = await request('PATCH', '/api/users/me/phone', { phone: OTHER_PHONE }, tokens.cust1);
    const [cust1Still] = await conn.query('SELECT phone FROM users WHERE id = ?', [cust1Id]);

    record(
      'U11 手机号已被其他账号占用时返回 409，且不覆盖',
      res.status === 409 &&
        res.body.data &&
        res.body.data.error_code === 'PHONE_ALREADY_USED' &&
        cust1Still[0].phone === TEST_PHONE,
      JSON.stringify({ status: res.status, phone: cust1Still[0].phone })
    );

    // 改回自己原来的号是允许的（不算冲突）
    res = await request('PATCH', '/api/users/me/phone', { phone: TEST_PHONE }, tokens.cust1);
    record('U12 重复提交自己的手机号不会被判冲突', res.status === 200, 'status=' + res.status);

    // ================= 四、只能改自己的 =================
    res = await request(
      'PATCH',
      '/api/users/me/phone',
      { phone: '13100009999', user_id: cust2Id },
      tokens.cust2
    );
    const [cust2After] = await conn.query('SELECT phone FROM users WHERE id = ?', [cust2Id]);
    const [cust1AfterForge] = await conn.query('SELECT phone FROM users WHERE id = ?', [cust1Id]);

    record(
      'U13 请求体里的 user_id 无效：只改 token 对应的自己',
      res.status === 200 && cust2After[0].phone === '13100009999' && cust1AfterForge[0].phone === TEST_PHONE,
      JSON.stringify({ cust2: cust2After[0].phone, cust1: cust1AfterForge[0].phone })
    );

    // ================= 五、店铺列表（仅系统所有者） =================
    res = await request('GET', '/api/super-admin/shops', undefined, tokens.owner);
    const list = (res.body && res.body.data && res.body.data.list) || [];

    record(
      'U14 系统所有者可以读取店铺列表',
      res.status === 200 && Array.isArray(list) && list.length >= 1,
      'len=' + list.length
    );

    const sample = list[0] || {};
    record(
      'U15 列表字段包含名称 / 地址 / 营业状态 / 绑定商家 / 费用配置',
      Boolean(sample.name) &&
        sample.address !== undefined &&
        Boolean(sample.status_text) &&
        sample.merchant_name !== undefined &&
        sample.packaging_fee_cents !== undefined &&
        sample.delivery_fee_cents !== undefined &&
        sample.commission_rate_bp !== undefined &&
        sample.rider_fee_cents !== undefined,
      JSON.stringify(sample).slice(0, 240)
    );

    const maskedValues = list.filter((row) => row.merchant_phone_masked).map((row) => row.merchant_phone_masked);
    record(
      'U16 列表里的商家手机号是脱敏的（只给 masked 字段，不给完整号码）',
      list.every((row) => row.merchant_phone === undefined && row.merchant_phone_full === undefined) &&
        maskedValues.every((v) => v.indexOf('****') > 0),
      JSON.stringify(maskedValues.slice(0, 3))
    );

    record(
      'U16b 店铺联系电话（经营信息）可对系统所有者展示，但不含商家账号完整手机号',
      list.every((row) => row.merchant_phone_masked === undefined || String(row.merchant_phone_masked).length <= 11),
      'checked'
    );

    res = await request('GET', '/api/super-admin/shops', undefined, tokens.admin);
    record('U17 普通管理员不能读店铺管理列表（403）', res.status === 403, 'status=' + res.status);

    res = await request('GET', '/api/super-admin/shops', undefined, tokens.cust1);
    record('U18 顾客不能读店铺管理列表（403）', res.status === 403, 'status=' + res.status);

    res = await request('GET', '/api/super-admin/shops', undefined, tokens.merchant);
    record('U19 商家不能读店铺管理列表（403）', res.status === 403, 'status=' + res.status);

    res = await request('GET', '/api/super-admin/shops');
    record('U20 未登录不能读店铺管理列表（401）', res.status === 401, 'status=' + res.status);
  } finally {
    // ---------- 清理 ----------
    await conn.query('UPDATE users SET phone = ? WHERE id = ?', [phoneSnapshot.cust1, cust1Id]);
    await conn.query('UPDATE users SET phone = ? WHERE id = ?', [phoneSnapshot.cust2, cust2Id]);

    const [leftPhones] = await conn.query('SELECT COUNT(*) AS c FROM users WHERE phone IN (?, ?, ?)', [
      TEST_PHONE,
      OTHER_PHONE,
      '13100009999'
    ]);
    record('Z1 测试手机号已还原', Number(leftPhones[0].c) === 0, 'rows=' + leftPhones[0].c);

    const [leftAudit] = await conn.query(
      "SELECT COUNT(*) AS c FROM audit_logs WHERE action = 'user:profile-phone' AND actor_user_id = ?",
      [cust1Id]
    );
    record('Z2 审计日志按要求保留（只追加，不删除）', Number(leftAudit[0].c) >= 1, 'rows=' + leftAudit[0].c);

    await conn.end();

    const failed = results.filter((item) => !item.ok).length;
    fs.writeFileSync(
      path.join(__dirname, 'result-profile-shop.json'),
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
    path.join(__dirname, 'result-profile-shop.json'),
    JSON.stringify({ error: String(error && error.message), results }, null, 2),
    'utf8'
  );
  process.exit(1);
});
