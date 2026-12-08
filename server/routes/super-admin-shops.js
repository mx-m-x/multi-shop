// 系统所有者手动开店 + 按手机号绑定商家（权限码 system:shops:manage）。
//
// 为什么需要：商家自助入驻默认关闭（SHOP_SELF_APPLY_ENABLED=false），
// 线下签好合同的商家由平台手动开店并把账号绑到店铺上。
//
// 边界：
//   1. 只做「建店铺 + 绑一个商家账号」，不涉及订单、金额、支付。
//   2. 已经在平台开过店的商家不能再绑第二个店（一个商家一个店，避免账务对不清）。
//   3. 每次操作写审计日志，只记 shop_id / merchant_id / 手机号脱敏后的尾号。
//   4. 手机号仅用于查找账号，不落进日志、不回显完整值。

const { pool } = { pool: require('../db') };
const { requireAuth } = require('../middleware/auth');
const { requirePermission } = require('../middleware/rbac');
const { normalizeText, countChars } = require('../lib/text');
const { parsePositiveId } = require('../lib/ids');
const { sendBadRequest } = require('../lib/errors');
const { insertAuditLog } = require('../services/audit');
const { validateBusinessHours } = require('../shop-hours');
const {
  parseCentsField,
  parseCommissionRateBp,
  COMMISSION_RATE_BP_MAX
} = require('../services/pricing');
const { maskRiderPhone } = require('../middleware/rider');

const requireShopManager = requirePermission('system:shops:manage');

const SHOP_NAME_MAX_LENGTH = 50;
const SHOP_ADDRESS_MAX_LENGTH = 255;
const SHOP_PHONE_MAX_LENGTH = 30;
const MERCHANT_NAME_MAX_LENGTH = 100;
// 与骑手申请保持一致的手机号规则：11 位中国大陆手机号
const PHONE_PATTERN = /^1[3-9]\d{9}$/;

function maskPhone(phone) {
  return maskRiderPhone(phone);
}

// 按手机号找账号：users.phone 唯一
async function findUserByPhone(executor, phone, options) {
  const suffix = options && options.forUpdate ? ' FOR UPDATE' : '';
  const [rows] = await executor.execute(
    'SELECT id, nickname, username, role FROM users WHERE phone = ? LIMIT 1' + suffix,
    [phone]
  );

  return rows.length > 0 ? rows[0] : null;
}

