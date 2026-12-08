// 全额退款记录与反向账务快照。
//
// 本轮边界（改这里之前先读 README 第二十一章）：
//   1. 只处理「已支付、商家还没接单」（paid_pending_accept）这一种场景：
//      顾客取消 / 商家拒单 → 订单 cancelled + 一条**全额**退款记录。
//   2. 未支付取消（含超时自动取消）不产生任何退款记录。
//   3. 只做全额：amount_cents 必须等于订单快照里的 orders.total_cents，
//      绝不接受前端传来的金额，也不做部分退款。
//   4. 同一订单只有一笔全额退款：靠 refund_requests 的唯一键
//      uk_refund_order_full(order_id, refund_type) 兜底，重复调用落到同一条记录上。
//   5. 退款记录与订单状态变化在同一个事务里写；任一步失败整体回滚，
//      不会出现「订单已取消但没有退款记录」或「有退款但订单没取消」。
//   6. **本轮没有真实微信资金退款**：
//        dev_mock    开发环境模拟渠道，可以把记录推进到 success，但不代表真实到账；
//        unavailable 未接入真实渠道（生产环境就是它），记录停在 pending，
//                    任何人不得据此宣称「微信退款成功」。
//
// 反向账务口径（商家接单前取消，骑手还没介入）：
//   顾客应退           = orders.total_cents（商品 + 包装 + 配送，全额）
//   商家应结冲回       = orders.merchant_income_cents（这单不再结算给商家）
//   平台服务费冲回     = orders.platform_fee_cents
//   配送费冲回         = orders.delivery_fee_cents（配送费随全额退款一并退回）
//   骑手配送费冲回     = 0，且 rider_fee_incurred = 0（还没骑手履约，不形成应付）

const crypto = require('crypto');
const pool = require('../db');
const { businessError } = require('../lib/errors');
const { WECHAT_PAY_ENABLED, ENABLE_DEV_PAYMENT, WECHAT_REFUND_NOTIFY_URL } = require('../config');

const REFUND_TYPE_FULL = 'full';

const REFUND_STATUS_PENDING = 'pending';
const REFUND_STATUS_SUCCESS = 'success';
const REFUND_STATUS_FAILED = 'failed';

const REFUND_CHANNEL_DEV_MOCK = 'dev_mock';
const REFUND_CHANNEL_UNAVAILABLE = 'unavailable';
// 第 25 轮：真实微信退款渠道（WECHAT_PAY_ENABLED=true 时新产生的退款走这个）
const REFUND_CHANNEL_WECHAT = 'wechat';

const REFUND_CHANNEL_VALUES = [REFUND_CHANNEL_DEV_MOCK, REFUND_CHANNEL_UNAVAILABLE, REFUND_CHANNEL_WECHAT];

const REFUND_INITIATOR_TYPES = ['customer', 'merchant', 'admin', 'system'];

// 退款状态文案随渠道区分：
//   开发模拟渠道成功 → 「模拟退款成功」（明确是模拟，不代表真实到账）
//   真实微信渠道成功 → 「退款已处理」（只陈述微信侧结果，绝不写「已到账/微信退款成功」）
const REFUND_STATUS_TEXT = {
  pending: '退款处理中',
  success: '模拟退款成功',
  failed: '退款失败'
};

const REFUND_STATUS_TEXT_WECHAT = {
  pending: '退款处理中',
  success: '退款已处理（以微信退款单结果为准）',
  failed: '退款失败，请联系平台'
};

function refundStatusText(status, channel) {
  if (channel === REFUND_CHANNEL_WECHAT) {
    return REFUND_STATUS_TEXT_WECHAT[status] || status;
  }

  return REFUND_STATUS_TEXT[status] || status;
}

const REFUND_CHANNEL_TEXT = {
  dev_mock: '开发环境模拟退款',
  unavailable: '未接入真实退款渠道',
  wechat: '微信支付退款'
};

const REFUND_REASON_MAX_LENGTH = 255;

// 退款单号：RF + 毫秒时间戳 + 6 位随机数，最长 21 字符（列宽 40）
function buildRefundNo() {
  const random = crypto.randomInt(0, 1000000).toString().padStart(6, '0');

  return 'RF' + Date.now() + random;
}

