// 自动化测试 / CI 专用基准数据初始化脚本（幂等）。
//
// 安全防线：
//   - 严禁在生产库运行！必须显式传入 --confirm-test-db 或在 CI=true 环境下运行，
//     且 NODE_ENV=production 时直接拒绝执行。
//   - 所有测试账号密码均为公开的自动化测试固定值，仅用于空库 CI 与本地回归测试。

const path = require('path');
const bcrypt = require('bcryptjs');
const mysql = require('mysql2/promise');
require('dotenv').config({ path: path.join(__dirname, '..', '.env'), quiet: true });

const BCRYPT_ROUNDS = 10;

async function upsertUser(conn, spec) {
  const hash = await bcrypt.hash(spec.password, BCRYPT_ROUNDS);
  if (spec.id) {
    const [byId] = await conn.execute('SELECT id FROM users WHERE id = ? LIMIT 1', [spec.id]);
    if (byId.length > 0) {
      await conn.execute(
        'UPDATE users SET nickname = ?, username = ?, password_hash = ?, role = ?, is_admin = ?, status = ? WHERE id = ?',
        [spec.nickname, spec.username, hash, spec.role, spec.isAdmin ? 1 : 0, 'active', spec.id]
      );
      if (spec.wechatOpenid) {
        await conn.execute(
          'UPDATE users SET wechat_openid = ?, wechat_bound_at = COALESCE(wechat_bound_at, NOW()) WHERE id = ?',
          [spec.wechatOpenid, spec.id]
        );
      }
      return spec.id;
    }
    await conn.execute(
      'INSERT INTO users (id, nickname, username, password_hash, role, is_admin, status, wechat_openid, wechat_bound_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      [
        spec.id,
        spec.nickname,
        spec.username,
        hash,
        spec.role,
        spec.isAdmin ? 1 : 0,
        'active',
        spec.wechatOpenid || null,
        spec.wechatOpenid ? new Date() : null
      ]
    );
    return spec.id;
  }

  const [byName] = await conn.execute('SELECT id FROM users WHERE username = ? LIMIT 1', [spec.username]);
  if (byName.length > 0) {
    const id = byName[0].id;
    await conn.execute(
      'UPDATE users SET nickname = ?, password_hash = ?, role = ?, is_admin = ?, status = ? WHERE id = ?',
      [spec.nickname, hash, spec.role, spec.isAdmin ? 1 : 0, 'active', id]
    );
    return id;
  }

  const [res] = await conn.execute(
    'INSERT INTO users (nickname, username, password_hash, role, is_admin, status) VALUES (?, ?, ?, ?, ?, ?)',
    [spec.nickname, spec.username, hash, spec.role, spec.isAdmin ? 1 : 0, 'active']
  );
  return res.insertId;
}

async function ensureRole(conn, userId, roleCode) {
  const [rows] = await conn.execute(
    'SELECT 1 FROM user_roles WHERE user_id = ? AND role_code = ? LIMIT 1',
    [userId, roleCode]
  );
  if (rows.length === 0) {
    await conn.execute('INSERT INTO user_roles (user_id, role_code) VALUES (?, ?)', [userId, roleCode]);
  }
}

async function ensureMerchant(conn, spec) {
  const [rows] = await conn.execute('SELECT id FROM merchants WHERE user_id = ? LIMIT 1', [spec.userId]);
  if (rows.length > 0) {
    await conn.execute('UPDATE merchants SET name = ?, status = ? WHERE id = ?', [
      spec.name,
      spec.status,
      rows[0].id
    ]);
    return rows[0].id;
  }
  if (spec.id) {
    await conn.execute(
      'INSERT INTO merchants (id, user_id, name, status, reject_reason) VALUES (?, ?, ?, ?, ?)',
      [spec.id, spec.userId, spec.name, spec.status, '']
    );
    return spec.id;
  }
  const [res] = await conn.execute(
    'INSERT INTO merchants (user_id, name, status, reject_reason) VALUES (?, ?, ?, ?)',
    [spec.userId, spec.name, spec.status, '']
  );
  return res.insertId;
}

