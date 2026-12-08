// 售后申请：顾客发起「取消整单并全额退款」，商家审核（同意 / 拒绝）。
//
// 并发设计（与第 20 轮的取消/拒单/接单保持同一把锁）：
//   - 所有路径都先锁 orders 行（FOR UPDATE），再锁 after_sales 行，
//     顺序固定为「订单 → 售后」，不会形成锁环。
//   - 顾客申请先成功 → 骑手抢单读到 pending → 409；商家点「制作完成」也 409。
//   - 骑手先接单 → 订单变 rider_accepted → 申请读到状态不符 → 409。
//   - 商家同意与骑手抢单并发：两边都抢同一把订单行锁，只有一个能成功，
//     不会出现「订单已取消但骑手还接走了单」。
//
// 边界：本轮不做部分退款、顾客撤回申请、管理员强制同意/强制退款。

const { pool } = { pool: require('../db') };
const { requireAuth } = require('../middleware/auth');
const { requireApprovedMerchant } = require('../middleware/merchant');
const { normalizeText, countChars } = require('../lib/text');
const { parsePositiveId } = require('../lib/ids');
const { sendBadRequest } = require('../lib/errors');
const { parsePagination, buildPageResult } = require('../lib/pagination');
const {
  changeOrderStatus,
  orderStatusText,
  CANCEL_REASON_CUSTOMER_REQUEST_APPROVED
} = require('../services/order-status');
const { insertAuditLog } = require('../services/audit');
const {
  toRefundView,
  findRefundByOrderId,
  createFullRefund,
  requestWechatRefund
} = require('../services/refunds');

const {
  AFTER_SALE_TYPE_CANCEL_FULL,
  AFTER_SALE_STATUS_PENDING,
  AFTER_SALE_STATUS_APPROVED,
  AFTER_SALE_STATUS_REJECTED,
  AFTER_SALE_STATUS_VALUES,
  AFTER_SALE_STATUS_TEXT,
  AFTER_SALE_BLOCKED_MESSAGE,
  AFTER_SALE_REASON_MAX_LENGTH,
  AFTER_SALE_NOTE_MAX_LENGTH,
  isValidType,
  isApplicableOrderStatus,
  findPendingByOrder,
  findById,
  findLatestByOrder,
  toAfterSaleView
} = require('../services/after-sales');

function blockedResponse(res, orderStatus) {
  return res.status(409).json({
    code: 409,
    message: AFTER_SALE_BLOCKED_MESSAGE[orderStatus] || '当前订单状态不能申请取消，请联系平台',
    data: { error_code: 'AFTER_SALES_NOT_APPLICABLE', status: orderStatus }
  });
}

