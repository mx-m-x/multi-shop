// 顾客订单：下单、列表、取消、详情、确认收货，以及开发用模拟支付。
//
// 下单在事务内复核店铺营业状态与商品可售状态；所有状态变更都走 services/order-status.js。

const { pool } = { pool: require('../db') };
const { requireAuth } = require('../middleware/auth');
const { requireDevEndpoints } = require('../middleware/dev-gate');
const { normalizeText, countChars } = require('../lib/text');
const { parsePositiveId, parseStrictPositiveInt, buildOrderNo, isValidPhone } = require('../lib/ids');
const { businessError } = require('../lib/errors');
const { PRICE_CENTS_MAX } = require('../lib/limits');
const { parsePagination, buildPageResult } = require('../lib/pagination');
const {
  ORDER_STATUS_PENDING_PAYMENT,
  CANCEL_REASON_CUSTOMER,
  CANCEL_REASON_CUSTOMER_PAID_CANCEL,
  CANCEL_REASON_TEXT,
  ORDER_STATUS_TEXT,
  orderStatusText,
  changeOrderStatus,
  buildStatusTimeline,
  insertOrderStatusLog
} = require('../services/order-status');
const {
  REFUND_CHANNEL_DEV_MOCK,
  REFUND_REASON_MAX_LENGTH,
  toRefundView,
  findRefundByOrderId,
  createFullRefund,
  markRefundSuccess,
  requestWechatRefund
} = require('../services/refunds');
const { evaluateShopAvailability, formatShopHoursText } = require('../shop-hours');
const { createOrderLimiter } = require('../middleware/rate-limiters');
const { sendTooManyRequests } = require('../rate-limit');
const { clientIp } = require('../lib/client-ip');
const {
  ORDER_PAYMENT_TIMEOUT_SECONDS,
  ENABLE_DEV_PAYMENT,
  WECHAT_PAY_ENABLED
} = require('../config');
const wechatPay = require('../services/wechat-pay');
const {
  readShopFeeRules,
  computeOrderAmounts,
  toCustomerFeeDetail
} = require('../services/pricing');
const {
  findActiveIssueByOrder,
  toCustomerIssueNotice
} = require('../services/delivery-issues');
const { findLatestByOrder, toAfterSaleView } = require('../services/after-sales');

const ORDER_ITEMS_MAX = 50;

const RECEIVER_NAME_MAX_LENGTH = 50;

const RECEIVER_PHONE_MAX_LENGTH = 30;

const DELIVERY_ADDRESS_MAX_LENGTH = 255;

const ORDER_REMARK_MAX_LENGTH = 500;

const ORDER_ITEM_QUANTITY_MAX = 999;


// 把待支付订单结算成「已支付、待商家接单」。
// 这是 dev 模拟支付与微信支付共用的唯一结算入口：
//   - 只走 changeOrderStatus（状态机唯一出口），不额外改任何金额字段
//   - extraWhere 里带 user_id 与「未过期」条件，保证原子性
// 返回 { ok:true } 或 { ok:false, httpStatus, message, errorCode }
async function settleOrderPayment(conn, options) {
  const opts = options || {};
  const { orderId, userId, reason, actorType } = opts;

  const [rows] = await conn.execute(
    'SELECT id, user_id, status, (payment_expire_at IS NOT NULL AND payment_expire_at <= NOW()) AS is_expired ' +
      'FROM orders WHERE id = ? AND user_id = ? FOR UPDATE',
    [orderId, userId]
  );

  if (rows.length === 0) {
    return { ok: false, httpStatus: 403, message: '订单不存在或无权访问', errorCode: null };
  }

  const currentStatus = rows[0].status;
  const isExpired = rows[0].is_expired === 1 || rows[0].is_expired === true;

  if (currentStatus === 'cancelled') {
    return {
      ok: false,
      httpStatus: 409,
      message: '订单已取消，无法支付',
      errorCode: 'ORDER_CANCELLED',
      status: 'cancelled'
    };
  }

  if (currentStatus !== ORDER_STATUS_PENDING_PAYMENT) {
    return {
      ok: false,
      httpStatus: 400,
      message: '当前订单状态为「' + orderStatusText(currentStatus) + '」，不能再次支付',
      errorCode: 'ORDER_STATE_INVALID',
      status: currentStatus
    };
  }

  if (isExpired) {
    return {
      ok: false,
      httpStatus: 409,
      message: '订单支付已超时，请重新下单',
      errorCode: 'ORDER_EXPIRED'
    };
  }

  const changed = await changeOrderStatus(conn, {
    orderId,
    fromStatus: ORDER_STATUS_PENDING_PAYMENT,
    toStatus: 'paid_pending_accept',
    touchColumns: ['paid_at'],
    extraWhere: ['user_id = ?', '(payment_expire_at IS NULL OR payment_expire_at > NOW())'],
    extraWhereParams: [userId],
    actorType: actorType || 'customer',
    actorId: userId,
    reason
  });

  if (!changed.ok) {
    const [again] = await conn.execute(
      'SELECT status, (payment_expire_at IS NOT NULL AND payment_expire_at <= NOW()) AS is_expired FROM orders WHERE id = ? LIMIT 1',
      [orderId]
    );
    const latest = again[0] || {};
    const latestExpired = latest.is_expired === 1 || latest.is_expired === true;

    if (latest.status === 'cancelled') {
      return { ok: false, httpStatus: 409, message: '订单已取消，无法支付', errorCode: 'ORDER_CANCELLED' };
    }

    if (latestExpired) {
      return { ok: false, httpStatus: 409, message: '订单支付已超时，请重新下单', errorCode: 'ORDER_EXPIRED' };
    }

    return {
      ok: false,
      httpStatus: 409,
      message: '订单状态已变化，支付失败',
      errorCode: 'ORDER_STATE_CHANGED'
    };
  }

  return { ok: true };
}

