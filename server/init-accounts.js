// 账号初始化脚本（第二 / 第四阶段）
//
// 用途：
//   0) 创建 / 更新【系统所有者】（super_admin 角色），这是唯一初始化超管的入口
//   1) 创建 / 提升一个普通管理员账号（user_roles 里的 admin 角色）
//   2) 给历史商家用户（默认 id=2，测试商家）补上可登录的 username / password
//   3) 给历史顾客用户（默认 id=1，测试顾客）补上可登录的 username / password，
//      使其能在小程序里查看自己的历史订单
//
// 设计约束：
//   - 密码只从环境变量读取，绝不写死在代码里，也绝不打印到控制台
//   - 不做交互式输入，不做默认密码，缺参数就明确报错退出
//   - 幂等：重复执行只更新密码与标记，不会产生重复用户
//
// 用法（在 server 目录下执行）：
//   :: 初始化系统所有者（推荐用这种方式建超管，密码只在环境变量里出现）
//   set SUPER_ADMIN_USERNAME=owner01
//   set SUPER_ADMIN_PASSWORD=你自己的强密码
//   node init-accounts.js
//
//   :: 初始化普通管理员
//   set ADMIN_USERNAME=admin01
//   set ADMIN_PASSWORD=你的管理员密码
//   node init-accounts.js
//
// 需要先执行 database/migrations/002_add_rbac_and_audit.sql（角色 / 权限表），
// 否则这里给账号赋角色时会明确报错，而不是静默跳过。
//
// 只补商家登录、不建管理员时，只设 MERCHANT_USERNAME / MERCHANT_PASSWORD 即可。
// 可选 MERCHANT_USER_ID 指定要补登录的历史用户，默认 2。
// 补历史顾客登录用 CUSTOMER_USERNAME / CUSTOMER_PASSWORD，可选 CUSTOMER_USER_ID，默认 1。
// 三组环境变量可以任意组合，只执行已设置的那几项。

const mysql = require('mysql2/promise');
const bcrypt = require('bcryptjs');

// 与 server/index.js 共用同一份环境变量配置，脚本里不再硬编码连接信息
const { DB } = require('./config');

const BCRYPT_ROUNDS = 12;
const USERNAME_PATTERN = /^[a-z0-9_]{3,20}$/;
const PASSWORD_MIN_LENGTH = 8;
const PASSWORD_MAX_LENGTH = 72;

const DB_CONFIG = {
  host: DB.host,
  port: DB.port,
  user: DB.user,
  password: DB.password,
  database: DB.database
};

function readEnv(name) {
  const value = process.env[name];
  return typeof value === 'string' ? value.trim() : '';
}

// 用户名统一小写，和后端 /api/auth/login 的口径一致
function normalizeUsername(value) {
  return value.trim().toLowerCase();
}

function validateCredentials(label, username, password) {
  if (!USERNAME_PATTERN.test(username)) {
    throw new Error(label + ': 用户名需为 3~20 位小写英文字母、数字或下划线');
  }

  if (password.length < PASSWORD_MIN_LENGTH || password.length > PASSWORD_MAX_LENGTH) {
    throw new Error(label + ': 密码长度需为 ' + PASSWORD_MIN_LENGTH + '~' + PASSWORD_MAX_LENGTH + ' 位');
  }
}

// 建号或改密：username 唯一，存在则更新，不存在则插入
async function upsertLogin(conn, { username, password, nickname, role, isAdmin }) {
  const passwordHash = await bcrypt.hash(password, BCRYPT_ROUNDS);
  const [rows] = await conn.execute('SELECT id FROM users WHERE username = ? LIMIT 1', [username]);

  if (rows.length > 0) {
    const id = rows[0].id;
    await conn.execute(
      'UPDATE users SET password_hash = ?, is_admin = ?, role = ? WHERE id = ?',
      [passwordHash, isAdmin ? 1 : 0, role, id]
    );
    // 重置密码后立即吊销历史会话令牌，避免旧令牌继续有效
    await conn.execute('DELETE FROM auth_tokens WHERE user_id = ?', [id]);
    return { id, username, created: false, isAdmin: isAdmin ? 1 : 0 };
  }

  const [result] = await conn.execute(
    'INSERT INTO users (nickname, username, password_hash, role, is_admin) VALUES (?, ?, ?, ?, ?)',
    [nickname, username, passwordHash, role, isAdmin ? 1 : 0]
  );

  return { id: result.insertId, username, created: true, isAdmin: isAdmin ? 1 : 0 };
}