function register(app) {
  // ---------- 店铺列表（店铺管理页用，只读） ----------
  // 只给系统所有者看：包含绑定商家账号与店铺经营配置，不属于公开信息
  app.get('/api/super-admin/shops', requireAuth, requireShopManager, async (req, res) => {
    try {
      const [rows] = await pool.execute(
        'SELECT s.id, s.name, s.address, s.phone, s.status, s.open_time, s.close_time, ' +
          's.packaging_fee_cents, s.delivery_fee_cents, s.commission_rate_bp, s.rider_fee_cents, ' +
          's.merchant_id, s.created_at, ' +
          'm.name AS merchant_name, m.user_id AS merchant_user_id, m.status AS merchant_status, ' +
          'u.nickname AS merchant_nickname, u.username AS merchant_username, u.phone AS merchant_phone ' +
          'FROM shops s ' +
          'LEFT JOIN merchants m ON m.id = s.merchant_id ' +
          'LEFT JOIN users u ON u.id = m.user_id ' +
          'ORDER BY s.id ASC LIMIT 200'
      );

      const list = rows.map((row) => ({
        id: row.id,
        name: row.name,
        address: row.address || '',
        contact_phone: row.phone || '',
        // online = 手动营业中；offline = 休息中（是否可下单还要看营业时间）
        status: row.status,
        status_text: row.status === 'online' ? '营业中' : '休息中',
        open_time: row.open_time,
        close_time: row.close_time,
        packaging_fee_cents: Number(row.packaging_fee_cents || 0),
        delivery_fee_cents: Number(row.delivery_fee_cents || 0),
        commission_rate_bp: Number(row.commission_rate_bp || 0),
        rider_fee_cents: Number(row.rider_fee_cents || 0),
        merchant_id: row.merchant_id,
        merchant_name: row.merchant_name || '',
        merchant_user_id: row.merchant_user_id,
        merchant_account: row.merchant_nickname || row.merchant_username || '',
        // 列表里手机号一律脱敏：人工核对到尾号就够，不需要完整号码
        merchant_phone_masked: maskPhone(row.merchant_phone || ''),
        merchant_status: row.merchant_status || '',
        created_at: row.created_at
      }));

      res.json({ code: 0, message: '成功', data: { list, total: list.length } });
    } catch (error) {
      console.error(error);
      res.status(500).json({ code: 500, message: '服务器错误', data: null });
    }
  });

  // ---------- 创建店铺 ----------
  // 必填：name、地址；费用项可选（默认 0）。
  // 归属：传 merchant_id（已有商家）或 phone（按手机号找到/创建商家），二选一。
  app.post('/api/super-admin/shops', requireAuth, requireShopManager, async (req, res) => {
    const body = req.body || {};
    const name = normalizeText(body.name);
    const address = normalizeText(body.address);
    const phone = normalizeText(body.phone);
    const contactPhone = normalizeText(body.contact_phone);
    const merchantIdRaw = body.merchant_id;
    const merchantName = normalizeText(body.merchant_name);

    if (name === '') {
      return sendBadRequest(res, '店铺名称不能为空');
    }

    if (countChars(name) > SHOP_NAME_MAX_LENGTH) {
      return sendBadRequest(res, '店铺名称不能超过 ' + SHOP_NAME_MAX_LENGTH + ' 个字符');
    }

    if (countChars(address) > SHOP_ADDRESS_MAX_LENGTH) {
      return sendBadRequest(res, '店铺地址不能超过 ' + SHOP_ADDRESS_MAX_LENGTH + ' 个字符');
    }

    if (countChars(contactPhone) > SHOP_PHONE_MAX_LENGTH) {
      return sendBadRequest(res, '店铺联系电话不能超过 ' + SHOP_PHONE_MAX_LENGTH + ' 个字符');
    }

    const hours = validateBusinessHours(body.open_time, body.close_time);

    if (!hours.ok) {
      return sendBadRequest(res, hours.message);
    }

    const packagingFee = parseCentsField(body.packaging_fee_cents, '包装费');

    if (!packagingFee.ok) {
      return sendBadRequest(res, packagingFee.message);
    }

    const deliveryFee = parseCentsField(body.delivery_fee_cents, '配送费');

    if (!deliveryFee.ok) {
      return sendBadRequest(res, deliveryFee.message);
    }

    const riderFee = parseCentsField(body.rider_fee_cents, '骑手配送费');

    if (!riderFee.ok) {
      return sendBadRequest(res, riderFee.message);
    }

    const commission = parseCommissionRateBp(body.commission_rate_bp);

    if (!commission.ok) {
      return sendBadRequest(res, commission.message);
    }

    if (phone !== '' && !PHONE_PATTERN.test(phone)) {
      return sendBadRequest(res, '手机号格式不正确，请填写 11 位中国大陆手机号');
    }

    const merchantId = merchantIdRaw === undefined || merchantIdRaw === null || merchantIdRaw === ''
      ? null
      : parsePositiveId(merchantIdRaw);

    if (merchantIdRaw !== undefined && merchantIdRaw !== null && merchantIdRaw !== '' && merchantId === null) {
      return sendBadRequest(res, '商家 id 不合法');
    }

    if (!merchantId && phone === '') {
      return sendBadRequest(res, '请提供已有商家 id，或用手机号指定要绑定的账号');
    }

    let conn = null;

    try {
      conn = await pool.getConnection();
      await conn.beginTransaction();

      let merchant = null;

      if (merchantId) {
        const [merchantRows] = await conn.execute(
          'SELECT id, user_id, name, status FROM merchants WHERE id = ? FOR UPDATE',
          [merchantId]
        );

        if (merchantRows.length === 0) {
          await conn.rollback();
          return sendBadRequest(res, '商家不存在');
        }

        merchant = merchantRows[0];

        if (merchant.status !== 'approved') {
          await conn.rollback();
          return sendBadRequest(res, '该商家还未通过审核，不能开店');
        }
      } else {
        // 按手机号找到账号并加锁，避免并发为同一新用户重复建 merchants 行触发 ER_DUP_ENTRY
        const user = await findUserByPhone(conn, phone, { forUpdate: true });

        if (!user) {
          await conn.rollback();
          return res.status(404).json({
            code: 404,
            message: '未找到该手机号对应的账号，请让商家先注册小程序账号',
            data: { error_code: 'USER_NOT_FOUND' }
          });
        }

        const bindResult = await prepareMerchantForUser(conn, user, merchantName);

        if (!bindResult.ok) {
          await conn.rollback();
          return res.status(bindResult.httpStatus).json({
            code: bindResult.httpStatus,
            message: bindResult.message,
            data: { error_code: bindResult.errorCode }
          });
        }

        merchant = bindResult.merchant;
      }

      const [result] = await conn.execute(
        'INSERT INTO shops (name, logo_url, address, phone, status, open_time, close_time, ' +
          'packaging_fee_cents, delivery_fee_cents, commission_rate_bp, rider_fee_cents, owner_user_id, merchant_id) ' +
          "VALUES (?, '', ?, ?, 'online', ?, ?, ?, ?, ?, ?, ?, ?)",
        [
          name,
          address,
          contactPhone,
          hours.openTime,
          hours.closeTime,
          packagingFee.value === null ? 0 : packagingFee.value,
          deliveryFee.value === null ? 0 : deliveryFee.value,
          commission.value === null ? 0 : commission.value,
          riderFee.value === null ? 0 : riderFee.value,
          merchant.user_id,
          merchant.id
        ]
      );

      const shopId = result.insertId;

      await insertAuditLog(conn, {
        actorUserId: req.user.id,
        action: 'shop:create',
        targetType: 'shop',
        targetId: shopId,
        reason: null,
        req,
        // 只记关系与金额，不记手机号原文
        detail: {
          merchant_id: merchant.id,
          packaging_fee_cents: packagingFee.value === null ? 0 : packagingFee.value,
          delivery_fee_cents: deliveryFee.value === null ? 0 : deliveryFee.value,
          commission_rate_bp: commission.value === null ? 0 : commission.value,
          rider_fee_cents: riderFee.value === null ? 0 : riderFee.value
        }
      });

      await conn.commit();

      res.json({
        code: 0,
        message: '店铺已创建',
        data: {
          shop_id: shopId,
          merchant_id: merchant.id,
          merchant_user_id: merchant.user_id,
          commission_rate_bp_max: COMMISSION_RATE_BP_MAX
        }
      });
    } catch (error) {
      if (conn) {
        try {
          await conn.rollback();
        } catch (rollbackError) {
          console.error('创建店铺回滚失败：', rollbackError.code || rollbackError.message);
        }
      }

      console.error(error);
      res.status(500).json({ code: 500, message: '服务器错误', data: null });
    } finally {
      if (conn) {
        conn.release();
      }
    }
  });

  // ---------- 按手机号绑定商家到已有店铺 ----------
  app.post('/api/super-admin/shops/:id/bind-merchant', requireAuth, requireShopManager, async (req, res) => {
    const shopId = parsePositiveId(req.params.id);

    if (shopId === null) {
      return sendBadRequest(res, '店铺 id 不合法');
    }

    const body = req.body || {};
    const phone = normalizeText(body.phone);
    const merchantName = normalizeText(body.merchant_name);

    if (phone === '') {
      return sendBadRequest(res, '请填写要绑定的商家手机号');
    }

    if (!PHONE_PATTERN.test(phone)) {
      return sendBadRequest(res, '手机号格式不正确，请填写 11 位中国大陆手机号');
    }

    let conn = null;

    try {
      conn = await pool.getConnection();
      await conn.beginTransaction();

      const [shopRows] = await conn.execute(
        'SELECT id, name, merchant_id FROM shops WHERE id = ? FOR UPDATE',
        [shopId]
      );

      if (shopRows.length === 0) {
        await conn.rollback();
        return res.status(404).json({ code: 404, message: '店铺不存在', data: null });
      }

      const user = await findUserByPhone(conn, phone, { forUpdate: true });

      if (!user) {
        await conn.rollback();
        return res.status(404).json({
          code: 404,
          message: '未找到该手机号对应的账号，请让商家先注册小程序账号',
          data: { error_code: 'USER_NOT_FOUND' }
        });
      }

      const bindResult = await prepareMerchantForUser(conn, user, merchantName);

      if (!bindResult.ok) {
        await conn.rollback();
        return res.status(bindResult.httpStatus).json({
          code: bindResult.httpStatus,
          message: bindResult.message,
          data: { error_code: bindResult.errorCode }
        });
      }

      // 该商家名下已有别的店铺 → 拒绝（一商家一店）
      const [ownedShops] = await conn.execute(
        'SELECT id FROM shops WHERE merchant_id = ? AND id <> ? LIMIT 1',
        [bindResult.merchant.id, shopId]
      );

      if (ownedShops.length > 0) {
        await conn.rollback();
        return res.status(409).json({
          code: 409,
          message: '该商家已经绑定过其他店铺，不能重复绑定',
          data: { error_code: 'MERCHANT_ALREADY_BOUND', shop_id: ownedShops[0].id }
        });
      }

      await conn.execute('UPDATE shops SET merchant_id = ?, owner_user_id = ? WHERE id = ?', [
        bindResult.merchant.id,
        user.id,
        shopId
      ]);

      await insertAuditLog(conn, {
        actorUserId: req.user.id,
        action: 'shop:bind-merchant',
        targetType: 'shop',
        targetId: shopId,
        reason: null,
        req,
        detail: {
          merchant_id: bindResult.merchant.id,
          merchant_created: bindResult.created,
          user_id: user.id,
          // 只记脱敏手机号尾号，便于人工核对
          phone_masked: maskPhone(phone)
        }
      });

      await conn.commit();

      res.json({
        code: 0,
        message: bindResult.created ? '已创建商家并绑定到该店铺' : '已绑定商家到该店铺',
        data: {
          shop_id: shopId,
          merchant_id: bindResult.merchant.id,
          merchant_user_id: user.id,
          merchant_created: bindResult.created
        }
      });
    } catch (error) {
      if (conn) {
        try {
          await conn.rollback();
        } catch (rollbackError) {
          console.error('绑定商家回滚失败：', rollbackError.code || rollbackError.message);
        }
      }

      console.error(error);
      res.status(500).json({ code: 500, message: '服务器错误', data: null });
    } finally {
      if (conn) {
        conn.release();
      }
    }
  });
}

