// RBAC / 系统所有者 / 审计日志测试（Windows 侧 node 跑，后端在 127.0.0.1:3000）
// 结果写 result-rbac.json，终端只打 ASCII 摘要。

const fs = require('fs');
const path = require('path');
const mysql = require('mysql2/promise');

const BASE = 'http://127.0.0.1:3000';
const results = [];

function record(name, ok, detail) {
  results.push({ name, ok, detail });
  console.log((ok ? 'PASS ' : 'FAIL ') + name + (ok ? '' : ' :: ' + detail));
}

async function request(method, urlPath, body, token, extraHeaders) {
  const headers = Object.assign({ 'content-type': 'application/json' }, extraHeaders || {});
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
  return res.status === 200 && res.body && res.body.data ? res.body.data.token : '';
}

const SUPER_ADMIN_USER = 'owner01';
const SUPER_ADMIN_PASS = 'OwnerRbac2026!';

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

  const owner = await login(SUPER_ADMIN_USER, SUPER_ADMIN_PASS);
  const admin = await login('admin01', 'admin123456');
  const cust = await login('cust01', 'cust123456');
  const merchant = await login('merchant01', 'merchant123456');
  const rider = await login('rider01', 'rider123456');

  record(
    '系统所有者可登录',
    Boolean(owner),
    'owner01 登录失败'
  );
  record('其他角色账号可登录', Boolean(admin && cust && merchant && rider), 'admin/cust/merchant/rider 中存在登录失败');

  // ---------- 1. 未登录一律 401 ----------
  const endpoints = [
    ['GET', '/api/super-admin/overview'],
    ['GET', '/api/super-admin/users'],
    ['PATCH', '/api/super-admin/users/23/status'],
    ['POST', '/api/super-admin/users/23/roles/admin'],
    ['DELETE', '/api/super-admin/users/23/roles/admin'],
    ['GET', '/api/super-admin/orders/123'],
    ['GET', '/api/super-admin/audit-logs']
  ];

  let unauthOk = true;
  let unauthDetail = [];
  for (const [method, urlPath] of endpoints) {
    const res = await request(method, urlPath, method === 'PATCH' ? { status: 'disabled', reason: 'x' } : {});
    if (res.status !== 401) {
      unauthOk = false;
      unauthDetail.push(method + ' ' + urlPath + ' -> ' + res.status);
    }
  }
  record('未登录访问全部 super-admin 接口都是 401', unauthOk, unauthDetail.join('; '));

  // ---------- 2. 普通顾客 / 商家 / 骑手 / 普通 admin 访问都是 403 ----------
  const forbidden = [
    ['顾客', cust],
    ['商家', merchant],
    ['骑手', rider],
    ['普通管理员 admin01', admin]
  ];

  let forbiddenOk = true;
  let forbiddenDetail = [];
  for (const [label, token] of forbidden) {
    for (const [method, urlPath] of endpoints) {
      const res = await request(method, urlPath, method === 'PATCH' ? { status: 'disabled', reason: 'x' } : {}, token);
      if (res.status !== 403) {
        forbiddenOk = false;
        forbiddenDetail.push(label + ' ' + method + ' ' + urlPath + ' -> ' + res.status);
      }
    }
  }
  record('顾客/商家/骑手/普通管理员访问全部接口都是 403', forbiddenOk, forbiddenDetail.join('; '));

  // ---------- 3. 普通 admin 保留商家审核能力 ----------
  let res = await request('GET', '/api/admin/merchant-applications?status=pending', undefined, admin);
  record('普通管理员仍可访问商家审核（merchant:review 生效）', res.status === 200, 'status=' + res.status);
  res = await request('GET', '/api/admin/merchant-applications?status=pending', undefined, cust);
  record('顾客不能访问商家审核', res.status === 403, 'status=' + res.status);

  // ---------- 4. 伪造参数无效 ----------
  res = await request(
    'GET',
    '/api/super-admin/overview?is_admin=1&role=super_admin&permission=system:overview',
    undefined,
    cust,
    { 'x-role': 'super_admin', 'x-is-admin': '1' }
  );
  record('顾客用 query/头伪造 role、is_admin 仍然 403', res.status === 403, 'status=' + res.status);

  res = await request(
    'POST',
    '/api/super-admin/users/23/roles/admin',
    { role: 'super_admin', role_code: 'super_admin', is_admin: 1, permission: 'system:admins:manage' },
    cust
  );
  record('伪造 super_admin 角色参数不能获得权限（403）', res.status === 403, 'status=' + res.status);

  // ---------- 5. super_admin 全部可用 ----------
  res = await request('GET', '/api/super-admin/overview', undefined, owner);
  const overview = (res.body && res.body.data) || {};
  record(
    '系统所有者可读概览',
    res.status === 200 &&
      typeof overview.users === 'number' &&
      typeof overview.orders === 'number' &&
      typeof overview.completed_orders === 'number' &&
      typeof overview.riders === 'number' &&
      typeof overview.shops === 'number' &&
      typeof overview.merchants === 'number',
    'status=' + res.status + ' body=' + JSON.stringify(res.body).slice(0, 220)
  );
  record('概览不返回任何账号明细', JSON.stringify(overview).indexOf('username') === -1, JSON.stringify(overview));

  res = await request('GET', '/api/super-admin/users?page=1&page_size=5', undefined, owner);
  const userPage = (res.body && res.body.data) || {};
  const userList = userPage.list || [];
  record('系统所有者可读用户列表（分页）', res.status === 200 && userList.length > 0 && typeof userPage.total === 'number', 'status=' + res.status + ' total=' + userPage.total);
  record(
    '用户列表不含密码哈希 / token / openid',
    JSON.stringify(userPage).indexOf('password') === -1 &&
      JSON.stringify(userPage).indexOf('token') === -1 &&
      JSON.stringify(userPage).indexOf('openid') === -1,
    JSON.stringify(userList[0] || {})
  );
  record(
    '用户列表返回管理角色与商家/骑手能力',
    userList.some((u) => Array.isArray(u.roles)) &&
      userList.every((u) => 'merchant_status' in u && 'rider_status' in u),
    JSON.stringify(userList[0] || {})
  );

  res = await request('GET', '/api/super-admin/users?page=0', undefined, owner);
  record('非法分页参数返回 400', res.status === 400, 'status=' + res.status);

  // ---------- 6. 查看订单详情 + 审计 ----------
  const [orderRows] = await conn.query("SELECT id FROM orders ORDER BY id DESC LIMIT 1");
  const anyOrderId = orderRows[0].id;

  const [auditBefore] = await conn.query("SELECT COUNT(*) AS n FROM audit_logs WHERE action='order:read'");
  res = await request('GET', '/api/super-admin/orders/' + anyOrderId + '?reason=排查订单状态', undefined, owner);
  const orderData = (res.body && res.body.data) || {};
  const [auditAfter] = await conn.query("SELECT COUNT(*) AS n FROM audit_logs WHERE action='order:read'");
  record('系统所有者可查看任意店铺的订单详情', res.status === 200 && orderData.id === anyOrderId, 'status=' + res.status);
  record('订单详情包含商品明细', Array.isArray(orderData.items) && orderData.items.length > 0, JSON.stringify(orderData.items || []).slice(0, 120));
  record('查看订单详情写入审计日志（增量 +1）', Number(auditAfter[0].n) === Number(auditBefore[0].n) + 1, 'before=' + auditBefore[0].n + ' after=' + auditAfter[0].n);
  record(
    '订单详情不返回 openid / token / 密码',
    JSON.stringify(orderData).indexOf('openid') === -1 &&
      JSON.stringify(orderData).indexOf('token') === -1 &&
      JSON.stringify(orderData).indexOf('password') === -1,
    JSON.stringify(orderData).slice(0, 160)
  );

  res = await request('GET', '/api/super-admin/orders/99999999', undefined, owner);
  record('不存在的订单返回 404', res.status === 404, 'status=' + res.status);
  const [auditOrphan] = await conn.query(
    "SELECT COUNT(*) AS n FROM audit_logs WHERE action='order:read' AND target_id='99999999'"
  );
  record('读取不存在的订单也已留痕（审计先写、数据后读）', Number(auditOrphan[0].n) >= 1, 'count=' + auditOrphan[0].n);

  // ---------- 7. 审计日志查询（含自身留痕） ----------
  res = await request('GET', '/api/super-admin/audit-logs?page=1&page_size=5&action=order:read', undefined, owner);
  const auditPage = (res.body && res.body.data) || {};
  record('系统所有者可按动作查询审计日志', res.status === 200 && Array.isArray(auditPage.list) && auditPage.list.length > 0, 'status=' + res.status + ' total=' + auditPage.total);

  const [auditReadCount] = await conn.query("SELECT COUNT(*) AS n FROM audit_logs WHERE action='audit:read'");
  record('查看审计日志本身也留痕', Number(auditReadCount[0].n) >= 1, 'count=' + auditReadCount[0].n);

  res = await request('GET', '/api/super-admin/audit-logs?actor_user_id=abc', undefined, owner);
  record('审计查询参数非法返回 400', res.status === 400, 'status=' + res.status);

  res = await request('GET', '/api/super-admin/audit-logs?from=2026-13-99', undefined, owner);
  record('审计时间格式非法返回 400', res.status === 400, 'status=' + res.status);

  // 审计里不能出现密码 / token 痕迹
  const [auditText] = await conn.query('SELECT GROUP_CONCAT(IFNULL(detail_json, \'\')) AS t FROM audit_logs');
  const auditBlob = String((auditText[0] && auditText[0].t) || '');
  record(
    '审计 detail_json 不含密码 / token / openid 字样',
    auditBlob.indexOf('password') === -1 && auditBlob.indexOf('token') === -1 && auditBlob.indexOf('openid') === -1,
    auditBlob.slice(0, 160)
  );

  // ---------- 8. 授予 / 回收 admin 立即生效 ----------
  // 选一个非管理员账号（cust02）来授予
  const [cust2Rows] = await conn.query("SELECT id FROM users WHERE username='cust02' LIMIT 1");
  const cust2Id = cust2Rows[0].id;
  const cust2 = await login('cust02', 'cust123456');

  const [grantBaselineRows] = await conn.query(
    "SELECT COUNT(*) AS n FROM audit_logs WHERE action IN ('admin:grant','admin:revoke') AND target_id = ?",
    [cust2Id]
  );
  const grantAuditBaseline = Number(grantBaselineRows[0].n);

  res = await request('GET', '/api/admin/merchant-applications', undefined, cust2);
  record('授予前 cust02 访问商家审核是 403', res.status === 403, 'status=' + res.status);

  res = await request('POST', '/api/super-admin/users/' + cust2Id + '/roles/admin', { reason: '测试授予' }, owner);
  record('系统所有者可授予普通管理员', res.status === 200, 'status=' + res.status + ' body=' + JSON.stringify(res.body).slice(0, 120));

  res = await request('GET', '/api/admin/merchant-applications', undefined, cust2);
  record('授予后立刻能访问商家审核（无需重新登录）', res.status === 200, 'status=' + res.status);

  res = await request('GET', '/api/super-admin/users', undefined, cust2);
  record('普通管理员仍不能访问用户管理', res.status === 403, 'status=' + res.status);

  res = await request('POST', '/api/super-admin/users/' + cust2Id + '/roles/admin', { reason: '重复授予' }, owner);
  record('重复授予返回 400', res.status === 400, 'status=' + res.status);

  res = await request('DELETE', '/api/super-admin/users/' + cust2Id + '/roles/admin', { reason: '测试回收' }, owner);
  record('系统所有者可回收普通管理员', res.status === 200, 'status=' + res.status);

  res = await request('GET', '/api/admin/merchant-applications', undefined, cust2);
  record('回收后立刻失去权限（403）', res.status === 403, 'status=' + res.status);

  const [grantAudit] = await conn.query(
    "SELECT COUNT(*) AS n FROM audit_logs WHERE action IN ('admin:grant','admin:revoke') AND target_id = ?",
    [cust2Id]
  );
  // 同一目标可能被多轮测试改过，所以用增量判断：本次应新增 2 条
  record(
    '授予/回收都写入审计日志（增量 +2）',
    Number(grantAudit[0].n) - grantAuditBaseline >= 2,
    'baseline=' + grantAuditBaseline + ' now=' + grantAudit[0].n
  );

  // ---------- 9. 禁用 / 启用用户 ----------
  const [targetRows] = await conn.query("SELECT id FROM users WHERE username='normal01' LIMIT 1");
  const targetId = targetRows[0].id;
  const targetToken = await login('normal01', 'normal123456');

  res = await request('PATCH', '/api/super-admin/users/' + targetId + '/status', { status: 'disabled' }, owner);
  record('禁用用户缺少原因返回 400', res.status === 400, 'status=' + res.status);

  res = await request('PATCH', '/api/super-admin/users/' + targetId + '/status', { status: 'frozen', reason: '非法状态' }, owner);
  record('非法状态值返回 400', res.status === 400, 'status=' + res.status);

  res = await request('GET', '/api/auth/me', undefined, targetToken);
  record('禁用前该账号 token 可用', res.status === 200, 'status=' + res.status);

  const [statusBaselineRows] = await conn.query(
    "SELECT COUNT(*) AS n FROM audit_logs WHERE action='user:status' AND target_id = ?",
    [String(targetId)]
  );
  const statusAuditBaseline = Number(statusBaselineRows[0].n);

  res = await request('PATCH', '/api/super-admin/users/' + targetId + '/status', { status: 'disabled', reason: '回归测试禁用' }, owner);
  record('系统所有者可禁用用户', res.status === 200, 'status=' + res.status + ' body=' + JSON.stringify(res.body).slice(0, 120));

  res = await request('GET', '/api/auth/me', undefined, targetToken);
  record('禁用后旧 token 立即 401', res.status === 401, 'status=' + res.status);

  res = await request('POST', '/api/auth/login', { username: 'normal01', password: 'normal123456' });
  record('禁用后无法登录', res.status === 403, 'status=' + res.status);

  const [statusAudit] = await conn.query(
    "SELECT COUNT(*) AS n FROM audit_logs WHERE action='user:status' AND target_id = ?",
    [String(targetId)]
  );
  record(
    '禁用写入审计日志（增量 +1）',
    Number(statusAudit[0].n) - statusAuditBaseline >= 1,
    'baseline=' + statusAuditBaseline + ' now=' + statusAudit[0].n
  );

  res = await request('PATCH', '/api/super-admin/users/' + targetId + '/status', { status: 'active', reason: '回归测试恢复' }, owner);
  record('系统所有者可重新启用用户', res.status === 200, 'status=' + res.status);

  const restoredToken = await login('normal01', 'normal123456');
  record('启用后可重新登录', Boolean(restoredToken), '登录失败');

  // ---------- 10. 不能禁用自己 / 最后一名超管 ----------
  const [selfOwnerRows] = await conn.query("SELECT id FROM users WHERE username = ? LIMIT 1", [SUPER_ADMIN_USER]);
  const selfOwnerId = selfOwnerRows[0].id;
  res = await request('PATCH', '/api/super-admin/users/' + selfOwnerId + '/status', { status: 'disabled', reason: '禁用自己' }, owner);
  record('不能禁用自己的账号', res.status === 400 || res.status === 409, 'status=' + res.status + ' body=' + JSON.stringify(res.body).slice(0, 120));

  const [ownerRows] = await conn.query(
    "SELECT COUNT(*) AS n FROM user_roles ur INNER JOIN users u ON u.id=ur.user_id WHERE ur.role_code='super_admin' AND u.status='active'"
  );
  record('当前只有一名可用系统所有者（前提成立）', Number(ownerRows[0].n) === 1, 'count=' + ownerRows[0].n);

  // 造一个「第二个超管」来验证「不是最后一个就能被禁用」，然后立刻恢复
  const [secondOwnerRows] = await conn.query("SELECT id FROM users WHERE username='cust02' LIMIT 1");
  const secondOwnerId = secondOwnerRows[0].id;
  await conn.query("INSERT IGNORE INTO user_roles (user_id, role_code) VALUES (?, 'super_admin')", [secondOwnerId]);

  res = await request('PATCH', '/api/super-admin/users/' + secondOwnerId + '/status', { status: 'disabled', reason: '测试非最后一名超管可禁用' }, owner);
  record('不是最后一名超管时可以被禁用', res.status === 200, 'status=' + res.status);

  await conn.query("UPDATE users SET status='active' WHERE id = ?", [secondOwnerId]);
  await conn.query("DELETE FROM user_roles WHERE user_id = ? AND role_code='super_admin'", [secondOwnerId]);

  // ---------- 11. /api/auth/me 返回 roles / permissions ----------
  res = await request('GET', '/api/auth/me', undefined, owner);
  const me = (res.body && res.body.data) || {};
  record(
    '超管 me 返回 roles 含 super_admin',
    res.status === 200 && Array.isArray(me.roles) && me.roles.indexOf('super_admin') >= 0,
    JSON.stringify(me.roles)
  );
  // 第 17 轮新增 rider:manage（7→8），第 19 轮新增 order:fee:manage（8→9），
  // 第 23 轮新增 order:issue:manage（9→10），第 25 轮新增 system:shops:manage（10→11）
  record(
    '超管 me 返回 permissions 含全部权限码（含 rider:manage / order:fee:manage / order:issue:manage / system:shops:manage）',
    Array.isArray(me.permissions) &&
      me.permissions.length === 11 &&
      me.permissions.indexOf('system:shops:manage') >= 0 &&
      me.permissions.indexOf('rider:manage') >= 0 &&
      me.permissions.indexOf('order:fee:manage') >= 0 &&
      me.permissions.indexOf('order:issue:manage') >= 0,
    JSON.stringify(me.permissions)
  );

  res = await request('GET', '/api/auth/me', undefined, cust);
  const meCust = (res.body && res.body.data) || {};
  record(
    '普通顾客 me 的 roles / permissions 为空',
    Array.isArray(meCust.roles) && meCust.roles.length === 0 &&
      Array.isArray(meCust.permissions) && meCust.permissions.length === 0,
    JSON.stringify(meCust.roles) + '/' + JSON.stringify(meCust.permissions)
  );
  record('me 不返回 openid', JSON.stringify(meCust).indexOf('openid') === -1, JSON.stringify(meCust));

  res = await request('GET', '/api/auth/me', undefined, admin);
  const meAdmin = (res.body && res.body.data) || {};
  // 第 17 轮加 rider:manage、第 19 轮加 order:fee:manage、第 23 轮加 order:issue:manage
  record(
    '普通管理员 me 有 merchant:review / rider:manage / order:fee:manage / order:issue:manage 四个权限',
    Array.isArray(meAdmin.permissions) &&
      meAdmin.permissions.length === 4 &&
      meAdmin.permissions.indexOf('merchant:review') >= 0 &&
      meAdmin.permissions.indexOf('rider:manage') >= 0 &&
      meAdmin.permissions.indexOf('order:fee:manage') >= 0 &&
      meAdmin.permissions.indexOf('order:issue:manage') >= 0,
    JSON.stringify(meAdmin.permissions)
  );

  // ---------- 12. 审计日志不能被普通接口改删 ----------
  res = await request('DELETE', '/api/super-admin/audit-logs/1', undefined, owner);
  record('不存在删除审计日志的接口（404）', res.status === 404, 'status=' + res.status);

  res = await request('PATCH', '/api/super-admin/audit-logs/1', { action: 'x' }, owner);
  record('不存在修改审计日志的接口（404）', res.status === 404, 'status=' + res.status);

  await conn.end();

  const failed = results.filter((item) => !item.ok).length;
  fs.writeFileSync(
    path.join(__dirname, 'result-rbac.json'),
    JSON.stringify({ total: results.length, failed, results }, null, 2),
    'utf8'
  );
  console.log('---- summary: total=' + results.length + ' failed=' + failed);
}

main().catch((error) => {
  console.error('SCRIPT ERROR', error && error.message);
  fs.writeFileSync(
    path.join(__dirname, 'result-rbac.json'),
    JSON.stringify({ error: String(error && error.message), results }, null, 2),
    'utf8'
  );
  process.exit(1);
});