function register(app) {
  // ---------- 顾客：发起取消申请 ----------
  app.post('/api/orders/:id/after-sales', requireAuth, async (req, res) => {
    const orderId = parsePositiveId(req.params.id);
    const userId = req.user.id;

    if (orderId === null) {
      return sendBadRequest(res, '订单 id 不合法');
    }

    const body = req.body || {};
    // 类型本轮固定为 cancel_full；前端传别的直接拒，不接受自定义类型
    const rawType = normalizeText(body.type);
    const type = rawType === '' ? AFTER_SALE_TYPE_CANCEL_FULL : rawType;
    const reason = normalizeText(body.reason);

    if (!isValidType(type)) {
      return sendBadRequest(res, '售后类型不合法，本轮只支持 ' + AFTER_SALE_TYPE_CANCEL_FULL);
    }

    if (reason === '') {
      return sendBadRequest(res, '申请取消必须填写原因');
    }

    if (countChars(reason) > AFTER_SALE_REASON_MAX_LENGTH) {
      return sendBadRequest(res, '申请原因不能超过 ' + AFTER_SALE_REASON_MAX_LENGTH + ' 个字符');
    }

    let conn = null;

    try {
      conn = await pool.getConnection();
      await conn.beginTransaction();

      // 先锁订单行：与商家接单 / 商家同意 / 骑手抢单共用同一把锁
      const [orderRows] = await conn.execute(
        'SELECT id, user_id, status, total_cents, rider_id FROM orders WHERE id = ? FOR UPDATE',
        [orderId]
      );

      if (orderRows.length === 0 || Number(orderRows[0].user_id) !== Number(userId)) {
        await conn.rollback();
        return res.status(403).json({ code: 403, message: '订单不存在或无权访问', data: null });
      }

      const order = orderRows[0];

      if (!isApplicableOrderStatus(order.status)) {
        await conn.rollback();
        return blockedResponse(res, order.status);
      }

      const existing = await findPendingByOrder(conn, orderId, { forUpdate: true });

      if (existing) {
        await conn.rollback();
        // 重复申请：明确告知「已有一条待审核」，不产生第二条记录
        return res.status(409).json({
          code: 409,
          message: '该订单已有待审核的取消申请，请等待商家处理',
          data: {
            error_code: 'AFTER_SALES_PENDING',
            status: existing.status,
            after_sale: toAfterSaleView(existing)
          }
        });
      }

      let insertId = 0;

      try {
        const [result] = await conn.execute(
          'INSERT INTO after_sales (order_id, type, status, reason, requested_by, created_at) ' +
            "VALUES (?, ?, 'pending', ?, ?, NOW())",
          [orderId, type, reason, userId]
        );
        insertId = result.insertId;
      } catch (error) {
        // 并发下另一请求刚插了 pending：唯一键挡住，按「已有待审核」返回
        if (error && error.code === 'ER_DUP_ENTRY') {
          const raced = await findPendingByOrder(conn, orderId);

          await conn.rollback();

          if (raced) {
            return res.status(409).json({
              code: 409,
              message: '该订单已有待审核的取消申请，请等待商家处理',
              data: {
                error_code: 'AFTER_SALES_PENDING',
                status: raced.status,
                after_sale: toAfterSaleView(raced)
              }
            });
          }
        }

        throw error;
      }

      const created = await findById(conn, insertId);

      await conn.commit();

      res.json({
        code: 0,
        message: '取消申请已提交，等待商家审核',
        data: { after_sale: toAfterSaleView(created) }
      });
    } catch (error) {
      if (conn) {
        try {
          await conn.rollback();
        } catch (rollbackError) {
          console.error('取消申请回滚失败：', rollbackError.code || rollbackError.message);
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

  // ---------- 顾客：查看自己订单的取消申请记录 ----------
  app.get('/api/orders/:id/after-sales', requireAuth, async (req, res) => {
    const orderId = parsePositiveId(req.params.id);

    if (orderId === null) {
      return sendBadRequest(res, '订单 id 不合法');
    }

    try {
      const [orderRows] = await pool.execute('SELECT id, user_id FROM orders WHERE id = ?', [orderId]);

      if (orderRows.length === 0 || Number(orderRows[0].user_id) !== Number(req.user.id)) {
        return res.status(403).json({ code: 403, message: '订单不存在或无权访问', data: null });
      }

      const [rows] = await pool.execute(
        'SELECT id, order_id, type, status, reason, merchant_note, requested_by, reviewed_by, refund_id, ' +
          'created_at, reviewed_at, updated_at FROM after_sales WHERE order_id = ? ORDER BY id DESC',
        [orderId]
      );

      res.json({
        code: 0,
        message: '成功',
        data: { list: rows.map((row) => toAfterSaleView(row)) }
      });
    } catch (error) {
      console.error(error);
      res.status(500).json({ code: 500, message: '服务器错误', data: null });
    }
  });

  // ---------- 商家：待处理取消申请列表 ----------
  app.get('/api/merchant/after-sales', requireAuth, requireApprovedMerchant, async (req, res) => {
    const paging = parsePagination(req.query);

    if (!paging.ok) {
      return sendBadRequest(res, paging.message);
    }

    const status = normalizeText(req.query && req.query.status) || 'pending';

    if (status !== 'all' && AFTER_SALE_STATUS_VALUES.indexOf(status) === -1) {
      return sendBadRequest(res, 'status 不合法，可选值：' + AFTER_SALE_STATUS_VALUES.join('、') + '、all');
    }

    const where = ['s.merchant_id = ?'];
    const params = [req.merchant.id];

    if (status !== 'all') {
      where.push('a.status = ?');
      params.push(status);
    }

    const whereSql = ' WHERE ' + where.join(' AND ');

    try {
      const [countRows] = await pool.execute(
        'SELECT COUNT(*) AS total FROM after_sales a ' +
          'INNER JOIN orders o ON o.id = a.order_id ' +
          'INNER JOIN shops s ON s.id = o.shop_id' + whereSql,
        params
      );
      const total = Number(countRows[0].total) || 0;

      const [rows] = await pool.execute(
        'SELECT a.id, a.order_id, a.type, a.status, a.reason, a.merchant_note, a.created_at, a.reviewed_at, ' +
          'o.order_no, o.shop_name, o.status AS order_status, o.total_cents ' +
          'FROM after_sales a ' +
          'INNER JOIN orders o ON o.id = a.order_id ' +
          'INNER JOIN shops s ON s.id = o.shop_id' + whereSql +
          ' ORDER BY a.created_at DESC, a.id DESC LIMIT ' + paging.pageSize + ' OFFSET ' + paging.offset,
        params
      );

      const list = rows.map((row) =>
        Object.assign({}, toAfterSaleView(row), {
          order_no: row.order_no || '',
          shop_name: row.shop_name || '',
          order_status: row.order_status || '',
          order_status_text: row.order_status ? orderStatusText(row.order_status) : '',
          total_cents: Number(row.total_cents || 0),
          status_text: AFTER_SALE_STATUS_TEXT[row.status] || row.status
        })
      );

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

  // ---------- 商家：同意取消（订单取消 + 全额退款） ----------
  app.post(
    '/api/merchant/after-sales/:id/approve',
    requireAuth,
    requireApprovedMerchant,
    async (req, res) => {
      const afterSaleId = parsePositiveId(req.params.id);

      if (afterSaleId === null) {
        return sendBadRequest(res, '申请 id 不合法');
      }

      const body = req.body || {};
      const note = normalizeText(body.merchant_note);

      if (countChars(note) > AFTER_SALE_NOTE_MAX_LENGTH) {
        return sendBadRequest(res, '商家备注不能超过 ' + AFTER_SALE_NOTE_MAX_LENGTH + ' 个字符');
      }

      let conn = null;

      try {
        conn = await pool.getConnection();
        await conn.beginTransaction();

        // 先拿到申请对应的订单 id（不加锁的轻读），再按固定顺序加锁：订单 → 售后
        const current = await findById(conn, afterSaleId);

        if (!current) {
          await conn.rollback();
          return res.status(404).json({ code: 404, message: '取消申请不存在', data: null });
        }

        const [orderRows] = await conn.execute(
          'SELECT o.id, o.user_id, o.status, o.total_cents, o.rider_id, o.merchant_income_cents, ' +
            'o.platform_fee_cents, o.delivery_fee_cents, s.merchant_id ' +
            'FROM orders o INNER JOIN shops s ON s.id = o.shop_id WHERE o.id = ? FOR UPDATE',
          [current.order_id]
        );

        if (orderRows.length === 0 || Number(orderRows[0].merchant_id) !== Number(req.merchant.id)) {
          await conn.rollback();
          return res.status(403).json({ code: 403, message: '申请不存在或无权处理', data: null });
        }

        const order = orderRows[0];
        const locked = await findById(conn, afterSaleId, { forUpdate: true });

        // 已经同意过：幂等返回，绝不重复退款
        if (locked && locked.status === AFTER_SALE_STATUS_APPROVED) {
          const existingRefund = await findRefundByOrderId(conn, order.id);

          await conn.commit();

          return res.json({
            code: 0,
            message: '该申请已同意过（未重复退款）',
            data: {
              after_sale: toAfterSaleView(locked),
              refund: toRefundView(existingRefund),
              already_approved: true
            }
          });
        }

        if (!locked || locked.status !== AFTER_SALE_STATUS_PENDING) {
          await conn.rollback();
          return res.status(409).json({
            code: 409,
            message: '该申请已被拒绝，不能再次同意',
            data: { error_code: 'AFTER_SALES_NOT_PENDING', status: locked ? locked.status : null }
          });
        }

        if (!isApplicableOrderStatus(order.status)) {
          await conn.rollback();
          return res.status(409).json({
            code: 409,
            message: '当前订单状态为「' + orderStatusText(order.status) + '」，不能取消',
            data: { error_code: 'AFTER_SALES_ORDER_STATUS_CHANGED', status: order.status }
          });
        }

        const fromStatus = order.status;

        const changed = await changeOrderStatus(conn, {
          orderId: order.id,
          fromStatus,
          toStatus: 'cancelled',
          touchColumns: ['cancelled_at'],
          extraSet: [{ column: 'cancel_reason', value: CANCEL_REASON_CUSTOMER_REQUEST_APPROVED }],
          actorType: 'merchant',
          actorId: req.user.id,
          reason: CANCEL_REASON_CUSTOMER_REQUEST_APPROVED
        });

        if (!changed.ok) {
          await conn.rollback();
          return res.status(409).json({
            code: 409,
            message: '订单状态已变化，取消失败',
            data: { error_code: 'ORDER_STATE_CHANGED', status: order.status }
          });
        }

        // 金额只取订单快照；同一订单只有一笔全额退款（唯一键兜底）
        const refundResult = await createFullRefund(conn, {
          order,
          initiatorType: 'merchant',
          initiatorId: req.user.id,
          reason: locked.reason || '顾客申请取消，商家同意',
          // 渠道统一由 services/refunds.js 决策（wechat / dev_mock / unavailable）
        channel: undefined
        });

        await conn.execute(
          "UPDATE after_sales SET status = 'approved', merchant_note = ?, reviewed_by = ?, " +
            'reviewed_at = NOW(), refund_id = ? WHERE id = ? AND status = ' + "'pending'",
          [note, req.user.id, refundResult.refundId, afterSaleId]
        );

        // 商家审核是敏感动作：写审计，只记订单号/状态/金额，不记顾客个人信息
        await insertAuditLog(conn, {
          actorUserId: req.user.id,
          action: 'order:after-sale:approve',
          targetType: 'after_sale',
          targetId: afterSaleId,
          reason: note === '' ? null : note,
          req,
          detail: {
            order_id: order.id,
            from_status: fromStatus,
            to_status: 'cancelled',
            refund_amount_cents: Number(order.total_cents || 0),
            refund_no: refundResult.refund ? refundResult.refund.refund_no : null
          }
        });

        await conn.commit();

        // 事务提交后再调微信退款：失败不影响订单取消与退款记录（记录保持 pending）
        await requestWechatRefund(refundResult.refund, order);

        const updated = await findById(pool, afterSaleId);

        res.json({
          code: 0,
          message: refundResult.created ? '已同意取消，已生成全额退款记录' : '已同意取消，退款记录已存在',
          data: {
            order_id: order.id,
            status: 'cancelled',
            cancel_reason: CANCEL_REASON_CUSTOMER_REQUEST_APPROVED,
            after_sale: toAfterSaleView(updated),
            refund: toRefundView(refundResult.refund),
            refund_created: refundResult.created
          }
        });
      } catch (error) {
        if (conn) {
          try {
            await conn.rollback();
          } catch (rollbackError) {
            console.error('同意取消回滚失败：', rollbackError.code || rollbackError.message);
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

  // ---------- 商家：拒绝取消申请（订单不动） ----------
  app.post(
    '/api/merchant/after-sales/:id/reject',
    requireAuth,
    requireApprovedMerchant,
    async (req, res) => {
      const afterSaleId = parsePositiveId(req.params.id);

      if (afterSaleId === null) {
        return sendBadRequest(res, '申请 id 不合法');
      }

      const body = req.body || {};
      const note = normalizeText(body.merchant_note || body.reason);

      if (note === '') {
        return sendBadRequest(res, '拒绝取消必须填写理由');
      }

      if (countChars(note) > AFTER_SALE_NOTE_MAX_LENGTH) {
        return sendBadRequest(res, '拒绝理由不能超过 ' + AFTER_SALE_NOTE_MAX_LENGTH + ' 个字符');
      }

      let conn = null;

      try {
        conn = await pool.getConnection();
        await conn.beginTransaction();

        const current = await findById(conn, afterSaleId);

        if (!current) {
          await conn.rollback();
          return res.status(404).json({ code: 404, message: '取消申请不存在', data: null });
        }

        const [orderRows] = await conn.execute(
          'SELECT o.id, o.status, s.merchant_id FROM orders o INNER JOIN shops s ON s.id = o.shop_id ' +
            'WHERE o.id = ? FOR UPDATE',
          [current.order_id]
        );

        if (orderRows.length === 0 || Number(orderRows[0].merchant_id) !== Number(req.merchant.id)) {
          await conn.rollback();
          return res.status(403).json({ code: 403, message: '申请不存在或无权处理', data: null });
        }

        const locked = await findById(conn, afterSaleId, { forUpdate: true });

        // 已经拒绝过：幂等返回
        if (locked && locked.status === AFTER_SALE_STATUS_REJECTED) {
          await conn.commit();

          return res.json({
            code: 0,
            message: '该申请已拒绝过',
            data: { after_sale: toAfterSaleView(locked), already_rejected: true }
          });
        }

        if (!locked || locked.status !== AFTER_SALE_STATUS_PENDING) {
          await conn.rollback();
          return res.status(409).json({
            code: 409,
            message: '该申请已同意取消，不能再拒绝',
            data: { error_code: 'AFTER_SALES_NOT_PENDING', status: locked ? locked.status : null }
          });
        }

        // 拒绝只动售后记录：订单状态、拒绝后商家可以继续推进、骑手可以正常抢单
        await conn.execute(
          "UPDATE after_sales SET status = 'rejected', merchant_note = ?, reviewed_by = ?, " +
            "reviewed_at = NOW() WHERE id = ? AND status = 'pending'",
          [note, req.user.id, afterSaleId]
        );

        await insertAuditLog(conn, {
          actorUserId: req.user.id,
          action: 'order:after-sale:reject',
          targetType: 'after_sale',
          targetId: afterSaleId,
          reason: note,
          req,
          detail: {
            order_id: current.order_id,
            from_status: 'pending',
            to_status: 'rejected',
            order_status: orderRows[0].status
          }
        });

        await conn.commit();

        const updated = await findById(pool, afterSaleId);

        res.json({
          code: 0,
          message: '已拒绝取消申请，订单继续原流程',
          data: {
            order_id: current.order_id,
            order_status: orderRows[0].status,
            after_sale: toAfterSaleView(updated)
          }
        });
      } catch (error) {
        if (conn) {
          try {
            await conn.rollback();
          } catch (rollbackError) {
            console.error('拒绝取消回滚失败：', rollbackError.code || rollbackError.message);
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