// 给已存在的历史用户补 username / password（不新建用户）
async function attachLogin(conn, { userId, username, password }) {
  const passwordHash = await bcrypt.hash(password, BCRYPT_ROUNDS);
  const [rows] = await conn.execute('SELECT id, nickname FROM users WHERE id = ? LIMIT 1', [userId]);

  if (rows.length === 0) {
    throw new Error('用户 id=' + userId + ' 不存在，无法补登录');
  }

  const [conflict] = await conn.execute(
    'SELECT id FROM users WHERE username = ? AND id <> ? LIMIT 1',
    [username, userId]
  );

  if (conflict.length > 0) {
    throw new Error('用户名 ' + username + ' 已被用户 id=' + conflict[0].id + ' 占用');
  }

  await conn.execute('UPDATE users SET username = ?, password_hash = ? WHERE id = ?', [
    username,
    passwordHash,
    userId
  ]);
  // 密码更新后吊销旧令牌
  await conn.execute('DELETE FROM auth_tokens WHERE user_id = ?', [userId]);

  return { id: userId, nickname: rows[0].nickname, username };
}

// ---------- RBAC ----------
// 角色 / 权限必须已经在库里（见 database/migrations/002_add_rbac_and_audit.sql）
async function assertRoleExists(conn, roleCode) {
  const [rows] = await conn.execute('SELECT code FROM roles WHERE code = ? LIMIT 1', [roleCode]);

  if (rows.length === 0) {
    throw new Error(
      '角色 ' + roleCode + ' 不存在，请先执行 database/migrations/002_add_rbac_and_audit.sql'
    );
  }
}

// 幂等授权：已经有这条关系就不重复插入
async function grantRole(conn, userId, roleCode) {
  await assertRoleExists(conn, roleCode);

  const [rows] = await conn.execute(
    'SELECT 1 FROM user_roles WHERE user_id = ? AND role_code = ? LIMIT 1',
    [userId, roleCode]
  );

  if (rows.length > 0) {
    return { created: false };
  }

  await conn.execute('INSERT INTO user_roles (user_id, role_code) VALUES (?, ?)', [userId, roleCode]);
  return { created: true };
}

// 系统所有者：建号 / 改密 / 赋 super_admin 角色，全程幂等
async function upsertSuperAdmin(conn, { username, password }) {
  const passwordHash = await bcrypt.hash(password, BCRYPT_ROUNDS);
  const [rows] = await conn.execute('SELECT id FROM users WHERE username = ? LIMIT 1', [username]);

  let userId = 0;
  let created = false;

  if (rows.length > 0) {
    userId = rows[0].id;
    // 只重置密码并保证账号可用；不碰 is_admin（超管的权限来自 RBAC 角色）
    await conn.execute('UPDATE users SET password_hash = ?, status = ? WHERE id = ?', [
      passwordHash,
      'active',
      userId
    ]);
    // 密码重置后吊销该账号的所有历史会话令牌
    await conn.execute('DELETE FROM auth_tokens WHERE user_id = ?', [userId]);
  } else {
    const [result] = await conn.execute(
      'INSERT INTO users (nickname, username, password_hash, role, is_admin, status) VALUES (?, ?, ?, ?, 0, ?)',
      [username, username, passwordHash, 'admin', 'active']
    );
    userId = result.insertId;
    created = true;
  }

  const granted = await grantRole(conn, userId, 'super_admin');

  return { id: userId, username, created, roleCreated: granted.created };
}