function register(app) {
app.post('/api/orders', requireAuth, async (req, res) => {
  const body = req.body || {};

  // 归属只认 token。请求体里即使带了 user_id（历史前端固定传 1）也一律忽略，
  // 绝不能靠请求参数改变订单归属。
  const userId = req.user.id;
  const shopId = parsePositiveId(body.shop_id);

  // 同一用户短时间内的下单频率限制，防重复提交刷单
  const orderState = createOrderLimiter.hit('user:' + userId);

  if (!orderState.allowed) {
    return sendTooManyRequests(res, orderState, '下单过于频繁，请稍后再试');
  }

  if (shopId === null) {
    return res.status(400).json({ code: 400, message: 'shop_id 参数不合法', data: null });
  }

  const receiverName = normalizeText(body.receiver_name);
  const receiverPhone = normalizeText(body.receiver_phone);
  const deliveryAddress = normalizeText(body.delivery_address);
  const remark = normalizeText(body.remark);

  if (receiverName === '') {
    return res.status(400).json({ code: 400, message: '收货人不能为空', data: null });
  }

  if (countChars(receiverName) > RECEIVER_NAME_MAX_LENGTH) {
    return res.status(400).json({ code: 400, message: '收货人不能超过' + RECEIVER_NAME_MAX_LENGTH + '个字符', data: null });
  }

  if (receiverPhone === '') {
    return res.status(400).json({ code: 400, message: '手机号不能为空', data: null });
  }

  if (countChars(receiverPhone) > RECEIVER_PHONE_MAX_LENGTH) {
    return res.status(400).json({ code: 400, message: '手机号不能超过' + RECEIVER_PHONE_MAX_LENGTH + '个字符', data: null });
  }

  if (!isValidPhone(receiverPhone)) {
    return res.status(400).json({ code: 400, message: '手机号格式不正确', data: null });
  }

  if (deliveryAddress === '') {
    return res.status(400).json({ code: 400, message: '配送地址不能为空', data: null });
  }

  if (countChars(deliveryAddress) > DELIVERY_ADDRESS_MAX_LENGTH) {
    return res.status(400).json({ code: 400, message: '配送地址不能超过' + DELIVERY_ADDRESS_MAX_LENGTH + '个字符', data: null });
  }

  if (countChars(remark) > ORDER_REMARK_MAX_LENGTH) {
    return res.status(400).json({ code: 400, message: '备注不能超过' + ORDER_REMARK_MAX_LENGTH + '个字符', data: null });
  }

  if (!Array.isArray(body.items) || body.items.length === 0) {
    return res.status(400).json({ code: 400, message: '订单商品不能为空', data: null });
  }

  if (body.items.length > ORDER_ITEMS_MAX) {
    return res.status(400).json({ code: 400, message: '订单商品种类不能超过' + ORDER_ITEMS_MAX + '种', data: null });
  }

  const items = [];
  const seenProductIds = new Set();

  for (let i = 0; i < body.items.length; i++) {
    const raw = body.items[i] || {};
    const productId = parsePositiveId(raw.product_id);
    // 数量走严格解析：字符串、小数、0、负数一律拒绝
    const quantity = parseStrictPositiveInt(raw.quantity);

    if (productId === null) {
      return res.status(400).json({ code: 400, message: '第 ' + (i + 1) + ' 个商品的 product_id 不合法', data: null });
    }

    if (quantity === null) {
      return res.status(400).json({ code: 400, message: '第 ' + (i + 1) + ' 个商品的数量必须是大于 0 的整数', data: null });
    }

    if (quantity > ORDER_ITEM_QUANTITY_MAX) {
      return res.status(400).json({ code: 400, message: '第 ' + (i + 1) + ' 个商品的数量不能超过 ' + ORDER_ITEM_QUANTITY_MAX, data: null });
    }

    if (seenProductIds.has(productId)) {
      return res.status(400).json({ code: 400, message: '存在重复商品，请合并数量后再下单', data: null });
    }

    seenProductIds.add(productId);
    items.push({ productId, quantity });
  }

  let conn;

  try {
    conn = await pool.getConnection();
    await conn.beginTransaction();

    // 行锁住店铺：创建订单期间店铺状态不会被并发改掉
    const [shopRows] = await conn.execute(
      // 费用规则与营业状态一起在事务内读取：算钱用的是「此刻库里的规则」，
      // 绝不使用前端缓存或请求体里的金额。FOR UPDATE 保证并发改规则时不会读到中间态。
      'SELECT id, name, status, open_time, close_time, packaging_fee_cents, delivery_fee_cents, ' +
        'commission_rate_bp, rider_fee_cents FROM shops WHERE id = ? FOR UPDATE',
      [shopId]
    );

    if (shopRows.length === 0) {
      throw businessError(404, '店铺不存在', 'SHOP_NOT_FOUND');
    }

    const shop = shopRows[0];
    const availability = evaluateShopAvailability(shop, new Date());

    // 统一口径：手动休息 / 不在营业时间内 / 营业时间配置异常 → 都不允许下单
    if (!availability.is_open) {
      throw businessError(409, '店铺当前' + availability.shop_status_text + '，暂时无法下单', 'SHOP_CLOSED');
    }

    const placeholders = items.map(() => '?').join(', ');
    const productIds = items.map((it) => it.productId);

    // 连 is_sold_out 一起查，并加共享锁（按 id 排序防死锁）：避免并发改价/下架/售罄读到中间态
    const [productRows] = await conn.execute(
      'SELECT id, name, price_cents, image_url, status, is_sold_out, shop_id FROM products WHERE id IN (' +
        placeholders +
        ') ORDER BY id FOR SHARE',
      productIds
    );

    const productMap = new Map(productRows.map((p) => [p.id, p]));

    // 逐个复核：属于该店铺 → 仍上架 → 未售罄，任何一项不满足都不建单
    for (const item of items) {
      const product = productMap.get(item.productId);

      if (!product || Number(product.shop_id) !== Number(shopId) || product.status !== 'on_sale') {
        throw businessError(409, '有商品已下架或不属于该店铺，请刷新后重试', 'PRODUCT_OFF_SHELF');
      }

      if (product.is_sold_out === 1 || product.is_sold_out === true) {
        throw businessError(
          409,
          '「' + product.name + '」已售罄，请刷新后重新选择商品',
          'PRODUCT_SOLD_OUT'
        );
      }
    }

    // 金额一律以数据库价格为准，前端传来的任何金额都不采信。
    // 逐行小计仍在这里校验（给出「超出可存储范围」的明确 400），
    // 整体费用拆分与账务快照交给 services/pricing.js 统一计算。
    const lineItems = [];

    for (const it of items) {
      const product = productMap.get(it.productId);
      const subtotalCents = product.price_cents * it.quantity;

      if (!Number.isSafeInteger(subtotalCents) || subtotalCents <= 0 || subtotalCents > PRICE_CENTS_MAX) {
        throw businessError(400, '商品小计金额超出可存储范围');
      }

      lineItems.push({ productId: it.productId, quantity: it.quantity, product, subtotalCents });
    }

    // 统一算钱：商品金额 + 包装费 + 配送费 = 顾客实付；抽佣只看商品金额。
    // 任一校验失败都会抛错，事务回滚，不会留下订单 / 明细 / 状态日志 / 费用快照。
    const feeSnapshot = computeOrderAmounts(
      lineItems.map((line) => ({
        unitPriceCents: line.product.price_cents,
        quantity: line.quantity
      })),
      readShopFeeRules(shop)
    );

    const totalCents = feeSnapshot.payable_cents;

    const orderNo = buildOrderNo();

    // 支付到期时间完全由后端和数据库时间算：前端传什么都不读。
    // 费用快照与订单在同一事务、同一条 INSERT 里落库：要么全有，要么全无。
    const [orderResult] = await conn.execute(
      'INSERT INTO orders (order_no, user_id, shop_id, shop_name, total_cents, ' +
        'goods_amount_cents, packaging_fee_cents, delivery_fee_cents, discount_cents, ' +
        'commission_rate_bp, platform_fee_cents, merchant_income_cents, rider_fee_cents, fee_rule_version, ' +
        'status, payment_expire_at, receiver_name, receiver_phone, delivery_address, remark) ' +
        'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, DATE_ADD(NOW(), INTERVAL ? SECOND), ?, ?, ?, ?)',
      [
        orderNo,
        userId,
        shopId,
        shop.name,
        totalCents,
        feeSnapshot.goods_amount_cents,
        feeSnapshot.packaging_fee_cents,
        feeSnapshot.delivery_fee_cents,
        feeSnapshot.discount_cents,
        feeSnapshot.commission_rate_bp,
        feeSnapshot.platform_fee_cents,
        feeSnapshot.merchant_income_cents,
        feeSnapshot.rider_fee_cents,
        feeSnapshot.fee_rule_version,
        ORDER_STATUS_PENDING_PAYMENT,
        ORDER_PAYMENT_TIMEOUT_SECONDS,
        receiverName,
        receiverPhone,
        deliveryAddress,
        remark
      ]
    );

    const orderId = orderResult.insertId;

    const tuples = [];
    const itemParams = [];

    for (const line of lineItems) {
      tuples.push('(?, ?, ?, ?, ?, ?, ?)');
      itemParams.push(
        orderId,
        line.productId,
        line.product.name,
        line.product.image_url || '',
        line.product.price_cents,
        line.quantity,
        line.subtotalCents
      );
    }

    await conn.execute(
      'INSERT INTO order_items (order_id, product_id, product_name, product_image_url, unit_price_cents, quantity, subtotal_cents) VALUES ' +
        tuples.join(', '),
      itemParams
    );

    // 第一条状态留痕：from_status 为空，actor 就是下单的顾客本人
    await insertOrderStatusLog(conn, {
      orderId,
      fromStatus: null,
      toStatus: ORDER_STATUS_PENDING_PAYMENT,
      actorType: 'customer',
      actorId: userId,
      reason: 'customer_create'
    });

    await conn.commit();

    res.json({
      code: 0,
      message: '下单成功',
      data: {
        id: orderId,
        order_no: orderNo,
        total_cents: totalCents,
        // 费用明细：顾客只会看到商品金额/包装费/配送费/实付，看不到抽佣与商家应结
        fees: {
          goods_amount_cents: feeSnapshot.goods_amount_cents,
          packaging_fee_cents: feeSnapshot.packaging_fee_cents,
          delivery_fee_cents: feeSnapshot.delivery_fee_cents,
          discount_cents: feeSnapshot.discount_cents,
          payable_cents: totalCents
        },
        status: ORDER_STATUS_PENDING_PAYMENT,
        payment_timeout_seconds: ORDER_PAYMENT_TIMEOUT_SECONDS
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
});

app.get('/api/orders', requireAuth, async (req, res) => {
  const paging = parsePagination(req.query);

  if (!paging.ok) {
    return res.status(400).json({ code: 400, message: paging.message, data: null });
  }

  try {
    const [countRows] = await pool.execute(
      'SELECT COUNT(*) AS total FROM orders WHERE user_id = ?',
      [req.user.id]
    );
    const total = countRows[0].total;

    // 排序固定为 created_at DESC, id DESC，保证翻页不重复不遗漏
    const [rows] = await pool.execute(
      'SELECT id, order_no, shop_id, shop_name, total_cents, status, created_at, cancelled_at ' +
        'FROM orders WHERE user_id = ? ORDER BY created_at DESC, id DESC ' +
        'LIMIT ' + paging.pageSize + ' OFFSET ' + paging.offset,
      [req.user.id]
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

app.post('/api/orders/:id/cancel', requireAuth, async (req, res) => {
  const orderId = parsePositiveId(req.params.id);
  const userId = req.user.id;
  const body = req.body || {};
  const reasonText = normalizeText(body.reason).slice(0, REFUND_REASON_MAX_LENGTH);

  if (orderId === null) {
    return res.status(400).json({ code: 400, message: '订单 id 不合法', data: null });
  }

  let conn = null;

  try {
    conn = await pool.getConnection();
    await conn.beginTransaction();

    // 锁订单行：顾客取消、商家接单、商家拒单三者共用同一把行锁，
    // 并发时只有一个能拿到 paid_pending_accept，不会出现「既取消又接单」。
    const [rows] = await conn.execute(
      'SELECT id, user_id, status, total_cents, rider_id, merchant_income_cents, platform_fee_cents, ' +
        'delivery_fee_cents, cancel_reason FROM orders WHERE id = ? FOR UPDATE',
      [orderId]
    );

    if (rows.length === 0 || Number(rows[0].user_id) !== Number(userId)) {
      await conn.rollback();
      return res.status(403).json({ code: 403, message: '订单不存在或无权访问', data: null });
    }

    const order = rows[0];
    const currentStatus = order.status;

    // 已经取消：幂等。已支付取消的场景返回当前结果（含退款记录），不重复退款；
    // 未支付取消（没有退款记录）沿用原来的 400 提示。
    if (currentStatus === 'cancelled') {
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
      return res.status(400).json({
        code: 400,
        message: '订单已取消，不能重复取消',
        data: null
      });
    }

    // 未支付取消：沿用老逻辑，不产生退款记录
    if (currentStatus === ORDER_STATUS_PENDING_PAYMENT) {
      const cancelled = await changeOrderStatus(conn, {
        orderId,
        fromStatus: ORDER_STATUS_PENDING_PAYMENT,
        toStatus: 'cancelled',
        touchColumns: ['cancelled_at'],
        extraSet: [{ column: 'cancel_reason', value: CANCEL_REASON_CUSTOMER }],
        extraWhere: ['user_id = ?'],
        extraWhereParams: [userId],
        actorType: 'customer',
        actorId: userId,
        reason: CANCEL_REASON_CUSTOMER
      });

      if (!cancelled.ok) {
        await conn.rollback();
        return res.status(409).json({
          code: 409,
          message: '订单状态已变化，取消失败',
          data: { error_code: 'ORDER_STATE_CHANGED' }
        });
      }

      await conn.commit();

      return res.json({
        code: 0,
        message: '订单已取消',
        data: {
          id: orderId,
          status: 'cancelled',
          cancel_reason: CANCEL_REASON_CUSTOMER,
          // 未支付取消不产生退款记录，这里显式返回 null，避免前端误解
          refund: null
        }
      });
    }

    // 已支付、商家还没接单：取消并生成全额退款记录
    if (currentStatus === 'paid_pending_accept') {
      const cancelled = await changeOrderStatus(conn, {
        orderId,
        fromStatus: 'paid_pending_accept',
        toStatus: 'cancelled',
        touchColumns: ['cancelled_at'],
        extraSet: [{ column: 'cancel_reason', value: CANCEL_REASON_CUSTOMER_PAID_CANCEL }],
        extraWhere: ['user_id = ?'],
        extraWhereParams: [userId],
        actorType: 'customer',
        actorId: userId,
        reason: CANCEL_REASON_CUSTOMER_PAID_CANCEL
      });

      if (!cancelled.ok) {
        await conn.rollback();
        return res.status(409).json({
          code: 409,
          message: '订单状态已变化，取消失败',
          data: { error_code: 'ORDER_STATE_CHANGED' }
        });
      }

      // 金额只取订单快照，前端传什么都不读
      const refundResult = await createFullRefund(conn, {
        order,
        initiatorType: 'customer',
        initiatorId: userId,
        reason: reasonText === '' ? '顾客在商家接单前取消订单' : reasonText,
        // 渠道由 services/refunds.js 统一决策：微信支付开启 → wechat；
        // 否则开发模拟开关打开 → dev_mock；否则 unavailable
        channel: undefined
      });

      await conn.commit();

      // 事务提交后再调微信退款：失败不影响订单取消与退款记录（记录保持 pending）
      await requestWechatRefund(refundResult.refund, order);

      return res.json({
        code: 0,
        message: refundResult.created
          ? '订单已取消，已生成全额退款记录'
          : '订单已取消，退款记录已存在',
        data: {
          id: orderId,
          status: 'cancelled',
          cancel_reason: CANCEL_REASON_CUSTOMER_PAID_CANCEL,
          refund: toRefundView(refundResult.refund),
          refund_created: refundResult.created
        }
      });
    }

    // 商家已接单及之后的所有状态：本轮不允许从这里取消，留给售后阶段
    await conn.rollback();
    return res.status(409).json({
      code: 409,
      message:
        '当前订单状态为「' + orderStatusText(currentStatus) + '」，商家已接单，不能取消，请联系商家或平台处理',
      data: { error_code: 'ORDER_NOT_CANCELLABLE', status: currentStatus }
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
});

// 开发环境模拟退款：把某笔订单的待处理全额退款推进到 success。
//
// 只用于开发闭环，绝不代表真实资金到账：
//   - 双闸门：requireDevEndpoints（生产模式整组 404）+ 服务内再判 channel；
//   - 幂等：已经是 success 就原样返回，不重复生成退款或反向账务；
//   - 生产环境没有真实退款渠道，这个入口根本不存在，退款记录会停在 pending。
app.post('/api/dev/orders/:id/refund', requireDevEndpoints, requireAuth, async (req, res) => {
  const orderId = parsePositiveId(req.params.id);
  const userId = req.user.id;

  if (orderId === null) {
    return res.status(400).json({ code: 400, message: '订单 id 不合法', data: null });
  }

  let conn = null;

  try {
    conn = await pool.getConnection();
    await conn.beginTransaction();

    // 只允许订单所属顾客操作自己的退款（本轮没有管理员强制退款入口）
    const [orderRows] = await conn.execute(
      'SELECT id, user_id, status FROM orders WHERE id = ? FOR UPDATE',
      [orderId]
    );

    if (orderRows.length === 0 || Number(orderRows[0].user_id) !== Number(userId)) {
      await conn.rollback();
      return res.status(403).json({ code: 403, message: '订单不存在或无权访问', data: null });
    }

    const refundRow = await findRefundByOrderId(conn, orderId);

    if (!refundRow) {
      await conn.rollback();
      return res.status(404).json({
        code: 404,
        message: '该订单没有待处理的退款记录',
        data: { error_code: 'REFUND_NOT_FOUND' }
      });
    }

    const result = await markRefundSuccess(conn, refundRow.id, {
      channel: REFUND_CHANNEL_DEV_MOCK
    });

    await conn.commit();

    res.json({
      code: 0,
      // 措辞刻意点明「模拟」，避免任何地方把它当成真实微信退款
      message: result.changed ? '模拟退款已完成（不会产生真实资金退款）' : '模拟退款此前已完成（幂等）',
      data: {
        order_id: orderId,
        refund: toRefundView(result.refund),
        changed: result.changed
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
});

app.get('/api/orders/:id', requireAuth, async (req, res) => {
  const orderId = parsePositiveId(req.params.id);

  if (orderId === null) {
    return res.status(400).json({ code: 400, message: '订单 id 不合法', data: null });
  }

  try {
    const [orderRows] = await pool.execute(
      'SELECT id, order_no, user_id, shop_id, shop_name, total_cents, status, receiver_name, receiver_phone, delivery_address, remark, ' +
        'goods_amount_cents, packaging_fee_cents, delivery_fee_cents, discount_cents, ' +
        'created_at, paid_at, payment_expire_at, cancelled_at, cancel_reason, completed_at, ' +
        '(payment_expire_at IS NOT NULL AND payment_expire_at <= NOW()) AS is_expired, ' +
        'TIMESTAMPDIFF(SECOND, NOW(), payment_expire_at) AS expire_in_seconds, ' +
        'NOW() AS server_now ' +
        'FROM orders WHERE id = ? AND user_id = ?',
      [orderId, req.user.id]
    );

    if (orderRows.length === 0) {
      return res.status(403).json({ code: 403, message: '订单不存在或无权访问', data: null });
    }

    const [itemRows] = await pool.execute(
      'SELECT id, product_id, product_name, product_image_url, unit_price_cents, quantity, subtotal_cents FROM order_items WHERE order_id = ? ORDER BY id',
      [orderId]
    );

    const [logRows] = await pool.execute(
      'SELECT id, from_status, to_status, actor_type, reason, created_at FROM order_status_logs WHERE order_id = ? ORDER BY id ASC',
      [orderId]
    );

    // 已支付后取消会有全额退款记录；未支付取消没有，这里就是 null
    const refundRow = await findRefundByOrderId(pool, orderId);

    // 配送异常：顾客端只拿到一句通用提示，不下发异常类型、处理备注、
    // 管理员信息或骑手资料；resolved 之后提示自然消失。
    const activeIssue = await findActiveIssueByOrder(pool, orderId);

    // 最近一条取消申请（待商家审核 / 已同意 / 已拒绝）。
    // 注意：这不是订单状态，orders.status 仍然是制作中或待骑手接单。
    const afterSaleRow = await findLatestByOrder(pool, orderId);

    const order = orderRows[0];
    const isExpired = order.is_expired === 1 || order.is_expired === true;
    // 剩余秒数只在「待支付且未过期」时有意义，其它状态一律返回 0
    const remainingSeconds =
      order.status === ORDER_STATUS_PENDING_PAYMENT && !isExpired && order.expire_in_seconds > 0
        ? Number(order.expire_in_seconds)
        : 0;

    delete order.is_expired;
    delete order.expire_in_seconds;

    res.json({
      code: 0,
      message: '成功',
      data: {
        order: Object.assign({}, order, {
          is_expired: isExpired,
          pay_remaining_seconds: remainingSeconds,
          cancel_reason_text: order.cancel_reason ? CANCEL_REASON_TEXT[order.cancel_reason] || null : null
        }),
        // 下单时冻结的费用明细（只给顾客视角的四个字段，不含抽佣与商家应结）
        fees: toCustomerFeeDetail(order),
        // 退款记录（退款状态以这条记录为准，而不是只看 orders.status）。
        // 取消原因的中文文案仍在 order.cancel_reason_text 里，与改动前一致。
        refund: toRefundView(refundRow),
        // 配送异常提示：只有 open / processing 时才有对象，resolved 或无异常为 null。
        // 内容固定为「配送异常，平台正在处理」，不含类型、备注与管理信息。
        delivery_issue: toCustomerIssueNotice(activeIssue),
        // 取消申请：顾客据此看到「审核中」或商家的拒绝理由；同意后订单变成已取消 + 退款卡片
        after_sale: toAfterSaleView(afterSaleRow),
        items: itemRows,
        // 时间线：创建订单 → 支付成功 → 商家接单 → 制作完成 → 骑手接单 → 取餐 → 送达 → 完成 / 取消
        status_timeline: buildStatusTimeline(logRows)
      }
    });
  } catch (error) {
    console.error(error);
    res.status(500).json({ code: 500, message: '服务器错误', data: null });
  }
});

app.post('/api/dev/orders/:id/pay', requireDevEndpoints, requireAuth, async (req, res) => {
  const orderId = parsePositiveId(req.params.id);
  const userId = req.user.id;

  if (orderId === null) {
    return res.status(400).json({ code: 400, message: '订单 id 不合法', data: null });
  }

  let conn = null;

  try {
    conn = await pool.getConnection();
    await conn.beginTransaction();

    const settled = await settleOrderPayment(conn, {
      orderId,
      userId,
      reason: 'dev_payment',
      actorType: 'customer'
    });

    if (!settled.ok) {
      await conn.rollback();
      return res.status(settled.httpStatus).json({
        code: settled.httpStatus,
        message: settled.message,
        data: settled.errorCode ? { error_code: settled.errorCode, status: settled.status } : null
      });
    }

    await conn.commit();

    res.json({
      code: 0,
      message: '模拟支付成功',
      data: { id: orderId, status: 'paid_pending_accept', simulated: true }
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
});

// 顾客发起支付：一个入口两条分支
//   WECHAT_PAY_ENABLED=false → 走开发模拟支付（仍受 ENABLE_DEV_PAYMENT + 生产双闸门约束，生产环境这里 404）
//   WECHAT_PAY_ENABLED=true  → 调微信 JSAPI 下单，返回 wx.requestPayment 需要的 5 个参数
// 两条分支最终都只通过 settleOrderPayment 改订单状态，没有任何旁路。
app.post('/api/orders/:id/pay', requireAuth, async (req, res) => {
  const orderId = parsePositiveId(req.params.id);
  const userId = req.user.id;

  if (orderId === null) {
    return res.status(400).json({ code: 400, message: '订单 id 不合法', data: null });
  }

  // ---------- 分支一：未开启微信支付 → 保持现状（开发模拟） ----------
  if (!WECHAT_PAY_ENABLED) {
    // 生产环境即使误开也拿不到模拟支付：与 /api/dev/* 同一道闸门
    if (!ENABLE_DEV_PAYMENT) {
      return res.status(404).json({ code: 404, message: '接口不存在', data: null });
    }

    let conn = null;

    try {
      conn = await pool.getConnection();
      await conn.beginTransaction();

      const settled = await settleOrderPayment(conn, {
        orderId,
        userId,
        reason: 'dev_payment',
        actorType: 'customer'
      });

      if (!settled.ok) {
        await conn.rollback();
        return res.status(settled.httpStatus).json({
          code: settled.httpStatus,
          message: settled.message,
          data: settled.errorCode ? { error_code: settled.errorCode, status: settled.status } : null
        });
      }

      await conn.commit();

      return res.json({
        code: 0,
        message: '模拟支付成功',
        data: { id: orderId, status: 'paid_pending_accept', mode: 'dev_mock', simulated: true }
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
      return res.status(500).json({ code: 500, message: '服务器错误', data: null });
    } finally {
      if (conn) {
        conn.release();
      }
    }
  }

  // ---------- 分支二：微信支付 ----------
  let conn = null;
  let attemptCreated = false;
  let outTradeNo = '';

  try {
    conn = await pool.getConnection();
    await conn.beginTransaction();

    // 锁订单行：与取消/超时扫描/并发发起支付串行，避免 out_trade_no 序号冲突或给已取消订单下单
    const [rows] = await conn.execute(
      'SELECT o.id, o.order_no, o.status, o.total_cents, o.payment_expire_at, ' +
        '(o.payment_expire_at IS NOT NULL AND o.payment_expire_at <= NOW()) AS is_expired, ' +
        'TIMESTAMPDIFF(SECOND, NOW(), o.payment_expire_at) AS expire_in_seconds, ' +
        'u.wechat_openid ' +
        'FROM orders o INNER JOIN users u ON u.id = o.user_id WHERE o.id = ? AND o.user_id = ? FOR UPDATE',
      [orderId, userId]
    );

    if (rows.length === 0) {
      await conn.rollback();
      return res.status(403).json({ code: 403, message: '订单不存在或无权访问', data: null });
    }

    const order = rows[0];
    const isExpired = order.is_expired === 1 || order.is_expired === true;

    if (order.status === 'cancelled') {
      await conn.rollback();
      return res.status(409).json({
        code: 409,
        message: '订单已取消，无法支付',
        data: { error_code: 'ORDER_CANCELLED', status: 'cancelled' }
      });
    }

    if (order.status !== ORDER_STATUS_PENDING_PAYMENT) {
      await conn.rollback();
      return res.status(400).json({
        code: 400,
        message: '当前订单状态为「' + orderStatusText(order.status) + '」，不能再次支付',
        data: { error_code: 'ORDER_STATE_INVALID', status: order.status }
      });
    }

    if (isExpired) {
      await conn.rollback();
      return res.status(409).json({
        code: 409,
        message: '订单支付已超时，请重新下单',
        data: { error_code: 'ORDER_EXPIRED' }
      });
    }

    if (!order.wechat_openid) {
      await conn.rollback();
      return res.status(400).json({
        code: 400,
        message: '当前账号未绑定微信，无法发起微信支付',
        data: { error_code: 'WECHAT_OPENID_MISSING' }
      });
    }

    // out_trade_no = 订单ID + 支付尝试序号，重复发起支付会换一个新号（在订单行锁内计算，并发不冲突）
    const [seqRows] = await conn.execute(
      'SELECT COUNT(*) AS n FROM payment_attempts WHERE order_id = ?',
      [orderId]
    );
    const seq = Number(seqRows[0] ? seqRows[0].n : 0) + 1;
    outTradeNo = wechatPay.buildOutTradeNo(orderId, seq);

    await conn.execute(
      'INSERT INTO payment_attempts (order_id, out_trade_no, amount_cents, status, channel) ' +
        "VALUES (?, ?, ?, 'created', 'wechat')",
      [orderId, outTradeNo, Number(order.total_cents)]
    );

    await conn.commit();
    conn.release();
    conn = null;
    attemptCreated = true;

    // 微信侧订单过期时间必须早于本地超时取消时间（提前 60 秒；剩余不足 60 秒时也保证严格早于本地过期），
    // 避免「本地刚超时取消、微信那边还能付」的竞态窗口（第 27 轮修复项 2）。
    const expireSeconds = Number(order.expire_in_seconds);
    const wechatExpireSeconds = Number.isFinite(expireSeconds) && expireSeconds > 0
      ? expireSeconds > 60
        ? expireSeconds - 60
        : Math.max(5, expireSeconds - 5)
      : Math.max(30, ORDER_PAYMENT_TIMEOUT_SECONDS - 60);

    const prepay = await wechatPay.jsapiPrepay({
      outTradeNo,
      amountCents: Number(order.total_cents),
      openid: order.wechat_openid,
      description: '外卖订单 ' + order.order_no,
      timeExpire: wechatPay.buildTimeExpire(wechatExpireSeconds)
    });

    await pool.execute(
      "UPDATE payment_attempts SET prepay_id = ? WHERE out_trade_no = ? AND status = 'created'",
      [prepay.prepayId, outTradeNo]
    );

    const payParams = wechatPay.buildPayParams(prepay.prepayId);

    res.json({
      code: 0,
      message: '下单成功，请完成支付',
      data: {
        id: orderId,
        mode: 'wechat',
        out_trade_no: outTradeNo,
        amount_cents: Number(order.total_cents),
        // 小程序端直接把这些字段交给 wx.requestPayment
        pay_params: payParams
      }
    });
  } catch (error) {
    if (conn) {
      try {
        await conn.rollback();
      } catch (rollbackError) {
        console.error('微信下单回滚失败：', rollbackError.code || rollbackError.message);
      }
    }

    if (attemptCreated && outTradeNo) {
      try {
        await pool.execute(
          "UPDATE payment_attempts SET status = 'failed' WHERE out_trade_no = ? AND status = 'created'",
          [outTradeNo]
        );
      } catch (updateError) {
        console.error('支付尝试标记失败时出错：', updateError.code || updateError.message);
      }
    }

    // 只报错误码，不打印任何微信报文
    console.error('微信支付下单失败：', error.errorCode || error.message);
    res.status(502).json({
      code: 502,
      message: '微信支付下单失败，请稍后重试',
      data: { error_code: error.errorCode || 'WECHAT_PREPAY_FAILED' }
    });
  } finally {
    if (conn) {
      conn.release();
    }
  }
});

app.post('/api/orders/:id/complete', requireAuth, async (req, res) => {
  const orderId = parsePositiveId(req.params.id);
  const userId = req.user.id;

  if (orderId === null) {
    return res.status(400).json({ code: 400, message: '订单 id 不合法', data: null });
  }

  let conn = null;

  try {
    conn = await pool.getConnection();
    await conn.beginTransaction();

    const [rows] = await conn.execute(
      'SELECT id, user_id, status FROM orders WHERE id = ? FOR UPDATE',
      [orderId]
    );

    if (rows.length === 0 || Number(rows[0].user_id) !== Number(userId)) {
      await conn.rollback();
      return res.status(403).json({ code: 403, message: '订单不存在或无权访问', data: null });
    }

    const order = rows[0];

    if (order.status !== 'delivered') {
      await conn.rollback();
      return res.status(400).json({
        code: 400,
        message: '当前订单状态为「' + orderStatusText(order.status) + '」，不能确认收货',
        data: null
      });
    }

    const changed = await changeOrderStatus(conn, {
      orderId,
      fromStatus: 'delivered',
      toStatus: 'completed',
      touchColumns: ['completed_at'],
      extraWhere: ['user_id = ?'],
      extraWhereParams: [userId],
      actorType: 'customer',
      actorId: userId,
      reason: 'customer_complete'
    });

    if (!changed.ok) {
      await conn.rollback();
      return res.status(409).json({
        code: 409,
        message: '订单状态已变化，确认收货失败',
        data: { error_code: 'ORDER_STATE_CHANGED' }
      });
    }

    await conn.commit();

    res.json({
      code: 0,
      message: '已确认收货，订单完成',
      data: { id: orderId, status: 'completed' }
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
});

}

module.exports = { register };