// 确保该用户有 approved 的商家身份：
//   - 没有任何 merchants 记录 → 直接建一条 approved（管理员代开）
//   - 已 approved → 直接复用（是否允许绑定由调用方按「一商家一店」判断）
//   - pending / rejected → 拒绝：管理员不能绕过审核状态直接改，先走正常审核
async function prepareMerchantForUser(conn, user, merchantName) {
  const [rows] = await conn.execute(
    'SELECT id, user_id, name, status FROM merchants WHERE user_id = ? FOR UPDATE',
    [user.id]
  );

  if (rows.length > 0) {
    const existing = rows[0];

    if (existing.status === 'approved') {
      return { ok: true, merchant: existing, created: false };
    }

    return {
      ok: false,
      httpStatus: 409,
      message:
        existing.status === 'pending'
          ? '该账号的商家申请还在审核中，请先完成审核'
          : '该账号的商家申请已被驳回，请先处理该申请',
      errorCode: 'MERCHANT_STATUS_NOT_APPROVED'
    };
  }

  const finalName = normalizeText(merchantName) || user.nickname || '商家' + user.id;

  if (countChars(finalName) > MERCHANT_NAME_MAX_LENGTH) {
    return {
      ok: false,
      httpStatus: 400,
      message: '商家名称不能超过 ' + MERCHANT_NAME_MAX_LENGTH + ' 个字符',
      errorCode: 'MERCHANT_NAME_TOO_LONG'
    };
  }

  const [result] = await conn.execute(
    "INSERT INTO merchants (user_id, name, status, reject_reason, reviewed_at) VALUES (?, ?, 'approved', '', NOW())",
    [user.id, finalName]
  );

  return {
    ok: true,
    created: true,
    merchant: { id: result.insertId, user_id: user.id, name: finalName, status: 'approved' }
  };
}

module.exports = { register };