(async () => {
  const superUsername = normalizeUsername(readEnv('SUPER_ADMIN_USERNAME'));
  const superPassword = readEnv('SUPER_ADMIN_PASSWORD');
  const adminUsername = normalizeUsername(readEnv('ADMIN_USERNAME'));
  const adminPassword = readEnv('ADMIN_PASSWORD');
  const merchantUsername = normalizeUsername(readEnv('MERCHANT_USERNAME'));
  const merchantPassword = readEnv('MERCHANT_PASSWORD');
  const merchantUserId = Number(readEnv('MERCHANT_USER_ID') || '2');
  const customerUsername = normalizeUsername(readEnv('CUSTOMER_USERNAME'));
  const customerPassword = readEnv('CUSTOMER_PASSWORD');
  const customerUserId = Number(readEnv('CUSTOMER_USER_ID') || '1');

  const wantSuper = superUsername !== '' || superPassword !== '';
  const wantAdmin = adminUsername !== '' || adminPassword !== '';
  const wantMerchant = merchantUsername !== '' || merchantPassword !== '';
  const wantCustomer = customerUsername !== '' || customerPassword !== '';

  if (!wantSuper && !wantAdmin && !wantMerchant && !wantCustomer) {
    console.error('没有需要执行的初始化动作。');
    console.error('请至少设置一组环境变量：');
    console.error('  SUPER_ADMIN_USERNAME / SUPER_ADMIN_PASSWORD  创建或更新系统所有者（super_admin）');
    console.error('  ADMIN_USERNAME / ADMIN_PASSWORD              创建或更新普通管理员（admin）');
    console.error('  MERCHANT_USERNAME / MERCHANT_PASSWORD      给历史商家补登录');
    console.error('  CUSTOMER_USERNAME / CUSTOMER_PASSWORD      给历史顾客补登录');
    process.exitCode = 1;
    return;
  }

  const conn = await mysql.createConnection(DB_CONFIG);

  try {
    if (wantSuper) {
      if (superUsername === '' || superPassword === '') {
        throw new Error('系统所有者初始化需要同时设置 SUPER_ADMIN_USERNAME 和 SUPER_ADMIN_PASSWORD');
      }

      validateCredentials('系统所有者', superUsername, superPassword);

      const owner = await upsertSuperAdmin(conn, {
        username: superUsername,
        password: superPassword
      });

      console.log(
        (owner.created ? '✅ 已创建系统所有者' : '✅ 已更新系统所有者') +
          ' id=' + owner.id + ' username=' + owner.username +
          ' 角色=super_admin' + (owner.roleCreated ? '（本次新增角色关系）' : '（角色关系已存在）')
      );
    }

    if (wantAdmin) {
      if (adminUsername === '' || adminPassword === '') {
        throw new Error('管理员初始化需要同时设置 ADMIN_USERNAME 和 ADMIN_PASSWORD');
      }

      validateCredentials('管理员', adminUsername, adminPassword);

      const admin = await upsertLogin(conn, {
        username: adminUsername,
        password: adminPassword,
        nickname: adminUsername,
        role: 'admin',
        isAdmin: true
      });

      // 光有 users.is_admin 已经不管用了：管理权限来自 RBAC，必须补上 admin 角色
      const granted = await grantRole(conn, admin.id, 'admin');

      console.log(
        (admin.created ? '✅ 已创建管理员' : '✅ 已更新管理员') +
          ' id=' + admin.id + ' username=' + admin.username + ' 角色=admin' +
          (granted.created ? '（本次新增角色关系）' : '（角色关系已存在）')
      );
    }

    if (wantMerchant) {
      if (merchantUsername === '' || merchantPassword === '') {
        throw new Error('商家登录初始化需要同时设置 MERCHANT_USERNAME 和 MERCHANT_PASSWORD');
      }

      if (!Number.isInteger(merchantUserId) || merchantUserId <= 0) {
        throw new Error('MERCHANT_USER_ID 必须是正整数');
      }

      validateCredentials('商家', merchantUsername, merchantPassword);

      const merchantUser = await attachLogin(conn, {
        userId: merchantUserId,
        username: merchantUsername,
        password: merchantPassword
      });

      console.log(
        '✅ 已为历史商家 id=' + merchantUser.id + '（' + merchantUser.nickname + '）' +
          ' 设置登录名 username=' + merchantUser.username
      );

      const [merchantRows] = await conn.execute(
        'SELECT id, name, status FROM merchants WHERE user_id = ? LIMIT 1',
        [merchantUserId]
      );

      if (merchantRows.length > 0) {
        const m = merchantRows[0];
        console.log('   对应商家记录 id=' + m.id + ' name=' + m.name + ' status=' + m.status);
      } else {
        console.log('   ⚠️ 该用户还没有商家记录，登录后需在商家入口提交申请');
      }
    }

    if (wantCustomer) {
      if (customerUsername === '' || customerPassword === '') {
        throw new Error('顾客登录初始化需要同时设置 CUSTOMER_USERNAME 和 CUSTOMER_PASSWORD');
      }

      if (!Number.isInteger(customerUserId) || customerUserId <= 0) {
        throw new Error('CUSTOMER_USER_ID 必须是正整数');
      }

      validateCredentials('顾客', customerUsername, customerPassword);

      const customerUser = await attachLogin(conn, {
        userId: customerUserId,
        username: customerUsername,
        password: customerPassword
      });

      console.log(
        '✅ 已为历史顾客 id=' + customerUser.id + '（' + customerUser.nickname + '）' +
          ' 设置登录名 username=' + customerUser.username
      );

      const [orderRows] = await conn.execute(
        'SELECT COUNT(*) AS n FROM orders WHERE user_id = ?',
        [customerUserId]
      );

      console.log('   该顾客名下历史订单数量：' + orderRows[0].n + '（归属与金额均未改动）');
    }

    console.log('\n完成。密码未输出，请自行保管。');
  } finally {
    await conn.end();
  }
})().catch((error) => {
  console.error('❌ 初始化失败：' + error.message);
  process.exitCode = 1;
});