// 给页面/接口用的退款视图。刻意不返回 initiator_id（内部 id 没必要外露）。
function toRefundView(row) {
  if (!row) {
    return null;
  }

  return {
    refund_no: row.refund_no,
    order_id: row.order_id,
    refund_type: row.refund_type,
    amount_cents: row.amount_cents,
    reason: row.reason || '',
    initiator_type: row.initiator_type,
    channel: row.channel,
    channel_text: REFUND_CHANNEL_TEXT[row.channel] || row.channel,
    status: row.status,
    status_text: refundStatusText(row.status, row.channel),
    fail_reason: row.fail_reason || '',
    // 反向账务：只给金额，不给内部 id
    reversal: {
      customer_cents: Number(row.reversal_customer_cents || 0),
      merchant_income_cents: Number(row.reversal_merchant_income_cents || 0),
      platform_fee_cents: Number(row.reversal_platform_fee_cents || 0),
      delivery_fee_cents: Number(row.reversal_delivery_fee_cents || 0),
      rider_fee_cents: Number(row.reversal_rider_fee_cents || 0)
    },
    rider_fee_incurred: row.rider_fee_incurred === 1 || row.rider_fee_incurred === true,
    // 明确标注「是不是真实资金退款」：只有 dev_mock 成功才是模拟的，其余都不代表到账
    is_simulated: row.channel === REFUND_CHANNEL_DEV_MOCK,
    created_at: row.created_at,
    finished_at: row.finished_at
  };
}

async function findRefundByOrderId(executor, orderId) {
  const [rows] = await executor.execute(
    'SELECT * FROM refund_requests WHERE order_id = ? AND refund_type = ? LIMIT 1',
    [orderId, REFUND_TYPE_FULL]
  );

  return rows.length > 0 ? rows[0] : null;
}

// 按退款单号找记录（微信退款回调只认 out_refund_no = refund_requests.refund_no）
async function findRefundByNo(executor, refundNo) {
  const [rows] = await executor.execute(
    'SELECT * FROM refund_requests WHERE refund_no = ? LIMIT 1',
    [refundNo]
  );

  return rows.length > 0 ? rows[0] : null;
}

// 创建（或复用）一笔全额退款记录。
// 必须在事务里调用，并且调用方已经确认订单处于 paid_pending_accept。
// orderRow 必须是「事务内读到的订单行」，金额只从快照取。
async function createFullRefund(conn, params) {
  const source = params || {};
  const order = source.order;

  if (!order) {
    throw businessError(500, '退款创建失败：订单快照缺失', 'REFUND_CREATE_FAILED');
  }

  if (REFUND_INITIATOR_TYPES.indexOf(source.initiatorType) === -1) {
    throw businessError(500, '退款创建失败：发起人类型不合法', 'REFUND_CREATE_FAILED');
  }

  const amountCents = Number(order.total_cents);

  // 金额只认订单快照，且必须是合法正整数
  if (!Number.isSafeInteger(amountCents) || amountCents <= 0) {
    throw businessError(500, '退款创建失败：订单金额不合法', 'REFUND_CREATE_FAILED');
  }

  // 渠道决策（不传就用运行配置，绝不凭前端输入）：
  //   微信支付开启 → wechat；否则开发模拟开关打开 → dev_mock；否则 unavailable
  const channel = REFUND_CHANNEL_VALUES.indexOf(source.channel) >= 0
    ? source.channel
    : WECHAT_PAY_ENABLED
      ? REFUND_CHANNEL_WECHAT
      : ENABLE_DEV_PAYMENT
        ? REFUND_CHANNEL_DEV_MOCK
        : REFUND_CHANNEL_UNAVAILABLE;

  const reason = String(source.reason === undefined || source.reason === null ? '' : source.reason)
    .slice(0, REFUND_REASON_MAX_LENGTH);

  // 反向账务：全部来自订单快照，不做任何重新计算
  const reversalMerchantIncome = Number(order.merchant_income_cents || 0);
  const reversalPlatformFee = Number(order.platform_fee_cents || 0);
  const reversalDeliveryFee = Number(order.delivery_fee_cents || 0);
  // 商家接单前没有任何骑手履约，骑手配送费不形成应付
  const riderFeeIncurred = order.rider_id ? 1 : 0;
  const reversalRiderFee = 0;

  try {
    const [result] = await conn.execute(
      'INSERT INTO refund_requests (refund_no, order_id, refund_type, amount_cents, reason, ' +
        'initiator_type, initiator_id, channel, status, reversal_customer_cents, ' +
        'reversal_merchant_income_cents, reversal_platform_fee_cents, reversal_delivery_fee_cents, ' +
        'reversal_rider_fee_cents, rider_fee_incurred, order_status_before) ' +
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?, ?)",
      [
        buildRefundNo(),
        order.id,
        REFUND_TYPE_FULL,
        amountCents,
        reason,
        source.initiatorType,
        source.initiatorId === undefined || source.initiatorId === null ? null : source.initiatorId,
        channel,
        amountCents,
        reversalMerchantIncome,
        reversalPlatformFee,
        reversalDeliveryFee,
        reversalRiderFee,
        riderFeeIncurred,
        order.status
      ]
    );

    const created = await findRefundByOrderId(conn, order.id);

    return { created: true, refundId: result.insertId, refund: created };
  } catch (error) {
    // 唯一键冲突 = 这单已经有全额退款记录了：复用它，绝不再建一条
    if (error && error.code === 'ER_DUP_ENTRY') {
      const existing = await findRefundByOrderId(conn, order.id);
      return { created: false, refundId: existing ? existing.id : null, refund: existing };
    }

    throw error;
  }
}

