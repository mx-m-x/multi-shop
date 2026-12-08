// 商家订单：列表、详情、接单、备餐完成。只认 shops.merchant_id 的归属，不看请求参数。

const { pool } = { pool: require('../db') };
const { requireAuth } = require('../middleware/auth');
const { requireApprovedMerchant } = require('../middleware/merchant');
const { parsePositiveId } = require('../lib/ids');
const { parsePagination, buildPageResult } = require('../lib/pagination');
const {
  changeOrderStatus,
  orderStatusText,
  CANCEL_REASON_MERCHANT_REJECTED
} = require('../services/order-status');
const { normalizeText, countChars } = require('../lib/text');
const { insertAuditLog } = require('../services/audit');
const { findMerchantOrder } = require('../services/ownership');
const { toMerchantFeeDetail } = require('../services/pricing');
const {
  REFUND_REASON_MAX_LENGTH,
  toRefundView,
  findRefundByOrderId,
  createFullRefund,
  requestWechatRefund
} = require('../services/refunds');

const { findPendingByOrder, findLatestByOrder, toAfterSaleView } = require('../services/after-sales');

const MERCHANT_ORDER_SCOPES = {
  processing: ['paid_pending_accept', 'preparing', 'ready_for_pickup'],
  delivering: ['rider_accepted', 'delivering'],
  completed: ['completed'],
  // 第 20 轮新增：已支付后「顾客取消」或「商家拒单」的订单仍要能被商家查到
  cancelled: ['cancelled']
};

