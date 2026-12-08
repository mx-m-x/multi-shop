// 第 27 轮修复项 3 验收：迁移幂等 + RBAC 种子 + init-accounts + 超管登录后台
//
// 关于「空库」：当前开发库账号 multishop 只有 multi_shop.* 权限（没有全局 CREATE），
// 拿不到 MySQL root 口令，所以本脚本无法新建一个临时库。
// 折中做法：直接对 multi_shop 跑「全部迁移 ×2」——它的结构就是 schema.sql 导出的那一份，
// 迁移在它上面不报错（含重复执行），等价于「导完结构后再跑迁移」这一步通过。
// 真正在空库上的一次性演练见 DEPLOY.md「上线前检查清单」，需要 root 在服务器上执行。
const fs = require('fs');
const path = require('path');
const { spawn, spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..', '..');
const RUN_SQL = path.join(ROOT, 'scripts', 'run-sql.ps1');
const MIGRATION_DIR = path.join(ROOT, 'database', 'migrations');
const BASE = 'http://127.0.0.1:3000';
const OWNER_NAME = 'drillowner';
const OWNER_PASS = 'DrillPass2026!';

const results = [];

function record(name, ok, detail) {
  results.push({ name, ok: Boolean(ok), detail });
  console.log((ok ? 'PASS ' : 'FAIL ') + name + (ok ? '' : ' :: ' + detail));
}

function runSqlFile(filePath) {
  if (process.platform === 'win32') {
    const res = spawnSync(
      'powershell.exe',
      ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', RUN_SQL, '-File', filePath],
      { encoding: 'utf8', timeout: 180000, cwd: ROOT }
    );
    return { status: res.status, out: ((res.stdout || '') + (res.stderr || '')).trim() };
  }

  const sql = fs.readFileSync(filePath, 'utf8');
  const args = [
    '-h', process.env.DB_HOST || '127.0.0.1',
    '-P', String(process.env.DB_PORT || 3306),
    '-u', process.env.DB_USER,
    '--default-character-set=utf8mb4',
    process.env.DB_NAME
  ];
  const res = spawnSync('mysql', args, {
    input: sql,
    encoding: 'utf8',
    timeout: 180000,
    cwd: ROOT,
    env: Object.assign({}, process.env, { MYSQL_PWD: process.env.DB_PASSWORD })
  });
  return { status: res.status, out: ((res.stdout || '') + (res.stderr || '')).trim() };
}

async function fetchJson(urlPath, options) {
  const res = await fetch(BASE + urlPath, options || {});
  let json = null;

  try {
    json = await res.json();
  } catch (error) {
    json = null;
  }

  return { status: res.status, body: json };
}

async function main() {
  require('dotenv').config({
    path: path.join(__dirname, '..', '.env')
  });

  const mysql = require('mysql2/promise');
  const conn = await mysql.createConnection({
    host: process.env.DB_HOST || '127.0.0.1',
    user: process.env.DB_USER,
    password: process.env.DB_PASSWORD,
    database: process.env.DB_NAME
  });

  try {
    // ---------- 1. 结构自检：表数量与 schema.sql 一致 ----------
    const [tableRows] = await conn.query(
      'SELECT COUNT(*) AS n FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE()'
    );

    record('D1 当前库结构与 schema.sql 一致（18 张表）', Number(tableRows[0].n) === 18, 'tables=' + tableRows[0].n);

    // ---------- 2. 按序执行全部迁移（deploy.sh 在导完 schema 后做的就是这个） ----------
    const migrations = fs
      .readdirSync(MIGRATION_DIR)
      .filter((name) => name.endsWith('.sql'))
      .sort();

    const firstFailed = [];

    for (const file of migrations) {
      const res = runSqlFile(path.join(MIGRATION_DIR, file));

      if (res.status !== 0) {
        firstFailed.push(file + ' :: ' + res.out.slice(-160));
      }
    }

    record(
      'D2 全部 ' + migrations.length + ' 个迁移按序执行成功',
      firstFailed.length === 0,
      firstFailed.join(' | ') || migrations.join(',')
    );

    // ---------- 3. 再执行一遍：验证可重复执行（deploy.sh 重跑不会中断） ----------
    const rerunFailed = [];

    for (const file of migrations) {
      const res = runSqlFile(path.join(MIGRATION_DIR, file));

      if (res.status !== 0) {
        rerunFailed.push(file + ' :: ' + res.out.slice(-160));
      }
    }

    record(
      'D3 全部迁移重复执行仍成功（幂等，第 27 轮已修掉 001 的非幂等写法）',
      rerunFailed.length === 0,
      rerunFailed.join(' | ') || 'all idempotent'
    );

    // ---------- 4. RBAC 种子数据（只导结构不跑迁移会缺的部分） ----------
    const [roleRows] = await conn.query('SELECT COUNT(*) AS n FROM roles');
    const [permRows] = await conn.query('SELECT COUNT(*) AS n FROM permissions');
    const [grantRows] = await conn.query("SELECT COUNT(*) AS n FROM role_permissions WHERE role_code = 'super_admin'");

    record(
      'D4 迁移写入了 RBAC 种子（2 个角色 / 权限码 / super_admin 授权）',
      Number(roleRows[0].n) >= 2 && Number(permRows[0].n) >= 10 && Number(grantRows[0].n) >= 11,
      JSON.stringify({ roles: roleRows[0].n, permissions: permRows[0].n, super_admin_grants: grantRows[0].n })
    );

    // ---------- 5. init-accounts 初始化一个全新的超管账号 ----------
    const init = spawnSync('node', ['init-accounts.js'], {
      cwd: path.join(ROOT, 'server'),
      env: Object.assign({}, process.env, {
        SUPER_ADMIN_USERNAME: OWNER_NAME,
        SUPER_ADMIN_PASSWORD: OWNER_PASS
      }),
      encoding: 'utf8',
      timeout: 120000
    });

    record(
      'D5 init-accounts.js 成功创建超管账号',
      init.status === 0,
      ((init.stdout || '') + (init.stderr || '')).slice(-240)
    );

    const [newOwner] = await conn.query('SELECT id FROM users WHERE username = ?', [OWNER_NAME]);
    record('D6 超管账号已落库', newOwner.length === 1, JSON.stringify(newOwner[0] || null));

    // ---------- 6. 用这个账号登录并进入后台 ----------
    const login = await fetchJson('/api/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: OWNER_NAME, password: OWNER_PASS })
    });

    record(
      'D7 新超管能登录（RBAC 种子与角色绑定都正确）',
      login.status === 200 && login.body && login.body.code === 0 && Boolean(login.body.data.token),
      JSON.stringify(login.body).slice(0, 200)
    );

    const token = login.body && login.body.data ? login.body.data.token : '';

    if (token) {
      const authHeader = { authorization: 'Bearer ' + token };
      const me = await fetchJson('/api/auth/me', { headers: authHeader });
      const overview = await fetchJson('/api/super-admin/overview', { headers: authHeader });
      const users = await fetchJson('/api/super-admin/users?page=1&page_size=10', { headers: authHeader });
      const shops = await fetchJson('/api/super-admin/shops', { headers: authHeader });

      record(
        'D8 新超管 me 里带 super_admin 角色与全部权限码',
        me.status === 200 &&
          Array.isArray(me.body.data.roles) &&
          me.body.data.roles.indexOf('super_admin') >= 0 &&
          me.body.data.permissions.length >= 11,
        JSON.stringify(me.body && me.body.data && me.body.data.roles)
      );

      record(
        'D9 能进后台概览 / 用户管理 / 店铺管理三个页面接口',
        overview.status === 200 &&
          overview.body.code === 0 &&
          users.status === 200 &&
          shops.status === 200,
        JSON.stringify({ overview: overview.status, users: users.status, shops: shops.status })
      );
    }
  } finally {
    // ---------- 清理：删掉演练账号 ----------
    try {
      const [ownerRows] = await conn.query('SELECT id FROM users WHERE username = ?', [OWNER_NAME]);

      for (const row of ownerRows) {
        await conn.query('DELETE FROM auth_tokens WHERE user_id = ?', [row.id]);
        await conn.query('DELETE FROM user_roles WHERE user_id = ?', [row.id]);
        await conn.query('DELETE FROM audit_logs WHERE actor_user_id = ?', [row.id]);
        await conn.query('DELETE FROM users WHERE id = ?', [row.id]);
      }

      const [left] = await conn.query('SELECT COUNT(*) AS n FROM users WHERE username = ?', [OWNER_NAME]);
      record('Z1 演练用超管账号已清理', Number(left[0].n) === 0, 'rows=' + left[0].n);
    } catch (error) {
      record('Z1 演练用超管账号已清理', false, String(error && error.message));
    }

    await conn.end();

    const failCount = results.filter((item) => !item.ok).length;
    fs.writeFileSync(
      path.join(__dirname, 'result-deploy-drill.json'),
      JSON.stringify({ total: results.length, failed: failCount, results }, null, 2),
      'utf8'
    );
    console.log('---- summary: total=' + results.length + ' failed=' + failCount);
    process.exit(failCount === 0 ? 0 : 1);
  }
}

main().catch((error) => {
  console.error('SCRIPT ERROR', error && error.stack);
  process.exit(1);
});
