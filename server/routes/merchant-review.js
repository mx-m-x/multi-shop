// 商家入驻申请与管理端审核（权限码 merchant:review）。

const { pool } = { pool: require('../db') };
const { requireAuth } = require('../middleware/auth');
const { requireAdmin } = require('../middleware/rbac');
const { normalizeText, countChars } = require('../lib/text');
const { parsePositiveId } = require('../lib/ids');
const { findMerchantByUserId } = require('../middleware/merchant');
const { insertAuditLog } = require('../services/audit');
const { SHOP_SELF_APPLY_ENABLED } = require('../config');

const MERCHANT_NAME_MAX_LENGTH = 50;

const MERCHANT_REJECT_REASON_MAX_LENGTH = 255;

const MERCHANT_APPLICATION_STATUSES = ['pending', 'approved', 'rejected'];

function register(app) {
app.post('/api/merchant-applications', requireAuth, async (req, res) => {
  // 商家自助入驻开关关闭时，一律不受理申请（管理员仍在后台手动开店）
  if (!SHOP_SELF_APPLY_ENABLED) {
    return res.status(403).json({
      code: 'SHOP_APPLY_CLOSED',
      message: '暂未开放商家自助入驻，请联系平台开通',
      data: { error_code: 'SHOP_APPLY_CLOSED' }
    });
  }

  const body = req.body || {};
  const name = normalizeText(body.name);

  if (name === '') {
    return res.status(400).json({ code: 400, message: '商家名称不能为空', data: null });
  }

  if (countChars(name) > MERCHANT_NAME_MAX_LENGTH) {
    return res.status(400).json({
      code: 400,
      message: '商家名称不能超过' + MERCHANT_NAME_MAX_LENGTH + '个字符',
      data: null
    });
  }

  try {
    const existing = await findMerchantByUserId(req.user.id);

    if (existing && existing.status === 'approved') {
      return res.status(409).json({ code: 409, message: '该账号已经是商家，无需重复申请', data: null });
    }

    if (existing && existing.status === 'pending') {
      return res.status(409).json({ code: 409, message: '已有申请正在审核中，请等待审核结果', data: null });
    }

    if (existing) {
      // 被拒后重新申请：回到 pending，清空上一轮的审核信息；带状态条件防并发覆盖
      const [updateResult] = await pool.execute(
        "UPDATE merchants SET name = ?, status = 'pending', reject_reason = '', reviewed_by = NULL, reviewed_at = NULL WHERE id = ? AND status = 'rejected'",
        [name, existing.id]
      );

      if (updateResult.affectedRows === 0) {
        return res.status(409).json({ code: 409, message: '申请状态已变化，请刷新后重试', data: null });
      }

      return res.json({
        code: 0,
        message: '已重新提交申请，请等待审核',
        data: { id: existing.id, name, status: 'pending' }
      });
    }

    let insertId = 0;

    try {
      const [result] = await pool.execute(
        "INSERT INTO merchants (user_id, name, status, reject_reason) VALUES (?, ?, 'pending', '')",
        [req.user.id, name]
      );
      insertId = result.insertId;
    } catch (error) {
      // 并发重复提交：唯一键冲突说明另一个请求已创建申请
      if (error && error.code === 'ER_DUP_ENTRY') {
        return res.status(409).json({ code: 409, message: '已有申请正在审核中，请等待审核结果', data: null });
      }

      throw error;
    }

    res.json({
      code: 0,
      message: '申请已提交，请等待审核',
      data: { id: insertId, name, status: 'pending' }
    });
  } catch (error) {
    console.error(error);
    res.status(500).json({ code: 500, message: '服务器错误', data: null });
  }
});

app.get('/api/merchant-applications/me', requireAuth, async (req, res) => {
  try {
    const merchant = await findMerchantByUserId(req.user.id);

    res.json({
      code: 0,
      message: '成功',
      data: merchant
        ? {
            id: merchant.id,
            name: merchant.name,
            status: merchant.status,
            reject_reason: merchant.reject_reason,
            reviewed_at: merchant.reviewed_at
          }
        : null
    });
  } catch (error) {
    console.error(error);
    res.status(500).json({ code: 500, message: '服务器错误', data: null });
  }
});

app.get('/api/admin/merchant-applications', requireAuth, requireAdmin, async (req, res) => {
  const status = typeof req.query.status === 'string' ? req.query.status.trim() : 'pending';

  if (!MERCHANT_APPLICATION_STATUSES.includes(status)) {
    return res.status(400).json({
      code: 400,
      message: 'status 只能是 pending / approved / rejected',
      data: null
    });
  }

  try {
    const [rows] = await pool.execute(
      'SELECT m.id, m.user_id, m.name, m.status, m.reject_reason, m.reviewed_at, m.created_at, ' +
        'u.username, u.nickname ' +
        'FROM merchants m INNER JOIN users u ON u.id = m.user_id ' +
        'WHERE m.status = ? ORDER BY m.created_at ASC, m.id ASC LIMIT 200',
      [status]
    );

    res.json({ code: 0, message: '成功', data: rows });
  } catch (error) {
    console.error(error);
    res.status(500).json({ code: 500, message: '服务器错误', data: null });
  }
});

app.post('/api/admin/merchant-applications/:id/approve', requireAuth, requireAdmin, async (req, res) => {
  const id = parsePositiveId(req.params.id);

  if (id === null) {
    return res.status(400).json({ code: 400, message: '申请 id 不合法', data: null });
  }

  let conn = null;

  try {
    conn = await pool.getConnection();
    await conn.beginTransaction();

    const [rows] = await conn.execute(
      'SELECT id, user_id, name, status FROM merchants WHERE id = ? FOR UPDATE',
      [id]
    );

    if (rows.length === 0) {
      await conn.rollback();
      return res.status(403).json({ code: 403, message: '申请不存在或无权访问', data: null });
    }

    const current = rows[0];

    if (current.status !== 'pending') {
      await conn.rollback();
      return res.status(400).json({
        code: 400,
        message: '该申请当前状态为 ' + current.status + '，不能重复审核',
        data: null
      });
    }

    const [result] = await conn.execute(
      "UPDATE merchants SET status = 'approved', reject_reason = '', reviewed_by = ?, reviewed_at = NOW() WHERE id = ? AND status = 'pending'",
      [req.user.id, id]
    );

    if (result.affectedRows === 0) {
      await conn.rollback();
      return res.status(400).json({ code: 400, message: '申请状态已变化，审核失败', data: null });
    }

    await insertAuditLog(conn, {
      actorUserId: req.user.id,
      action: 'merchant:approve',
      targetType: 'merchant',
      targetId: id,
      reason: null,
      req,
      detail: {
        user_id: current.user_id,
        merchant_name: current.name,
        from_status: current.status,
        to_status: 'approved'
      }
    });

    await conn.commit();

    res.json({ code: 0, message: '已通过审核', data: { id, status: 'approved' } });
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
});

app.post('/api/admin/merchant-applications/:id/reject', requireAuth, requireAdmin, async (req, res) => {
  const body = req.body || {};
  const id = parsePositiveId(req.params.id);
  const reason = normalizeText(body.reason);

  if (id === null) {
    return res.status(400).json({ code: 400, message: '申请 id 不合法', data: null });
  }

  if (reason === '') {
    return res.status(400).json({ code: 400, message: '驳回原因不能为空', data: null });
  }

  if (countChars(reason) > MERCHANT_REJECT_REASON_MAX_LENGTH) {
    return res.status(400).json({
      code: 400,
      message: '驳回原因不能超过' + MERCHANT_REJECT_REASON_MAX_LENGTH + '个字符',
      data: null
    });
  }

  let conn = null;

  try {
    conn = await pool.getConnection();
    await conn.beginTransaction();

    const [rows] = await conn.execute(
      'SELECT id, user_id, name, status FROM merchants WHERE id = ? FOR UPDATE',
      [id]
    );

    if (rows.length === 0) {
      await conn.rollback();
      return res.status(403).json({ code: 403, message: '申请不存在或无权访问', data: null });
    }

    const current = rows[0];

    if (current.status !== 'pending') {
      await conn.rollback();
      return res.status(400).json({
        code: 400,
        message: '该申请当前状态为 ' + current.status + '，不能重复审核',
        data: null
      });
    }

    const [result] = await conn.execute(
      "UPDATE merchants SET status = 'rejected', reject_reason = ?, reviewed_by = ?, reviewed_at = NOW() WHERE id = ? AND status = 'pending'",
      [reason, req.user.id, id]
    );

    if (result.affectedRows === 0) {
      await conn.rollback();
      return res.status(400).json({ code: 400, message: '申请状态已变化，审核失败', data: null });
    }

    await insertAuditLog(conn, {
      actorUserId: req.user.id,
      action: 'merchant:reject',
      targetType: 'merchant',
      targetId: id,
      reason,
      req,
      detail: {
        user_id: current.user_id,
        merchant_name: current.name,
        from_status: current.status,
        to_status: 'rejected'
      }
    });

    await conn.commit();

    res.json({ code: 0, message: '已驳回申请', data: { id, status: 'rejected', reject_reason: reason } });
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
});

}

module.exports = { register };
