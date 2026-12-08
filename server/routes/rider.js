// 骑手自助接口：申请、查状态、任务列表、配送记录、抢单、取餐、送达。
//
// 抢单事务的加锁顺序固定为：订单行 → 骑手资料行 → 实时统计占名额订单。
// 反过来会形成锁环（实测 ER_LOCK_DEADLOCK），改之前先读 middleware/rider.js 的说明。

const { pool } = { pool: require('../db') };
const { requireAuth } = require('../middleware/auth');
const { normalizeText, countChars } = require('../lib/text');
const { parsePositiveId } = require('../lib/ids');
const { sendBadRequest } = require('../lib/errors');
const { parsePagination, buildPageResult } = require('../lib/pagination');
const { changeOrderStatus, orderStatusText } = require('../services/order-status');
const {
  RIDER_ORDER_FIELDS,
  RIDER_ACTIVE_STATUSES,
  RIDER_OCCUPYING_STATUSES,
  DEFAULT_MAX_ACTIVE_ORDERS,
  RIDER_STATUS_PENDING,
  RIDER_STATUS_APPROVED,
  RIDER_STATUS_REJECTED,
  RIDER_STATUS_SUSPENDED,
  RIDER_STATUS_TEXT,
  RIDER_WORKING_STATUSES,
  RIDER_PHONE_PATTERN,
  RIDER_PHONE_MAX_LENGTH,
  RIDER_DISPLAY_NAME_MAX_LENGTH,
  RIDER_PROFILE_FIELDS,
  maskPoolAddress,
  riderQualification,
  toSafeRiderProfile,
  findRiderProfile,
  sendRiderQualificationError,
  requireRiderMember,
  requireApprovedRider
} = require('../middleware/rider');
const { riderAcceptLimiter } = require('../middleware/rate-limiters');
const {
  ISSUE_ORDER_STATUSES,
  RIDER_ACTIVE_ISSUE_HINT,
  issueTypeText,
  issueStatusText
} = require('../services/delivery-issues');
const { findPendingByOrder } = require('../services/after-sales');
const { sendTooManyRequests } = require('../rate-limit');