// 把一笔待处理退款推进到 success。
// 只有开发模拟渠道允许这么做；重复调用幂等（已经是 success 就直接返回）。
// 返回 { changed: boolean, refund }
async function markRefundSuccess(conn, refundId, options) {
  const opts = options || {};

  const [rows] = await conn.execute('SELECT * FROM refund_requests WHERE id = ? FOR UPDATE', [refundId]);

  if (rows.length === 0) {
    throw businessError(404, '退款记录不存在', 'REFUND_NOT_FOUND');
  }

  const refund = rows[0];

  if (refund.status === REFUND_STATUS_SUCCESS) {
    // 幂等：已经成功就不再改任何字段，也不重复写反向账务
    return { changed: false, alreadySuccess: true, refund };
  }

  if (refund.status !== REFUND_STATUS_PENDING) {
    throw businessError(409, '退款记录当前状态为「' + (REFUND_STATUS_TEXT[refund.status] || refund.status) + '」，不能标记成功', 'REFUND_STATUS_INVALID');
  }

  // 没有真实渠道时绝不伪造成功：
  //   - 开发模拟渠道：只允许原本就是 dev_mock 的退款记录通过开发模拟推进，不能把 wechat/unavailable 改写成 dev_mock
  //   - 微信渠道：只允许「微信退款回调验签通过」这一条路径推进（via = wechat_notify）
  const viaDevMock = opts.channel === REFUND_CHANNEL_DEV_MOCK && refund.channel === REFUND_CHANNEL_DEV_MOCK;
  const viaWechatNotify = opts.via === 'wechat_notify' && refund.channel === REFUND_CHANNEL_WECHAT;

  if (!viaDevMock && !viaWechatNotify) {
    throw businessError(
      409,
      '当前未接入真实退款渠道，只能在开发环境用模拟退款完成闭环',
      'REFUND_CHANNEL_UNAVAILABLE'
    );
  }

  const channel = refund.channel;

  const [result] = await conn.execute(
    "UPDATE refund_requests SET status = 'success', channel = ?, fail_reason = '', finished_at = NOW() " +
      "WHERE id = ? AND status = 'pending'",
    [channel, refundId]
  );

  if (result.affectedRows === 0) {
    // 并发下别人已经改过了，按「没变」处理
    const latest = await findRefundByOrderId(conn, refund.order_id);
    return { changed: false, alreadySuccess: latest && latest.status === REFUND_STATUS_SUCCESS, refund: latest };
  }

  const updated = await findRefundByOrderId(conn, refund.order_id);

  return { changed: true, alreadySuccess: false, refund: updated };
}