async function ensureShop(conn, spec) {
  if (spec.id) {
    const [rows] = await conn.execute('SELECT id FROM shops WHERE id = ? LIMIT 1', [spec.id]);
    if (rows.length > 0) {
      await conn.execute(
        'UPDATE shops SET name = ?, address = ?, status = ?, owner_user_id = ?, merchant_id = ? WHERE id = ?',
        [spec.name, spec.address, 'online', spec.ownerUserId, spec.merchantId, spec.id]
      );
      return spec.id;
    }
    await conn.execute(
      'INSERT INTO shops (id, name, address, phone, status, owner_user_id, merchant_id) VALUES (?, ?, ?, ?, ?, ?, ?)',
      [spec.id, spec.name, spec.address, '', 'online', spec.ownerUserId, spec.merchantId]
    );
    return spec.id;
  }

  const [rows] = await conn.execute('SELECT id FROM shops WHERE merchant_id = ? AND name = ? LIMIT 1', [
    spec.merchantId,
    spec.name
  ]);
  if (rows.length > 0) {
    return rows[0].id;
  }
  const [res] = await conn.execute(
    'INSERT INTO shops (name, address, phone, status, owner_user_id, merchant_id) VALUES (?, ?, ?, ?, ?, ?)',
    [spec.name, spec.address, '', 'online', spec.ownerUserId, spec.merchantId]
  );
  return res.insertId;
}

async function ensureProduct(conn, spec) {
  if (spec.id) {
    const [rows] = await conn.execute('SELECT id FROM products WHERE id = ? LIMIT 1', [spec.id]);
    if (rows.length > 0) {
      await conn.execute(
        'UPDATE products SET shop_id = ?, name = ?, price_cents = ?, status = ?, is_sold_out = 0 WHERE id = ?',
        [spec.shopId, spec.name, spec.priceCents, 'on_sale', spec.id]
      );
      return spec.id;
    }
    await conn.execute(
      'INSERT INTO products (id, shop_id, name, price_cents, status, is_sold_out) VALUES (?, ?, ?, ?, ?, 0)',
      [spec.id, spec.shopId, spec.name, spec.priceCents, 'on_sale']
    );
    return spec.id;
  }

  const [rows] = await conn.execute('SELECT id FROM products WHERE shop_id = ? AND name = ? LIMIT 1', [
    spec.shopId,
    spec.name
  ]);
  if (rows.length > 0) {
    return rows[0].id;
  }
  const [res] = await conn.execute(
    'INSERT INTO products (shop_id, name, price_cents, status, is_sold_out) VALUES (?, ?, ?, ?, 0)',
    [spec.shopId, spec.name, spec.priceCents, 'on_sale']
  );
  return res.insertId;
}

async function ensureRiderProfile(conn, userId, status) {
  const [rows] = await conn.execute('SELECT user_id FROM rider_profiles WHERE user_id = ? LIMIT 1', [userId]);
  if (rows.length > 0) {
    await conn.execute('UPDATE rider_profiles SET status = ? WHERE user_id = ?', [status, userId]);
    return;
  }
  await conn.execute(
    'INSERT INTO rider_profiles (user_id, status, applied_at) VALUES (?, ?, NOW())',
    [userId, status]
  );
}