function register(app) {
app.post('/api/rider/applications', requireAuth, async (req, res) => {
  const body = req.body || {};
  const phone = normalizeText(body.phone);
  const displayName = normalizeText(body.display_name);

  if (phone === '') {
    return sendBadRequest(res, '请填写联系手机号');
  }

  if (phone.length > RIDER_PHONE_MAX_LENGTH || !RIDER_PHONE_PATTERN.test(phone)) {
    return sendBadRequest(res, '手机号格式不正确，请填写 11 位中国大陆手机号');
  }

  if (displayName !== '' && countChars(displayName) > RIDER_DISPLAY_NAME_MAX_LENGTH) {
    return sendBadRequest(
      res,
      '称呼不能超过' + RIDER_DISPLAY_NAME_MAX_LENGTH + '个字符'
    );
  }

  try {
    const existing = await findRiderProfile(req.user.id, pool);

    if (existing && existing.status === RIDER_STATUS_APPROVED) {
      return res.status(409).json({
        code: 409,
        message: '你已经是骑手，无需重复申请',
        data: { error_code: 'RIDER_ALREADY_APPROVED', rider_status: existing.status }
      });
    }

    if (existing && existing.status === RIDER_STATUS_PENDING) {
      // 明确提示，且不产生第二条资料
      return res.status(409).json({
        code: 409,
        message: '申请正在审核中，请等待审核结果',
        data: { error_code: 'RIDER_APPLICATION_PENDING', rider_status: existing.status }
      });
    }

    if (existing && existing.status === RIDER_STATUS_SUSPENDED) {
      // 暂停是管理动作，不能被重新申请绕过
      return res.status(403).json({
        code: 403,
        message: '接单资格已被暂停，不能通过重新申请恢复，请联系管理员',
        data: { error_code: 'RIDER_SUSPENDED', rider_status: existing.status }
      });
    }

    if (existing) {
      // rejected → pending：清掉上一轮的驳回信息与审核痕迹；带状态条件防止并发覆盖非 rejected 状态
      const [updateResult] = await pool.execute(
        "UPDATE rider_profiles SET phone = ?, display_name = ?, status = 'pending', " +
          "reject_reason = '', reviewed_by = NULL, reviewed_at = NULL, applied_at = NOW() " +
          "WHERE user_id = ? AND status = 'rejected'",
        [phone, displayName, req.user.id]
      );

      if (updateResult.affectedRows === 0) {
        return res.status(409).json({
          code: 409,
          message: '骑手申请状态已变化，请刷新后重试',
          data: { error_code: 'RIDER_STATUS_CHANGED' }
        });
      }

      const updated = await findRiderProfile(req.user.id, pool);

      return res.json({
        code: 0,
        message: '已重新提交申请，请等待审核',
        data: toSafeRiderProfile(updated)
      });
    }

    try {
      await pool.execute(
        'INSERT INTO rider_profiles (user_id, status, max_active_orders, phone, display_name, applied_at) ' +
          "VALUES (?, 'pending', ?, ?, ?, NOW())",
        [req.user.id, DEFAULT_MAX_ACTIVE_ORDERS, phone, displayName]
      );
    } catch (error) {
      // 并发重复提交：主键冲突说明另一个请求已经建好了，按 pending 处理
      if (!error || error.code !== 'ER_DUP_ENTRY') {
        throw error;
      }

      const raced = await findRiderProfile(req.user.id, pool);

      return res.status(409).json({
        code: 409,
        message: '申请正在审核中，请等待审核结果',
        data: {
          error_code: 'RIDER_APPLICATION_PENDING',
          rider_status: raced ? raced.status : RIDER_STATUS_PENDING
        }
      });
    }

    const created = await findRiderProfile(req.user.id, pool);

    res.json({
      code: 0,
      message: '申请已提交，请等待审核',
      data: created ? toSafeRiderProfile(created) : null
    });
  } catch (error) {
    console.error(error);
    res.status(500).json({ code: 500, message: '服务器错误', data: null });
  }
});

app.get('/api/rider/me', requireAuth, async (req, res) => {
  try {
    const profile = await findRiderProfile(req.user.id, pool);
    const safe = profile ? toSafeRiderProfile(profile) : null;
    const qualify = profile
      ? riderQualification(profile.status)
      : { can_accept: false, can_finish_existing: false };

    res.json({
      code: 0,
      message: '成功',
      data: {
        applied: !!profile,
        // active 是历史字段，等价于 can_accept，保留避免老调用方崩
        active: qualify.can_accept,
        can_accept: qualify.can_accept,
        can_finish_existing: qualify.can_finish_existing,
        status: profile ? profile.status : null,
        status_text: profile ? RIDER_STATUS_TEXT[profile.status] || '未知状态' : '未申请',
        reject_reason: profile ? profile.reject_reason || '' : '',
        profile: safe
      }
    });
  } catch (error) {
    console.error(error);
    res.status(500).json({ code: 500, message: '服务器错误', data: null });
  }
});

app.post('/api/rider/activate', requireAuth, (req, res) => {
  res.status(403).json({
    code: 403,
    message: '骑手资格需要提交申请并由管理员审核，不能再一键开通',
    data: { error_code: 'RIDER_APPLY_REQUIRED' }
  });
});

app.get('/api/rider/tasks', requireRiderMember, async (req, res) => {
  const riderUserId = req.rider_user_id;
  const canAccept = req.riderProfile.status === RIDER_STATUS_APPROVED;

  try {
    // 公共池：所有待接、且还没被任何骑手接走的订单。
    // 没有接单资格时直接返回空数组，不查库也不给任何可趁之机。
    const available = canAccept
      ? (
          await pool.execute(
            'SELECT ' +
              RIDER_ORDER_FIELDS +
              ' FROM orders o INNER JOIN shops s ON s.id = o.shop_id ' +
              "WHERE o.status = 'ready_for_pickup' AND o.rider_id IS NULL " +
              'ORDER BY o.created_at ASC, o.id ASC LIMIT 200'
          )
        )[0]
      : [];

    // 可接订单池只给楼栋/区域级地址：抢单前不应该看到完整门牌（隐私 + 防蹲点）
    const maskedAvailable = available.map((row) => {
      const item = Object.assign({}, row);

      item.delivery_address = maskPoolAddress(row.delivery_address);

      return item;
    });

    const activePlaceholders = RIDER_ACTIVE_STATUSES.map(() => '?').join(', ');

    // 我的任务：只按 token 对应的骑手查，不看任何请求参数。
    // 顺带 LEFT JOIN 未解决的配送异常：唯一键保证一单最多一条，不会把订单查重复。
    const [mine] = await pool.execute(
      'SELECT ' +
        RIDER_ORDER_FIELDS +
        ', i.id AS issue_id, i.issue_type AS issue_type, i.status AS issue_status' +
        ' FROM orders o INNER JOIN shops s ON s.id = o.shop_id ' +
        'LEFT JOIN delivery_issues i ON i.order_id = o.id ' +
        "AND i.status IN ('open', 'processing') " +
        'WHERE o.rider_id = ? AND o.status IN (' +
        activePlaceholders +
        ') ORDER BY o.created_at DESC, o.id DESC',
      [riderUserId, ...RIDER_ACTIVE_STATUSES]
    );

    // 异常字段单独拆出来，避免和订单字段混在一起被前端误用
    const mineWithIssues = mine.map((row) => {
      const item = Object.assign({}, row);
      const hasIssue = item.issue_id !== null && item.issue_id !== undefined;

      delete item.issue_id;
      delete item.issue_type;
      delete item.issue_status;

      item.issue = hasIssue
        ? {
            id: row.issue_id,
            issue_type: row.issue_type,
            issue_type_text: issueTypeText(row.issue_type),
            status: row.issue_status,
            status_text: issueStatusText(row.issue_status),
            hint: RIDER_ACTIVE_ISSUE_HINT
          }
        : null;
      // 只有「已接单待取餐 / 配送中」才能上报，且已有未解决异常时不再重复上报
      item.can_report_issue =
        ISSUE_ORDER_STATUSES.indexOf(row.status) >= 0 && !item.issue;

      return item;
    });

    // 当前配送单数实时从 orders 统计，不使用任何计数器字段，避免失准
    const occupyingPlaceholders = RIDER_OCCUPYING_STATUSES.map(() => '?').join(', ');

    const [activeRows] = await pool.execute(
      'SELECT COUNT(*) AS n FROM orders WHERE rider_id = ? AND status IN (' +
        occupyingPlaceholders +
        ')',
      [riderUserId, ...RIDER_OCCUPYING_STATUSES]
    );

    res.json({
      code: 0,
      message: '成功',
      data: {
        available: maskedAvailable,
        mine: mineWithIssues,
        rider: {
          active_orders: activeRows[0].n,
          max_active_orders: req.riderProfile.max_active_orders,
          status: req.riderProfile.status,
          status_text: RIDER_STATUS_TEXT[req.riderProfile.status] || '未知状态',
          can_accept: canAccept,
          // suspended 时 true：页面提示「仍可完成手上配送」
          can_finish_existing: RIDER_WORKING_STATUSES.indexOf(req.riderProfile.status) >= 0,
          reject_reason: req.riderProfile.reject_reason || ''
        }
      }
    });
  } catch (error) {
    console.error(error);
    res.status(500).json({ code: 500, message: '服务器错误', data: null });
  }
});

app.get('/api/rider/history', requireRiderMember, async (req, res) => {
  const riderUserId = req.rider_user_id;
  const paging = parsePagination(req.query);

  if (!paging.ok) {
    return res.status(400).json({ code: 400, message: paging.message, data: null });
  }

  try {
    const [countRows] = await pool.execute(
      "SELECT COUNT(*) AS total FROM orders WHERE rider_id = ? AND status = 'completed'",
      [riderUserId]
    );
    const total = countRows[0].total;

    // 排序固定 completed_at DESC, id DESC：同一秒完成的多单也有稳定次序，翻页不重不漏
    const [rows] = await pool.execute(
      'SELECT ' +
        RIDER_ORDER_FIELDS +
        ", o.completed_at FROM orders o INNER JOIN shops s ON s.id = o.shop_id " +
        "WHERE o.rider_id = ? AND o.status = 'completed' " +
        'ORDER BY o.completed_at DESC, o.id DESC LIMIT ' + paging.pageSize + ' OFFSET ' + paging.offset,
      [riderUserId]
    );

    res.json({
      code: 0,
      message: '成功',
      data: buildPageResult(rows, paging.page, paging.pageSize, total)
    });
  } catch (error) {
    console.error(error);
    res.status(500).json({ code: 500, message: '服务器错误', data: null });
  }
});

app.post('/api/rider/orders/:id/accept', requireApprovedRider, async (req, res) => {
  const riderUserId = req.rider_user_id;
  const orderId = parsePositiveId(req.params.id);

  if (orderId === null) {
    return res.status(400).json({ code: 400, message: '订单 id 不合法', data: null });
  }

  // 同一骑手的接单请求频率限制，防脚本恶意连点抢单
  const acceptState = riderAcceptLimiter.hit('rider:' + riderUserId);

  if (!acceptState.allowed) {
    return sendTooManyRequests(res, acceptState, '接单请求过于频繁，请稍后再试');
  }

  let conn;

  try {
    conn = await pool.getConnection();
    await conn.beginTransaction();

    // 加锁顺序是本接口最关键的并发设计，改之前先读：
    //   1) 先锁「订单行」：所有想抢这一单的骑手都在这里排队，只有一个能往下走，
    //      后面的人等到提交后发现状态已变，直接拿到 409，而不是去抢锁。
    //   2) 再锁「自己的骑手资料行」：同一骑手的多个接单请求在这里串行，
    //      管理员的「暂停接单」也锁同一行，所以暂停提交后不可能还抢到新单。
    //   3) 最后实时统计自己的占名额订单。
    // 顺序必须是 订单 → 骑手资料：反过来的话，两个骑手各持自己的资料行再去抢同一单，
    // 会和 FOR UPDATE 的间隙锁形成环，实测会抛 ER_LOCK_DEADLOCK（本轮的并发用例发现的）。
    const [orderRows] = await conn.execute(
      'SELECT id, status, rider_id FROM orders WHERE id = ? FOR UPDATE',
      [orderId]
    );

    if (orderRows.length === 0) {
      await conn.rollback();
      return res.status(404).json({ code: 404, message: '订单不存在', data: null });
    }

    const targetOrder = orderRows[0];

    if (targetOrder.status !== 'ready_for_pickup' || targetOrder.rider_id !== null) {
      await conn.rollback();
      return res.status(409).json({
        code: 409,
        message: '订单已被其他骑手接走或状态已变化，接单失败',
        data: { error_code: 'ORDER_STATE_CHANGED' }
      });
    }

    // 顾客已申请取消、商家还没审核：这一单不能抢。
    // 与「顾客申请」「商家同意」共用同一把订单行锁，所以并发下不会既申请成功又被接走。
    const pendingAfterSale = await findPendingByOrder(conn, orderId, { forUpdate: true });

    if (pendingAfterSale) {
      await conn.rollback();
      return res.status(409).json({
        code: 409,
        message: '顾客已申请取消，该订单暂时不能接单',
        data: { error_code: 'AFTER_SALES_PENDING', status: targetOrder.status }
      });
    }

    // max_active_orders 与 status 都只认库里的值，请求体里传什么都不读
    const [profileRows] = await conn.execute(
      'SELECT user_id, status, max_active_orders FROM rider_profiles WHERE user_id = ? FOR UPDATE',
      [riderUserId]
    );

    if (profileRows.length === 0) {
      await conn.rollback();
      return sendRiderQualificationError(res, null);
    }

    if (profileRows[0].status !== RIDER_STATUS_APPROVED) {
      await conn.rollback();
      return sendRiderQualificationError(res, profileRows[0]);
    }

    const maxActiveOrders = profileRows[0].max_active_orders;

    // 锁定读：拿到的是已提交的最新状态，不受可重复读快照影响
    const occupyingPlaceholders = RIDER_OCCUPYING_STATUSES.map(() => '?').join(', ');

    const [occupyingRows] = await conn.execute(
      'SELECT id FROM orders WHERE rider_id = ? AND status IN (' +
        occupyingPlaceholders +
        ') FOR UPDATE',
      [riderUserId, ...RIDER_OCCUPYING_STATUSES]
    );

    const activeOrders = occupyingRows.length;

    if (activeOrders >= maxActiveOrders) {
      await conn.rollback();
      return res.status(400).json({
        code: 400,
        message: '当前配送任务已达 ' + maxActiveOrders + ' 单上限',
        data: { active_orders: activeOrders, max_active_orders: maxActiveOrders }
      });
    }

    const changed = await changeOrderStatus(conn, {
      orderId,
      fromStatus: 'ready_for_pickup',
      toStatus: 'rider_accepted',
      touchColumns: ['rider_accepted_at'],
      extraSet: [{ column: 'rider_id', value: riderUserId }],
      extraWhere: ['rider_id IS NULL'],
      actorType: 'rider',
      actorId: riderUserId,
      reason: 'rider_accept'
    });

    if (!changed.ok) {
      await conn.rollback();
      return res.status(409).json({
        code: 409,
        message: '订单已被其他骑手接走或状态已变化，接单失败',
        data: { error_code: 'ORDER_STATE_CHANGED' }
      });
    }

    await conn.commit();

    res.json({
      code: 0,
      message: '接单成功',
      data: {
        id: orderId,
        status: 'rider_accepted',
        active_orders: activeOrders + 1,
        max_active_orders: maxActiveOrders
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

    // 死锁兜底：加锁顺序已按「订单 → 骑手资料」排好，正常不该再出现锁环。
    // 万一真出现（例如外部也在改这些行），按「订单状态已变化」回给用户，
    // 让前端刷新重试，而不是抛一个看不懂的 500。
    if (error && (error.code === 'ER_LOCK_DEADLOCK' || error.code === 'ER_LOCK_WAIT_TIMEOUT')) {
      console.error('接单遇到锁冲突：', error.code);
      return res.status(409).json({
        code: 409,
        message: '订单正在被其他请求处理，请刷新后重试',
        data: { error_code: 'ORDER_STATE_CHANGED' }
      });
    }

    console.error(error);
    res.status(500).json({ code: 500, message: '服务器错误', data: null });
  } finally {
    if (conn) {
      conn.release();
    }
  }
});

app.post('/api/rider/orders/:id/pickup', requireRiderMember, async (req, res) => {
  const riderUserId = req.rider_user_id;
  const orderId = parsePositiveId(req.params.id);

  if (orderId === null) {
    return res.status(400).json({ code: 400, message: '订单 id 不合法', data: null });
  }

  let conn;

  try {
    conn = await pool.getConnection();
    await conn.beginTransaction();

    const [rows] = await conn.execute(
      'SELECT id, status, rider_id FROM orders WHERE id = ? AND rider_id = ? FOR UPDATE',
      [orderId, riderUserId]
    );

    if (rows.length === 0) {
      await conn.rollback();
      return res.status(403).json({ code: 403, message: '订单不存在或不属于当前骑手', data: null });
    }

    const order = rows[0];

    if (order.status !== 'rider_accepted') {
      await conn.rollback();
      return res.status(400).json({
        code: 400,
        message: '当前订单状态为「' + orderStatusText(order.status) + '」，不能取餐',
        data: null
      });
    }

    const changed = await changeOrderStatus(conn, {
      orderId,
      fromStatus: 'rider_accepted',
      toStatus: 'delivering',
      touchColumns: ['picked_up_at'],
      extraWhere: ['rider_id = ?'],
      extraWhereParams: [riderUserId],
      actorType: 'rider',
      actorId: riderUserId,
      reason: 'rider_pickup'
    });

    if (!changed.ok) {
      await conn.rollback();
      return res.status(409).json({
        code: 409,
        message: '订单状态已变化，取餐失败',
        data: { error_code: 'ORDER_STATE_CHANGED' }
      });
    }

    await conn.commit();

    res.json({
      code: 0,
      message: '已取餐，开始配送',
      data: { id: orderId, status: 'delivering' }
    });
  } catch (error) {
    if (conn) {
      try {
        await conn.rollback();
      } catch (e) {
        // ignore rollback error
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

app.post('/api/rider/orders/:id/deliver', requireRiderMember, async (req, res) => {
  const riderUserId = req.rider_user_id;
  const orderId = parsePositiveId(req.params.id);

  if (orderId === null) {
    return res.status(400).json({ code: 400, message: '订单 id 不合法', data: null });
  }

  let conn;

  try {
    conn = await pool.getConnection();
    await conn.beginTransaction();

    const [rows] = await conn.execute(
      'SELECT id, status, rider_id FROM orders WHERE id = ? AND rider_id = ? FOR UPDATE',
      [orderId, riderUserId]
    );

    if (rows.length === 0) {
      await conn.rollback();
      return res.status(403).json({ code: 403, message: '订单不存在或不属于当前骑手', data: null });
    }

    const order = rows[0];

    if (order.status !== 'delivering') {
      await conn.rollback();
      return res.status(400).json({
        code: 400,
        message: '当前订单状态为「' + orderStatusText(order.status) + '」，不能确认送达',
        data: null
      });
    }

    const changed = await changeOrderStatus(conn, {
      orderId,
      fromStatus: 'delivering',
      toStatus: 'delivered',
      touchColumns: ['delivered_at'],
      extraWhere: ['rider_id = ?'],
      extraWhereParams: [riderUserId],
      actorType: 'rider',
      actorId: riderUserId,
      reason: 'rider_deliver'
    });

    if (!changed.ok) {
      await conn.rollback();
      return res.status(409).json({
        code: 409,
        message: '订单状态已变化，确认送达失败',
        data: { error_code: 'ORDER_STATE_CHANGED' }
      });
    }

    await conn.commit();

    res.json({
      code: 0,
      message: '已送达，等待顾客确认收货',
      data: { id: orderId, status: 'delivered' }
    });
  } catch (error) {
    if (conn) {
      try {
        await conn.rollback();
      } catch (e) {
        // ignore rollback error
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
