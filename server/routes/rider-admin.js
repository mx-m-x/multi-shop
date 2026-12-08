// 管理员骑手管理：列表、通过、驳回、暂停、恢复（权限码 rider:manage）。
//
// 只改 rider_profiles.status，绝不碰 orders：暂停不会取消也不会改派已有配送。

const { pool } = { pool: require('../db') };
const { requireAuth } = require('../middleware/auth');
const { normalizeText, countChars } = require('../lib/text');
const { parsePositiveId } = require('../lib/ids');
const { parsePagination, buildPageResult } = require('../lib/pagination');
const { businessError, sendBadRequest } = require('../lib/errors');
const { insertAuditLog } = require('../services/audit');
const {
  RIDER_STATUS_PENDING,
  RIDER_STATUS_APPROVED,
  RIDER_STATUS_REJECTED,
  RIDER_STATUS_SUSPENDED,
  RIDER_STATUS_VALUES,
  RIDER_STATUS_TEXT,
  RIDER_REJECT_REASON_MAX_LENGTH,
  maskRiderPhone
} = require('../middleware/rider');
const { requireRiderManager } = require('../middleware/rbac');

const RIDER_ADMIN_STATUS_FILTERS = RIDER_STATUS_VALUES.concat(['all']);

const RIDER_REVIEW_ACTIONS = {
  approve: {
    from: RIDER_STATUS_PENDING,
    to: RIDER_STATUS_APPROVED,
    auditAction: 'rider:approve',
    reasonRequired: false,
    successMessage: '已通过骑手申请'
  },
  reject: {
    from: RIDER_STATUS_PENDING,
    to: RIDER_STATUS_REJECTED,
    auditAction: 'rider:reject',
    reasonRequired: true,
    successMessage: '已驳回骑手申请'
  },
  suspend: {
    from: RIDER_STATUS_APPROVED,
    to: RIDER_STATUS_SUSPENDED,
    auditAction: 'rider:suspend',
    reasonRequired: false,
    successMessage: '已暂停该骑手接单'
  },
  resume: {
    from: RIDER_STATUS_SUSPENDED,
    to: RIDER_STATUS_APPROVED,
    auditAction: 'rider:resume',
    reasonRequired: false,
    successMessage: '已恢复该骑手接单'
  }
};