// 微信退款回调：把记录推进到 failed（同样只允许来自验签通过的回调）
async function markRefundFailed(conn, refundId, options) {
  const opts = options || {};
  const [rows] = await conn.execute('SELECT * FROM refund_requests WHERE id = ? FOR UPDATE', [refundId]);

  if (rows.length === 0) {
    throw businessError(404, '退款记录不存在', 'REFUND_NOT_FOUND');
  }

  const refund = rows[0];

  if (refund.status === REFUND_STATUS_FAILED) {
    return { changed: false, alreadyFailed: true, refund };
  }

  if (refund.status !== REFUND_STATUS_PENDING) {
    // 已经 success 的记录不允许被迟到的失败通知改坏
    return { changed: false, alreadyFinal: true, refund };
  }

  if (!(opts.via === 'wechat_notify' && refund.channel === REFUND_CHANNEL_WECHAT)) {
    throw businessError(409, '未接入真实退款渠道，不能把退款标记为失败', 'REFUND_CHANNEL_UNAVAILABLE');
  }

  const failReason = String(opts.failReason || '').slice(0, REFUND_REASON_MAX_LENGTH);

  await conn.execute(
    "UPDATE refund_requests SET status = 'failed', fail_reason = ?, finished_at = NOW() " +
      "WHERE id = ? AND status = 'pending'",
    [failReason, refundId]
  );

  const latest = await findRefundByOrderId(conn, refund.order_id);

  return { changed: true, alreadyFailed: false, refund: latest };
}

// 退款记录建好之后（事务已提交）再调微信退款接口。
// 失败不影响订单与退款记录的既有状态：记录停在 pending，由人工/对账兜底。
// 只在 WECHAT_PAY_ENABLED=true 时生效，默认关闭时完全不执行。
async function requestWechatRefund(refundRow, orderRow) {
  if (!WECHAT_PAY_ENABLED || !refundRow || refundRow.channel !== REFUND_CHANNEL_WECHAT) {
    return { skipped: true };
  }

  try {
    const wechatPay = require('./wechat-pay');

    let outTradeNo = orderRow && orderRow.pay_out_trade_no ? orderRow.pay_out_trade_no : '';
    let transactionId = orderRow && orderRow.pay_transaction_id ? orderRow.pay_transaction_id : '';

    // 订单表本身不存支付流水号，从 payment_attempts 里查这笔订单已支付的 out_trade_no / transaction_id
    if (!outTradeNo && !transactionId && refundRow.order_id) {
      const [attemptRows] = await pool.execute(
        "SELECT out_trade_no, transaction_id FROM payment_attempts " +
          "WHERE order_id = ? AND status IN ('paid', 'paid_after_cancel') ORDER BY id DESC LIMIT 1",
        [refundRow.order_id]
      );

      if (attemptRows.length > 0) {
        outTradeNo = attemptRows[0].out_trade_no || '';
        transactionId = attemptRows[0].transaction_id || '';
      }
    }

    if (!outTradeNo && !transactionId) {
      console.error('微信退款申请跳过：找不到该订单的已支付流水（order=' + refundRow.order_id + '）');
      return { requested: false, error: 'PAYMENT_ATTEMPT_NOT_FOUND' };
    }

    const result = await wechatPay.createRefund({
      outRefundNo: refundRow.refund_no,
      outTradeNo: outTradeNo || undefined,
      transactionId: transactionId || undefined,
      amountCents: refundRow.amount_cents,
      totalCents: orderRow && orderRow.total_cents ? orderRow.total_cents : refundRow.amount_cents,
      reason: refundRow.reason,
      notifyUrl: WECHAT_REFUND_NOTIFY_URL
    });

    return { requested: true, status: result.status, refundId: result.refundId };
  } catch (error) {
    // 只记录错误码，不打印任何报文
    console.error('微信退款申请失败（退款记录保持 pending，等待人工核对）：', error.errorCode || error.message);
    return { requested: false, error: error.errorCode || 'WECHAT_REFUND_FAILED' };
  }
}

module.exports = {
  REFUND_TYPE_FULL,
  REFUND_CHANNEL_WECHAT,
  REFUND_CHANNEL_VALUES,
  refundStatusText,
  markRefundFailed,
  requestWechatRefund,
  REFUND_STATUS_PENDING,
  REFUND_STATUS_SUCCESS,
  REFUND_STATUS_FAILED,
  REFUND_CHANNEL_DEV_MOCK,
  REFUND_CHANNEL_UNAVAILABLE,
  REFUND_STATUS_TEXT,
  REFUND_CHANNEL_TEXT,
  REFUND_REASON_MAX_LENGTH,
  buildRefundNo,
  toRefundView,
  findRefundByOrderId,
  findRefundByNo,
  createFullRefund,
  markRefundSuccess
};