function register(app) {
app.get('/api/merchant/orders', requireAuth, requireApprovedMerchant, async (req, res) => {
  const rawScope = req.query.scope;
  const scope = rawScope === undefined || rawScope === '' ? 'processing' : String(rawScope);

  if (!Object.prototype.hasOwnProperty.call(MERCHANT_ORDER_SCOPES, scope)) {
    return res.status(400).json({
      code: 400,
      message: 'scope 只能是 processing / delivering / completed / cancelled',
      data: null
    });
  }

  const paging = parsePagination(req.query);

  if (!paging.ok) {
    return res.status(400).json({ code: 400, message: paging.message, data: null });
  }

  const scopeStatuses = MERCHANT_ORDER_SCOPES[scope];

  try {
    const statusPlaceholders = scopeStatuses.map(() => '?').join(', ');

    const [countRows] = await pool.execute(
      'SELECT COUNT(*) AS total FROM orders o INNER JOIN shops s ON s.id = o.shop_id ' +
        'WHERE s.merchant_id = ? AND o.status IN (' + statusPlaceholders + ')',
      [req.merchant.id, ...scopeStatuses]
    );
    const total = countRows[0].total;

    // 排序固定：已完成按完成时间倒序，其余按创建时间倒序，末位都用 id 兜底，翻页稳定
    const orderBy =
      scope === 'completed'
        ? 'ORDER BY o.completed_at DESC, o.id DESC '
        : 'ORDER BY o.created_at DESC, o.id DESC ';

    const [rows] = await pool.execute(
      'SELECT o.id, o.order_no, o.shop_id, o.shop_name, o.total_cents, o.status, o.cancel_reason, ' +
        'o.created_at, o.paid_at, o.accepted_at, o.ready_at, o.completed_at, ' +
        'COALESCE((SELECT SUM(oi.quantity) FROM order_items oi WHERE oi.order_id = o.id), 0) AS item_count, ' +
        // 退款状态直接带在列表里：商家在「已取消」分组里一眼能看到钱退到哪一步了
        '(SELECT r.status FROM refund_requests r WHERE r.order_id = o.id AND r.refund_type = \'full\' LIMIT 1) AS refund_status, ' +
        '(SELECT r.channel FROM refund_requests r WHERE r.order_id = o.id AND r.refund_type = \'full\' LIMIT 1) AS refund_channel, ' +
        '(SELECT r.refund_no FROM refund_requests r WHERE r.order_id = o.id AND r.refund_type = \'full\' LIMIT 1) AS refund_no, ' +
        '(SELECT r.amount_cents FROM refund_requests r WHERE r.order_id = o.id AND r.refund_type = \'full\' LIMIT 1) AS refund_amount_cents, ' +
        // 待处理的取消申请要在列表上就能看到（商家据此决定先审还是先做）
        '(SELECT a.id FROM after_sales a WHERE a.order_id = o.id AND a.status = \'pending\' LIMIT 1) AS after_sales_pending_id, ' +
        '(SELECT a.status FROM after_sales a WHERE a.order_id = o.id ORDER BY a.id DESC LIMIT 1) AS after_sales_status ' +
        'FROM orders o INNER JOIN shops s ON s.id = o.shop_id ' +
        'WHERE s.merchant_id = ? AND o.status IN (' + statusPlaceholders + ') ' +
        orderBy +
        'LIMIT ' + paging.pageSize + ' OFFSET ' + paging.offset,
      [req.merchant.id, ...scopeStatuses]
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

app.get('/api/merchant/orders/:id', requireAuth, requireApprovedMerchant, async (req, res) => {
  const orderId = parsePositiveId(req.params.id);

  if (orderId === null) {
    return res.status(400).json({ code: 400, message: '订单 id 不合法', data: null });
  }

  try {
    const [rows] = await pool.execute(
      'SELECT o.id, o.order_no, o.user_id, o.shop_id, o.shop_name, o.total_cents, o.status, o.cancel_reason, ' +
        'o.receiver_name, o.receiver_phone, o.delivery_address, o.remark, ' +
        'o.goods_amount_cents, o.packaging_fee_cents, o.delivery_fee_cents, o.discount_cents, ' +
        'o.commission_rate_bp, o.platform_fee_cents, o.merchant_income_cents, ' +
        'o.created_at, o.paid_at, o.accepted_at, o.ready_at ' +
        'FROM orders o INNER JOIN shops s ON s.id = o.shop_id ' +
        'WHERE o.id = ? AND s.merchant_id = ?',
      [orderId, req.merchant.id]
    );

    if (rows.length === 0) {
      return res.status(403).json({ code: 403, message: '订单不存在或无权访问', data: null });
    }

    const [items] = await pool.execute(
      'SELECT id, product_id, product_name, product_image_url, unit_price_cents, quantity, subtotal_cents FROM order_items WHERE order_id = ? ORDER BY id',
      [orderId]
    );

    // 已支付后取消/拒单的订单要能看到退款状态，商家据此判断钱有没有退
    const refundRow = await findRefundByOrderId(pool, orderId);

    // 最近一条取消申请（含已同意/已拒绝）：商家详情页据此显示状态与审核按钮
    const afterSaleRow = await findLatestByOrder(pool, orderId);

    res.json({
      code: 0,
      message: '成功',
      data: {
        order: rows[0],
        items,
        // 商家视角账务：商品金额 + 包装费 − 平台服务费 = 应结。
        // 骑手配送费不进这里（那是平台与骑手之间的事），商家也改不了。
        accounting: toMerchantFeeDetail(rows[0]),
        // 拒单/顾客取消产生的全额退款记录（没有就是 null）
        refund: toRefundView(refundRow),
        // 顾客发起、待商家审核的取消申请（没有就是 null）
        after_sale: toAfterSaleView(afterSaleRow)
      }
    });
  } catch (error) {
    console.error(error);
    res.status(500).json({ code: 500, message: '服务器错误', data: null });
  }
});

app.post('/api/merchant/orders/:id/accept', requireAuth, requireApprovedMerchant, async (req, res) => {
  const orderId = parsePositiveId(req.params.id);

  if (orderId === null) {
    return res.status(400).json({ code: 400, message: '订单 id 不合法', data: null });
  }

  let conn = null;

  try {
    conn = await pool.getConnection();
    await conn.beginTransaction();

    // 锁订单行：与「顾客取消」「商家拒单」共用同一把行锁，且保证订单状态与状态日志同事务落库
    const [rows] = await conn.execute(
      'SELECT o.id, o.status, s.merchant_id FROM orders o INNER JOIN shops s ON s.id = o.shop_id ' +
        'WHERE o.id = ? FOR UPDATE',
      [orderId]
    );

    if (rows.length === 0 || Number(rows[0].merchant_id) !== Number(req.merchant.id)) {
      await conn.rollback();
      return res.status(403).json({ code: 403, message: '订单不存在或无权访问', data: null });
    }

    const order = rows[0];

    if (order.status !== 'paid_pending_accept') {
      await conn.rollback();
      return res.status(400).json({
        code: 400,
        message: '当前订单状态为「' + orderStatusText(order.status) + '」，不能接单',
        data: null
      });
    }

    const changed = await changeOrderStatus(conn, {
      orderId,
      fromStatus: 'paid_pending_accept',
      toStatus: 'preparing',
      touchColumns: ['accepted_at'],
      actorType: 'merchant',
      actorId: req.user.id,
      reason: 'merchant_accept'
    });

    if (!changed.ok) {
      await conn.rollback();
      return res.status(409).json({
        code: 409,
        message: '订单状态已变化，接单失败',
        data: { error_code: 'ORDER_STATE_CHANGED' }
      });
    }

    await conn.commit();

    res.json({
      code: 0,
      message: '接单成功，已开始制作',
      data: { id: orderId, status: 'preparing' }
    });
  } catch (error) {
    if (conn) {
      try {
        await conn.rollback();
      } catch (rollbackError) {
        console.error('商家接单回滚失败：', rollbackError.code || rollbackError.message);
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

app.post('/api/merchant/orders/:id/ready', requireAuth, requireApprovedMerchant, async (req, res) => {
  const orderId = parsePositiveId(req.params.id);

  if (orderId === null) {
    return res.status(400).json({ code: 400, message: '订单 id 不合法', data: null });
  }

  let conn = null;

  try {
    conn = await pool.getConnection();
    await conn.beginTransaction();

    // 锁订单行：与「顾客申请取消」「商家同意取消」共用同一把锁，
    // 保证「待审核时不能推进」在并发下也成立。
    const [rows] = await conn.execute(
      'SELECT o.id, o.status, s.merchant_id FROM orders o INNER JOIN shops s ON s.id = o.shop_id ' +
        'WHERE o.id = ? FOR UPDATE',
      [orderId]
    );

    if (rows.length === 0 || Number(rows[0].merchant_id) !== Number(req.merchant.id)) {
      await conn.rollback();
      return res.status(403).json({ code: 403, message: '订单不存在或无权访问', data: null });
    }

    const order = rows[0];

    if (order.status !== 'preparing') {
      await conn.rollback();
      return res.status(400).json({
        code: 400,
        message: '当前订单状态为「' + orderStatusText(order.status) + '」，不能标记制作完成',
        data: null
      });
    }

    // 有待审核的取消申请时必须先审核：同意就直接取消，拒绝后才能继续制作流程
    const pendingAfterSale = await findPendingByOrder(conn, orderId, { forUpdate: true });

    if (pendingAfterSale) {
      await conn.rollback();
      return res.status(409).json({
        code: 409,
        message: '顾客已申请取消，请先处理该申请',
        data: {
          error_code: 'AFTER_SALES_PENDING',
          after_sale_id: pendingAfterSale.id,
          after_sale: toAfterSaleView(pendingAfterSale)
        }
      });
    }

    const changed = await changeOrderStatus(conn, {
      orderId,
      fromStatus: 'preparing',
      toStatus: 'ready_for_pickup',
      touchColumns: ['ready_at'],
      actorType: 'merchant',
      actorId: req.user.id,
      reason: 'merchant_ready'
    });

    if (!changed.ok) {
      await conn.rollback();
      return res.status(409).json({
        code: 409,
        message: '订单状态已变化，操作失败',
        data: { error_code: 'ORDER_STATE_CHANGED' }
      });
    }

    await conn.commit();

    res.json({
      code: 0,
      message: '制作完成，等待骑手接单',
      data: { id: orderId, status: 'ready_for_pickup' }
    });
  } catch (error) {
    if (conn) {
      try {
        await conn.rollback();
      } catch (rollbackError) {
        console.error('制作完成回滚失败：', rollbackError.code || rollbackError.message);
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

// 商家拒单：只允许「已支付、还没接单」的订单，理由必填，拒单后生成全额退款记录。
//
// 与「顾客取消」「商家接单」共用同一把订单行锁，并发时只有一方能成功：
//   - 商家先接单（→ preparing），拒单/取消失败；
//   - 拒单先成功（→ cancelled），接单失败。
// 已制作或更后面状态的订单不能走这里，留给售后阶段。
app.post(
  '/api/merchant/orders/:id/reject',
  requireAuth,
  requireApprovedMerchant,
  async (req, res) => {
    const orderId = parsePositiveId(req.params.id);

    if (orderId === null) {
      return res.status(400).json({ code: 400, message: '订单 id 不合法', data: null });
    }

    const body = req.body || {};
    const reasonText = normalizeText(body.reason);

    if (reasonText === '') {
      return res.status(400).json({ code: 400, message: '拒单必须填写理由', data: null });
    }

    if (countChars(reasonText) > REFUND_REASON_MAX_LENGTH) {
      return res.status(400).json({
        code: 400,
        message: '拒单理由不能超过' + REFUND_REASON_MAX_LENGTH + '个字符',
        data: null
      });
    }

    let conn = null;

    try {
      conn = await pool.getConnection();
      await conn.beginTransaction();

      // 锁订单行 + 归属校验一起做：店铺必须属于当前商家
      const [rows] = await conn.execute(
        'SELECT o.id, o.status, o.total_cents, o.rider_id, o.merchant_income_cents, ' +
          'o.platform_fee_cents, o.delivery_fee_cents, o.cancel_reason, s.merchant_id ' +
          'FROM orders o INNER JOIN shops s ON s.id = o.shop_id WHERE o.id = ? FOR UPDATE',
        [orderId]
      );

      if (rows.length === 0 || Number(rows[0].merchant_id) !== Number(req.merchant.id)) {
        await conn.rollback();
        return res.status(403).json({
          code: 403,
          message: '订单不存在或无权访问',
          data: null
        });
      }

      const order = rows[0];

      // 已经取消：幂等。若已存在退款记录就返回它，绝不重复退款
      if (order.status === 'cancelled') {
        const existingRefund = await findRefundByOrderId(conn, orderId);

        if (existingRefund) {
          await conn.commit();

          return res.json({
            code: 0,
            message: '订单已取消（退款记录已存在，未重复退款）',
            data: {
              id: orderId,
              status: 'cancelled',
              already_cancelled: true,
              cancel_reason: order.cancel_reason,
              refund: toRefundView(existingRefund)
            }
          });
        }

        await conn.rollback();
        return res.status(409).json({
          code: 409,
          message: '订单已取消，不能重复操作',
          data: { error_code: 'ORDER_STATE_CHANGED', status: 'cancelled' }
        });
      }

      if (order.status !== 'paid_pending_accept') {
        await conn.rollback();
        return res.status(409).json({
          code: 409,
          message:
            '当前订单状态为「' + orderStatusText(order.status) + '」，不能拒单（本轮只支持接单前拒单）',
          data: { error_code: 'ORDER_NOT_REJECTABLE', status: order.status }
        });
      }

      const changed = await changeOrderStatus(conn, {
        orderId,
        fromStatus: 'paid_pending_accept',
        toStatus: 'cancelled',
        touchColumns: ['cancelled_at'],
        extraSet: [{ column: 'cancel_reason', value: CANCEL_REASON_MERCHANT_REJECTED }],
        actorType: 'merchant',
        actorId: req.user.id,
        reason: CANCEL_REASON_MERCHANT_REJECTED
      });

      if (!changed.ok) {
        await conn.rollback();
        return res.status(409).json({
          code: 409,
          message: '订单状态已变化，拒单失败',
          data: { error_code: 'ORDER_STATE_CHANGED' }
        });
      }

      // 金额只取订单快照，前端传什么都不读
      const refundResult = await createFullRefund(conn, {
        order,
        initiatorType: 'merchant',
        initiatorId: req.user.id,
        reason: reasonText,
        // 渠道统一由 services/refunds.js 决策（wechat / dev_mock / unavailable）
        channel: undefined
      });

      // 拒单是商家侧的敏感操作：写审计日志，只记订单号与店铺归属，不记顾客个人信息
      await insertAuditLog(conn, {
        actorUserId: req.user.id,
        action: 'order:merchant-reject',
        targetType: 'order',
        targetId: orderId,
        reason: reasonText,
        req,
        detail: {
          from_status: 'paid_pending_accept',
          to_status: 'cancelled',
          refund_amount_cents: Number(order.total_cents || 0),
          refund_no: refundResult.refund ? refundResult.refund.refund_no : null
        }
      });

      await conn.commit();

      // 事务提交后再调微信退款：失败不影响已生成的退款记录（记录保持 pending）
      await requestWechatRefund(refundResult.refund, order);

      res.json({
        code: 0,
        message: refundResult.created ? '已拒单，已生成全额退款记录' : '已拒单，退款记录已存在',
        data: {
          id: orderId,
          status: 'cancelled',
          cancel_reason: CANCEL_REASON_MERCHANT_REJECTED,
          refund: toRefundView(refundResult.refund),
          refund_created: refundResult.created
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

      if (error && error.httpStatus) {
        return res.status(error.httpStatus).json({
          code: error.httpStatus,
          message: error.message,
          data: error.errorCode ? { error_code: error.errorCode } : null
        });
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
