// 系统所有者接口：概览、用户管理、管理员授予/回收、订单排查、审计日志（全部按权限码）。

const { pool } = { pool: require('../db') };
const { requireAuth } = require('../middleware/auth');
const { requirePermission, USER_STATUS_VALUES, MANAGED_ROLE_CODE, OWNER_ROLE_CODE, countActiveUsersWithRole } = require('../middleware/rbac');
const { normalizeText, countChars, clampText } = require('../lib/text');
const { parsePositiveId } = require('../lib/ids');
const { sendBadRequest } = require('../lib/errors');
const { parsePagination, buildPageResult } = require('../lib/pagination');
const { insertAuditLog, isValidDateTimeText, AUDIT_REASON_MAX_LENGTH } = require('../services/audit');
const { findRefundByOrderId, toRefundView } = require('../services/refunds');
const { toAdminAfterSaleView } = require('../services/after-sales');

async function changeAdminRole(req, res, grant) {
  const targetId = parsePositiveId(req.params.id);

  if (targetId === null) {
    return sendBadRequest(res, '用户 id 不合法');
  }

  const body = req.body || {};
  const reason = normalizeText(body.reason || (req.query && req.query.reason));

  if (countChars(reason) > AUDIT_REASON_MAX_LENGTH) {
    return sendBadRequest(res, '操作原因不能超过 ' + AUDIT_REASON_MAX_LENGTH + ' 个字符');
  }

  let conn = null;

  try {
    conn = await pool.getConnection();
    await conn.beginTransaction();

    const [targetRows] = await conn.execute(
      'SELECT id, username, is_admin FROM users WHERE id = ? FOR UPDATE',
      [targetId]
    );

    if (targetRows.length === 0) {
      await conn.rollback();
      return res.status(404).json({ code: 404, message: '用户不存在', data: null });
    }

    const target = targetRows[0];

    const [existing] = await conn.execute(
      'SELECT 1 FROM user_roles WHERE user_id = ? AND role_code = ? LIMIT 1',
      [targetId, MANAGED_ROLE_CODE]
    );

    const alreadyHasRole = existing.length > 0;

    if (grant) {
      if (alreadyHasRole) {
        await conn.rollback();
        return sendBadRequest(res, '该账号已经是管理员');
      }

      await conn.execute('INSERT INTO user_roles (user_id, role_code) VALUES (?, ?)', [
        targetId,
        MANAGED_ROLE_CODE
      ]);
    } else {
      if (!alreadyHasRole) {
        await conn.rollback();
        return sendBadRequest(res, '该账号不是管理员');
      }

      await conn.execute('DELETE FROM user_roles WHERE user_id = ? AND role_code = ?', [
        targetId,
        MANAGED_ROLE_CODE
      ]);
    }

    // is_admin 只是历史兼容镜像字段，按角色同步一下便于老界面显示；
    // 它不参与任何权限判定（requireAdmin 已经改成查 RBAC 表）。
    await conn.execute('UPDATE users SET is_admin = ? WHERE id = ?', [grant ? 1 : 0, targetId]);

    await insertAuditLog(conn, {
      actorUserId: req.user.id,
      action: grant ? 'admin:grant' : 'admin:revoke',
      targetType: 'user',
      targetId: targetId,
      reason: reason === '' ? null : reason,
      req,
      detail: { role_code: MANAGED_ROLE_CODE, target_username: target.username }
    });

    await conn.commit();

    res.json({
      code: 0,
      message: grant ? '已授予管理员' : '已回收管理员',
      data: { id: targetId, role_code: MANAGED_ROLE_CODE }
    });
  } catch (error) {
    if (conn) {
      try {
        await conn.rollback();
      } catch (rollbackError) {
        console.error(rollbackError);
      }
    }

    console.error(error);
    res.status(500).json({ code: 500, message: '服务器错误', data: null });
  } finally {
    if (conn) {
      conn.release();
    }
  }
}