async function main() {
  if (process.env.NODE_ENV === 'production') {
    console.error('[seed-test-db] 拒绝在 NODE_ENV=production 环境下执行测试数据初始化');
    process.exit(1);
  }

  const confirmed = process.argv.includes('--confirm-test-db') || process.env.CI === 'true';
  if (!confirmed) {
    console.error('[seed-test-db] 请显式传入 --confirm-test-db 以确认目标库为测试库');
    process.exit(1);
  }

  const conn = await mysql.createConnection({
    host: process.env.DB_HOST || '127.0.0.1',
    port: Number(process.env.DB_PORT || 3306),
    user: process.env.DB_USER,
    password: process.env.DB_PASSWORD,
    database: process.env.DB_NAME
  });

  try {
    // 1. 基准账号
    await upsertUser(conn, { id: 1, username: 'customer01', password: 'cust123456', nickname: '测试顾客', role: 'customer' });
    const m1UserId = await upsertUser(conn, {
      id: 2,
      username: 'merchant01',
      password: 'merchant123456',
      nickname: '测试商家',
      role: 'merchant',
      wechatOpenid: 'oTEST_MOCK_OPENID_00000000001'
    });
    const adminId = await upsertUser(conn, { username: 'admin01', password: 'admin123456', nickname: 'admin01', role: 'admin', isAdmin: true });
    const ownerId = await upsertUser(conn, { username: 'owner01', password: 'OwnerRbac2026!', nickname: 'owner01', role: 'admin', isAdmin: false });
    const normalId = await upsertUser(conn, { username: 'normal01', password: 'normal123456', nickname: '普通用户01', role: 'customer' });
    const m2UserId = await upsertUser(conn, { username: 'merchant02', password: 'merchant123456', nickname: '商家02', role: 'customer' });
    const m3UserId = await upsertUser(conn, { username: 'merchant03', password: 'merchant123456', nickname: '商家03', role: 'customer' });
    const r1Id = await upsertUser(conn, { username: 'rider01', password: 'rider123456', nickname: '骑手01', role: 'customer' });
    const r2Id = await upsertUser(conn, { username: 'rider02', password: 'rider123456', nickname: '骑手02', role: 'customer' });
    const r3Id = await upsertUser(conn, { username: 'rider03', password: 'rider123456', nickname: '骑手03', role: 'customer' });
    await upsertUser(conn, { username: 'cust01', password: 'cust123456', nickname: '顾客01', role: 'customer' });
    await upsertUser(conn, { username: 'cust02', password: 'cust123456', nickname: '顾客02', role: 'customer' });

    // 2. RBAC 角色绑定
    await ensureRole(conn, adminId, 'admin');
    await ensureRole(conn, ownerId, 'super_admin');

    // 3. 基准商家 / 店铺 / 商品
    const m1Id = await ensureMerchant(conn, { id: 1, userId: m1UserId, name: '测试商家', status: 'approved' });
    const m2Id = await ensureMerchant(conn, { userId: m2UserId, name: '隔离测试商家B', status: 'approved' });
    await ensureMerchant(conn, { userId: m3UserId, name: '待审核商家C', status: 'rejected' });

    const shop1Id = await ensureShop(conn, { id: 1, merchantId: m1Id, ownerUserId: m1UserId, name: '测试包子铺', address: '测试路1号' });
    await ensureShop(conn, { id: 2, merchantId: m1Id, ownerUserId: m1UserId, name: '测试奶茶店', address: '测试路2号' });
    const shopBId = await ensureShop(conn, { merchantId: m2Id, ownerUserId: m2UserId, name: '隔离测试店铺B', address: '隔离测试路B' });

    await ensureProduct(conn, { id: 1, shopId: shop1Id, name: '测试鸡腿饭', priceCents: 2000 });
    await ensureProduct(conn, { id: 2, shopId: shop1Id, name: '测试UI商品', priceCents: 990 });
    await ensureProduct(conn, { shopId: shopBId, name: 'B 的商品', priceCents: 1200 });

    // 4. 骑手档案（rider03 初始为 suspended，配合迁移/暂停恢复测试）
    await ensureRiderProfile(conn, m1UserId, 'approved');
    await ensureRiderProfile(conn, normalId, 'approved');
    await ensureRiderProfile(conn, r1Id, 'approved');
    await ensureRiderProfile(conn, r2Id, 'approved');
    await ensureRiderProfile(conn, r3Id, 'suspended');

    // 5. 一条干净的基准历史已完成订单 + 订单明细（供 test-rbac 只读排查与 test-amount-split 历史兼容用例使用）
    const [existingSeedOrders] = await conn.execute(
      "SELECT id FROM orders WHERE order_no = 'MO_SEED_BASELINE_001' LIMIT 1"
    );
    let seedOrderId = existingSeedOrders.length > 0 ? existingSeedOrders[0].id : 0;
    if (!seedOrderId) {
      const [orderRes] = await conn.execute(
        'INSERT INTO orders (order_no, user_id, shop_id, shop_name, total_cents, goods_amount_cents, merchant_income_cents, packaging_fee_cents, platform_fee_cents, fee_rule_version, status, receiver_name, receiver_phone, delivery_address, remark, paid_at, completed_at) ' +
          "VALUES ('MO_SEED_BASELINE_001', 1, ?, '测试包子铺', 2000, 2000, 2000, 0, 0, 'legacy_v0', 'completed', '测试收货人', '13000000001', '测试路1号', '自动化测试基准订单', NOW(), NOW())",
        [shop1Id]
      );
      seedOrderId = orderRes.insertId;
    }
    const [existingSeedItems] = await conn.execute(
      'SELECT id FROM order_items WHERE order_id = ? LIMIT 1',
      [seedOrderId]
    );
    if (existingSeedItems.length === 0) {
      await conn.execute(
        'INSERT INTO order_items (order_id, product_id, product_name, unit_price_cents, quantity, subtotal_cents) VALUES (?, ?, ?, 2000, 1, 2000)',
        [seedOrderId, 1, '测试鸡腿饭']
      );
    }

    console.log('[seed-test-db] 测试基准数据初始化完成');
  } finally {
    await conn.end();
  }
}

main().catch((err) => {
  console.error('[seed-test-db] 失败:', err.message);
  process.exit(1);
});