async function changeRiderStatus(req, res, actionKey) {
  const action = RIDER_REVIEW_ACTIONS[actionKey];
  const targetUserId = parsePositiveId(req.params.id);

  if (targetUserId === null) {
    return sendBadRequest(res, '骑手用户 id 不合法');
  }

  const body = req.body || {};
  const reason = normalizeText(body.reason);

  if (action.reasonRequired && reason === '') {
    return sendBadRequest(res, actionKey === 'reject' ? '驳回必须填写理由' : '必须填写操作理由');
  }

  if (countChars(reason) > RIDER_REJECT_REASON_MAX_LENGTH) {
    return sendBadRequest(
      res,
      '理由不能超过' + RIDER_REJECT_REASON_MAX_LENGTH + '个字符'
    );
  }

  let conn = null;

  try {
    conn = await pool.getConnection();
    await conn.beginTransaction();

    // 锁住这一行：与骑手自己的接单事务同一把锁，
    // 所以「暂停」和「抢单」不会交错执行，暂停提交后不可能还抢到新单。
    const [rows] = await conn.execute(
      'SELECT user_id, status, phone, display_name, reject_reason FROM rider_profiles WHERE user_id = ? FOR UPDATE',
      [targetUserId]
    );

    if (rows.length === 0) {
      await conn.rollback();
      return res.status(404).json({ code: 404, message: '骑手资料不存在', data: null });
    }

    const current = rows[0];

    if (current.status === action.to) {
      await conn.rollback();
      return res.status(409).json({
        code: 409,
        message: '该骑手已是「' + (RIDER_STATUS_TEXT[action.to] || action.to) + '」状态，无需重复操作',
        data: { error_code: 'RIDER_STATUS_UNCHANGED', rider_status: current.status }
      });
    }

    if (current.status !== action.from) {
      await conn.rollback();
      return res.status(409).json({
        code: 409,
        message:
          '该骑手当前状态为「' +
          (RIDER_STATUS_TEXT[current.status] || current.status) +
          '」，不能执行该操作',
        data: { error_code: 'RIDER_STATUS_INVALID', rider_status: current.status }
      });
    }

    // 条件更新再兜一次底：即使有并发，也只有一个请求真正改变状态
    const [result] = await conn.execute(
      'UPDATE rider_profiles SET status = ?, reject_reason = ?, reviewed_by = ?, reviewed_at = NOW() ' +
        'WHERE user_id = ? AND status = ?',
      [
        action.to,
        action.to === RIDER_STATUS_REJECTED ? reason : '',
        req.user.id,
        targetUserId,
        action.from
      ]
    );

    if (result.affectedRows === 0) {
      await conn.rollback();
      return res.status(409).json({
        code: 409,
        message: '骑手状态已变化，操作失败',
        data: { error_code: 'RIDER_STATUS_CHANGED' }
      });
    }

    // 审计只记状态迁移 + 脱敏手机号，不写完整号码，也不写订单信息
    await insertAuditLog(conn, {
      actorUserId: req.user.id,
      action: action.auditAction,
      targetType: 'rider',
      targetId: targetUserId,
      reason,
      req,
      detail: {
        from_status: current.status,
        to_status: action.to,
        rider_phone_masked: maskRiderPhone(current.phone),
        rider_display_name: current.display_name || ''
      }
    });

    await conn.commit();

    res.json({
      code: 0,
      message: action.successMessage,
      data: {
        user_id: targetUserId,
        status: action.to,
        status_text: RIDER_STATUS_TEXT[action.to] || action.to,
        // 驳回时把理由原样回给前端，页面可以直接展示刚写入的说明
        reject_reason: action.to === RIDER_STATUS_REJECTED ? reason : ''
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

function register(app) {
app.get('/api/admin/riders', requireAuth, requireRiderManager, async (req, res) => {
  const status = typeof req.query.status === 'string' ? req.query.status.trim() : RIDER_STATUS_PENDING;

  if (RIDER_ADMIN_STATUS_FILTERS.indexOf(status) === -1) {
    return sendBadRequest(res, 'status 只能是 pending / approved / rejected / suspended / all');
  }

  const paging = parsePagination(req.query);

  if (!paging.ok) {
    return sendBadRequest(res, paging.message);
  }

  try {
    const where = status === 'all' ? '' : 'WHERE rp.status = ? ';
    const whereParams = status === 'all' ? [] : [status];

    const [countRows] = await pool.execute(
      'SELECT COUNT(*) AS total FROM rider_profiles rp ' + where,
      whereParams
    );

    const total = Number(countRows[0].total) || 0;

    // active_orders：该骑手当前占名额的订单数，管理员判断「暂停后还有几单要送」用
    const [rows] = await pool.execute(
      'SELECT rp.user_id, rp.status, rp.max_active_orders, rp.phone, rp.display_name, ' +
        'rp.reject_reason, rp.reviewed_at, rp.applied_at, rp.created_at, ' +
        'u.username, u.nickname, ' +
        '(SELECT COUNT(*) FROM orders o WHERE o.rider_id = rp.user_id ' +
        "AND o.status IN ('rider_accepted', 'delivering')) AS active_orders " +
        'FROM rider_profiles rp LEFT JOIN users u ON u.id = rp.user_id ' +
        where +
        'ORDER BY rp.applied_at ASC, rp.user_id ASC LIMIT ' +
        paging.pageSize +
        ' OFFSET ' +
        paging.offset,
      whereParams
    );

    const list = rows.map((row) => ({
      user_id: row.user_id,
      username: row.username,
      nickname: row.nickname,
      // 管理端只给脱敏手机号
      phone: maskRiderPhone(row.phone),
      display_name: row.display_name || '',
      status: row.status,
      status_text: RIDER_STATUS_TEXT[row.status] || '未知状态',
      reject_reason: row.reject_reason || '',
      max_active_orders: row.max_active_orders,
      active_orders: Number(row.active_orders) || 0,
      applied_at: row.applied_at,
      reviewed_at: row.reviewed_at,
      created_at: row.created_at
    }));

    res.json({
      code: 0,
      message: '成功',
      data: buildPageResult(list, paging.page, paging.pageSize, total)
    });
  } catch (error) {
    console.error(error);
    res.status(500).json({ code: 500, message: '服务器错误', data: null });
  }
});

app.post('/api/admin/riders/:id/approve', requireAuth, requireRiderManager, (req, res) =>
  changeRiderStatus(req, res, 'approve')
);

app.post('/api/admin/riders/:id/reject', requireAuth, requireRiderManager, (req, res) =>
  changeRiderStatus(req, res, 'reject')
);

app.post('/api/admin/riders/:id/suspend', requireAuth, requireRiderManager, (req, res) =>
  changeRiderStatus(req, res, 'suspend')
);

app.post('/api/admin/riders/:id/resume', requireAuth, requireRiderManager, (req, res) =>
  changeRiderStatus(req, res, 'resume')
);

}

module.exports = { register };