function register(app) {
app.get('/api/super-admin/overview', requireAuth, requirePermission('system:overview'), async (req, res) => {
  try {
    const [rows] = await pool.execute(
      'SELECT ' +
        '(SELECT COUNT(*) FROM users) AS users, ' +
        '(SELECT COUNT(*) FROM merchants) AS merchants, ' +
        '(SELECT COUNT(*) FROM shops) AS shops, ' +
        '(SELECT COUNT(*) FROM orders) AS orders, ' +
        '(SELECT COUNT(*) FROM orders WHERE status = ?) AS completed_orders, ' +
        '(SELECT COUNT(*) FROM rider_profiles) AS riders',
      ['completed']
    );

    const row = rows[0] || {};

    res.json({
      code: 0,
      message: '成功',
      data: {
        users: Number(row.users || 0),
        merchants: Number(row.merchants || 0),
        shops: Number(row.shops || 0),
        orders: Number(row.orders || 0),
        completed_orders: Number(row.completed_orders || 0),
        riders: Number(row.riders || 0)
      }
    });
  } catch (error) {
    console.error(error);
    res.status(500).json({ code: 500, message: '服务器错误', data: null });
  }
});

app.get('/api/super-admin/users', requireAuth, requirePermission('system:users:read'), async (req, res) => {
  const pagination = parsePagination(req.query || {});

  if (!pagination.ok) {
    return sendBadRequest(res, pagination.message);
  }

  try {
    const [countRows] = await pool.execute('SELECT COUNT(*) AS total FROM users');
    const total = Number(countRows[0] ? countRows[0].total : 0) || 0;

    const [rows] = await pool.execute(
      'SELECT u.id, u.username, u.nickname, u.status, u.created_at, ' +
        'm.status AS merchant_status, rp.status AS rider_status ' +
        'FROM users u ' +
        'LEFT JOIN merchants m ON m.user_id = u.id ' +
        'LEFT JOIN rider_profiles rp ON rp.user_id = u.id ' +
        'ORDER BY u.created_at DESC, u.id DESC ' +
        'LIMIT ' + pagination.pageSize + ' OFFSET ' + pagination.offset
    );

    const ids = rows.map((row) => row.id);
    const rolesByUser = new Map();

    if (ids.length > 0) {
      const placeholders = ids.map(() => '?').join(', ');
      const [roleRows] = await pool.execute(
        'SELECT user_id, role_code FROM user_roles WHERE user_id IN (' + placeholders + ') ORDER BY role_code',
        ids
      );

      for (const row of roleRows) {
        const list = rolesByUser.get(row.user_id) || [];
        list.push(row.role_code);
        rolesByUser.set(row.user_id, list);
      }
    }

    const list = rows.map((row) => ({
      id: row.id,
      username: row.username,
      nickname: row.nickname,
      status: row.status,
      created_at: row.created_at,
      // 商家 / 骑手是「能力」，不是管理角色：这里只给状态，不给资料明细
      merchant_status: row.merchant_status || null,
      rider_status: row.rider_status || null,
      roles: rolesByUser.get(row.id) || []
    }));

    res.json({
      code: 0,
      message: '成功',
      data: buildPageResult(list, pagination.page, pagination.pageSize, total)
    });
  } catch (error) {
    console.error(error);
    res.status(500).json({ code: 500, message: '服务器错误', data: null });
  }
});

app.patch(
  '/api/super-admin/users/:id/status',
  requireAuth,
  requirePermission('system:users:manage'),
  async (req, res) => {
    const targetId = parsePositiveId(req.params.id);

    if (targetId === null) {
      return sendBadRequest(res, '用户 id 不合法');
    }

    const body = req.body || {};
    const status = normalizeText(body.status).toLowerCase();
    const reason = normalizeText(body.reason);

    if (USER_STATUS_VALUES.indexOf(status) === -1) {
      return sendBadRequest(res, 'status 只能是 active 或 disabled');
    }

    if (reason === '') {
      return sendBadRequest(res, '必须填写操作原因');
    }

    if (countChars(reason) > AUDIT_REASON_MAX_LENGTH) {
      return sendBadRequest(res, '操作原因不能超过 ' + AUDIT_REASON_MAX_LENGTH + ' 个字符');
    }

    // 自己禁自己 = 把自己锁在门外，直接拒绝
    if (targetId === req.user.id) {
      return sendBadRequest(res, '不能修改自己的账号状态');
    }

    let conn = null;

    try {
      conn = await pool.getConnection();
      await conn.beginTransaction();

      // 禁用账号前先锁 super_admin 角色行：串行化并发的「禁用系统所有者」请求，
      // 防止两名超管同时互相禁用时各自读到 ownerCount=2 导致系统失去所有超管。
      if (status === 'disabled') {
        await conn.execute('SELECT code FROM roles WHERE code = ? FOR UPDATE', [OWNER_ROLE_CODE]);
      }

      const [targetRows] = await conn.execute(
        'SELECT id, username, status FROM users WHERE id = ? FOR UPDATE',
        [targetId]
      );

      if (targetRows.length === 0) {
        await conn.rollback();
        return res.status(404).json({ code: 404, message: '用户不存在', data: null });
      }

      const target = targetRows[0];

      if (target.status === status) {
        await conn.rollback();
        return sendBadRequest(res, '账号状态未发生变化');
      }

      // 禁止把最后一名系统所有者禁掉，否则没人能再进管理后台
      if (status === 'disabled') {
        const [roleRows] = await conn.execute(
          'SELECT 1 FROM user_roles WHERE user_id = ? AND role_code = ? LIMIT 1',
          [targetId, OWNER_ROLE_CODE]
        );

        if (roleRows.length > 0) {
          const ownerCount = await countActiveUsersWithRole(conn, OWNER_ROLE_CODE);

          if (ownerCount <= 1) {
            await conn.rollback();
            return res
              .status(409)
              .json({ code: 409, message: '不能禁用最后一名系统所有者', data: null });
          }
        }
      }

      await conn.execute('UPDATE users SET status = ? WHERE id = ?', [status, targetId]);

      // 禁用时同步吊销已有 token，避免后续重新启用账号时历史旧 token 复活
      if (status === 'disabled') {
        await conn.execute('DELETE FROM auth_tokens WHERE user_id = ?', [targetId]);
      }

      // 审计只记状态迁移与目标账号 id / 用户名，不记任何凭据
      await insertAuditLog(conn, {
        actorUserId: req.user.id,
        action: 'user:status',
        targetType: 'user',
        targetId: targetId,
        reason,
        req,
        detail: {
          from_status: target.status,
          to_status: status,
          target_username: target.username
        }
      });

      await conn.commit();

      res.json({
        code: 0,
        message: status === 'disabled' ? '已禁用该账号' : '已启用该账号',
        data: { id: targetId, status }
      });
    } catch (error) {
      if (conn) {
        try {
          await conn.rollback();
        } catch (rollbackError) {
          console.error(rollbackError);
        }
      }

      console.error(error);
      res.status(500).json({ code: 500, message: '服务器错误', data: null });
    } finally {
      if (conn) {
        conn.release();
      }
    }
  }
);

app.post(
  '/api/super-admin/users/:id/roles/admin',
  requireAuth,
  requirePermission('system:admins:manage'),
  (req, res) => changeAdminRole(req, res, true)
);

app.delete(
  '/api/super-admin/users/:id/roles/admin',
  requireAuth,
  requirePermission('system:admins:manage'),
  (req, res) => changeAdminRole(req, res, false)
);

app.get(
  '/api/super-admin/orders/:id',
  requireAuth,
  requirePermission('system:orders:read'),
  async (req, res) => {
    const orderId = parsePositiveId(req.params.id);

    if (orderId === null) {
      return sendBadRequest(res, '订单 id 不合法');
    }

    const reason = normalizeText((req.query && req.query.reason) || '');

    let conn = null;

    try {
      conn = await pool.getConnection();
      await conn.beginTransaction();

      // 先写审计：这一步失败就直接回滚，绝不「读到了却没留痕」
      await insertAuditLog(conn, {
        actorUserId: req.user.id,
        action: 'order:read',
        targetType: 'order',
        targetId: orderId,
        reason: reason === '' ? null : reason,
        req,
        // detail 里刻意不放收货人、手机号、地址、openid、token
        detail: { scope: 'all-shops' }
      });

      const [rows] = await conn.execute(
        'SELECT o.id, o.order_no, o.status, o.total_cents, ' +
          'o.goods_amount_cents, o.packaging_fee_cents, o.delivery_fee_cents, o.discount_cents, ' +
          'o.commission_rate_bp, o.platform_fee_cents, o.merchant_income_cents, o.rider_fee_cents, ' +
          'o.fee_rule_version, o.created_at, o.paid_at, o.accepted_at, ' +
          'o.ready_at, o.rider_accepted_at, o.picked_up_at, o.delivered_at, o.completed_at, o.cancelled_at, ' +
          'o.shop_id, o.shop_name, o.remark, o.user_id, u.username AS customer_username, u.nickname AS customer_nickname, ' +
          'o.rider_id, ru.nickname AS rider_nickname, m.id AS merchant_id, m.name AS merchant_name ' +
          'FROM orders o ' +
          'LEFT JOIN users u ON u.id = o.user_id ' +
          'LEFT JOIN merchants m ON m.id = (SELECT s.merchant_id FROM shops s WHERE s.id = o.shop_id LIMIT 1) ' +
          'LEFT JOIN users ru ON ru.id = o.rider_id ' +
          'WHERE o.id = ? LIMIT 1',
        [orderId]
      );

      // 退款记录（接单前取消/拒单、以及接单后骑手接单前的取消申请被同意时产生）
      const refundRow = await findRefundByOrderId(conn, orderId);

      // 取消申请记录：管理端只读排查用，不提供任何强制同意/强制退款入口
      const [afterSaleRows] = await conn.execute(
        'SELECT a.id, a.order_id, a.type, a.status, a.reason, a.merchant_note, a.requested_by, ' +
          'a.reviewed_by, a.refund_id, a.created_at, a.reviewed_at, ' +
          'u1.nickname AS requested_by_name, u2.nickname AS reviewed_by_name ' +
          'FROM after_sales a ' +
          'LEFT JOIN users u1 ON u1.id = a.requested_by ' +
          'LEFT JOIN users u2 ON u2.id = a.reviewed_by ' +
          'WHERE a.order_id = ? ORDER BY a.id DESC',
        [orderId]
      );

      if (rows.length === 0) {
        // 订单不存在也把「有人查过这个 id」记下来：审计先写、后读，
        // 所以这里提交审计再返回 404，而不是把痕迹一起回滚掉。
        await conn.commit();
        return res.status(404).json({ code: 404, message: '订单不存在', data: null });
      }

      const order = rows[0];

      const [itemRows] = await conn.execute(
        'SELECT product_id, product_name, unit_price_cents, quantity, subtotal_cents FROM order_items WHERE order_id = ? ORDER BY id',
        [orderId]
      );

      await conn.commit();

      // 注意：这里刻意不返回 openid、token、收货人手机号与地址等无关身份信息，
      // 排查订单状态与金额不需要它们。
      res.json({
        code: 0,
        message: '成功',
        data: {
          id: order.id,
          order_no: order.order_no,
          status: order.status,
          total_cents: order.total_cents,
          // 完整账务快照（管理员排查用）：仅快照，不代表已支付/已结算/可提现
          // 退款只读展示：管理员只能看，没有强制退款入口
          refund: toRefundView(refundRow),
          // 售后申请（只读）：管理员据此了解顾客有没有申请过取消、商家怎么处理的
          after_sales: afterSaleRows.map((row) =>
            toAdminAfterSaleView(row, {
              requestedByName: row.requested_by_name || '',
              reviewedByName: row.reviewed_by_name || ''
            })
          ),
          fees: {
            goods_amount_cents: order.goods_amount_cents,
            packaging_fee_cents: order.packaging_fee_cents,
            delivery_fee_cents: order.delivery_fee_cents,
            discount_cents: order.discount_cents,
            commission_rate_bp: order.commission_rate_bp,
            platform_fee_cents: order.platform_fee_cents,
            merchant_income_cents: order.merchant_income_cents,
            rider_fee_cents: order.rider_fee_cents,
            fee_rule_version: order.fee_rule_version
          },
          shop_id: order.shop_id,
          shop_name: order.shop_name,
          merchant_id: order.merchant_id,
          merchant_name: order.merchant_name,
          customer: {
            id: order.user_id,
            username: order.customer_username,
            nickname: order.customer_nickname
          },
          rider: order.rider_id
            ? { id: order.rider_id, nickname: order.rider_nickname }
            : null,
          remark: order.remark,
          created_at: order.created_at,
          paid_at: order.paid_at,
          accepted_at: order.accepted_at,
          ready_at: order.ready_at,
          rider_accepted_at: order.rider_accepted_at,
          picked_up_at: order.picked_up_at,
          delivered_at: order.delivered_at,
          completed_at: order.completed_at,
          cancelled_at: order.cancelled_at,
          items: itemRows
        }
      });
    } catch (error) {
      if (conn) {
        try {
          await conn.rollback();
        } catch (rollbackError) {
          console.error(rollbackError);
        }
      }

      console.error(error);
      res.status(500).json({ code: 500, message: '服务器错误', data: null });
    } finally {
      if (conn) {
        conn.release();
      }
    }
  }
);

app.get(
  '/api/super-admin/audit-logs',
  requireAuth,
  requirePermission('system:audit:read'),
  async (req, res) => {
    const query = req.query || {};
    const pagination = parsePagination(query);

    if (!pagination.ok) {
      return sendBadRequest(res, pagination.message);
    }

    const rawActor = query.actor_user_id;
    let actorUserId = null;

    if (rawActor !== undefined && rawActor !== '') {
      actorUserId = parsePositiveId(rawActor);

      if (actorUserId === null) {
        return sendBadRequest(res, 'actor_user_id 不合法');
      }
    }

    const action = normalizeText(query.action);
    const from = normalizeText(query.from);
    const to = normalizeText(query.to);

    if (from !== '' && !isValidDateTimeText(from)) {
      return sendBadRequest(res, 'from 时间格式应为 YYYY-MM-DD 或 YYYY-MM-DD HH:mm:ss');
    }

    if (to !== '' && !isValidDateTimeText(to)) {
      return sendBadRequest(res, 'to 时间格式应为 YYYY-MM-DD 或 YYYY-MM-DD HH:mm:ss');
    }

    const conditions = [];
    const params = [];

    if (actorUserId !== null) {
      conditions.push('actor_user_id = ?');
      params.push(actorUserId);
    }

    if (action !== '') {
      conditions.push('action = ?');
      params.push(action);
    }

    if (from !== '') {
      conditions.push('created_at >= ?');
      params.push(from.replace('T', ' '));
    }

    if (to !== '') {
      conditions.push('created_at <= ?');
      params.push(/^\d{4}-\d{2}-\d{2}$/.test(to) ? to + ' 23:59:59' : to.replace('T', ' '));
    }

    const where = conditions.length > 0 ? ' WHERE ' + conditions.join(' AND ') : '';

    let conn = null;

    try {
      conn = await pool.getConnection();
      await conn.beginTransaction();

      const [countRows] = await conn.execute(
        'SELECT COUNT(*) AS total FROM audit_logs' + where,
        params
      );

      const [rows] = await conn.execute(
        'SELECT id, actor_user_id, action, target_type, target_id, reason, ip, user_agent, detail_json, created_at ' +
          'FROM audit_logs' +
          where +
          ' ORDER BY id DESC LIMIT ' + pagination.pageSize + ' OFFSET ' + pagination.offset,
        params
      );

      const total = Number(countRows[0] ? countRows[0].total : 0) || 0;

      // 查看审计日志本身就是敏感操作，同样留痕（不含任何明细内容）
      await insertAuditLog(conn, {
        actorUserId: req.user.id,
        action: 'audit:read',
        targetType: 'audit_logs',
        targetId: null,
        reason: null,
        req,
        detail: {
          filters: {
            actor_user_id: actorUserId,
            action: action === '' ? null : action,
            from: from === '' ? null : from,
            to: to === '' ? null : to
          },
          returned: rows.length,
          page: pagination.page
        }
      });

      await conn.commit();

      res.json({
        code: 0,
        message: '成功',
        data: buildPageResult(rows, pagination.page, pagination.pageSize, total)
      });
    } catch (error) {
      if (conn) {
        try {
          await conn.rollback();
        } catch (rollbackError) {
          console.error(rollbackError);
        }
      }

      console.error(error);
      res.status(500).json({ code: 500, message: '服务器错误', data: null });
    } finally {
      if (conn) {
        conn.release();
      }
    }
  }
);

}

module.exports = { register };
