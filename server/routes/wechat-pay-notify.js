// 微信支付回调：支付结果通知 + 退款结果通知。
//
// 三条铁律（改之前先读 README 第二十四章）：
//   1. 必须先对「原始报文」验签：验签失败一律 401，不解析、不入账。
//   2. 解密后的金额必须和订单快照 total_cents 一致：不一致直接拒绝入账并告警，
//      绝不信微信报文里的金额去改订单。
//   3. 幂等：重复通知（微信会重试）只入账一次；处理异常返回 5xx 让微信继续重试。
//
// 另外：这里只改「支付/退款状态轴」，不碰订单金额快照、不做分账。

const { pool } = { pool: require('../db') };
const config = require('../config');
const {
  changeOrderStatus,
  orderStatusText
} = require('../services/order-status');
const {
  findRefundByNo,
  markRefundSuccess,
  markRefundFailed,
  createFullRefund,
  requestWechatRefund,
  toRefundView
} = require('../services/refunds');
const wechatPay = require('../services/wechat-pay');

function wechatOk(res, message) {
  return res.status(200).json({ code: 'SUCCESS', message: message || '成功' });
}

function wechatFail(res, httpStatus, message) {
  return res.status(httpStatus).json({ code: 'FAIL', message });
}

function rawBodyOf(req) {
  if (typeof req.rawBody === 'string') {
    return req.rawBody;
  }

  // 兜底：极少数情况下（例如测试直接塞 req.body）没有原始报文
  return JSON.stringify(req.body || {});
}

function register(app) {
  // ---------- 支付结果通知 ----------
  app.post('/api/wechat/notify/pay', async (req, res) => {
    // 1) 验签（失败 401，且不打印任何报文）
    const verified = wechatPay.verifyNotifySignature(req.headers, rawBodyOf(req));

    if (!verified.ok) {
      // 打印双方序列号，便于判断是否「证书该轮换了」（不打印任何报文内容）
      console.warn(
        '微信支付回调验签失败：' + verified.reason +
          ' serial=' + (verified.receivedSerial || 'none') +
          ' local=' + (verified.localSerial || 'unknown')
      );
      return wechatFail(res, 401, '签名验证失败');
    }

    let plain = null;

    try {
      plain = wechatPay.decryptResource((req.body || {}).resource);
    } catch (error) {
      // 解密失败通常是配置问题（APIv3 密钥不对）：返回 5xx 让微信重试并暴露出来
      console.error('微信支付回调解密失败：' + (error && error.message ? error.message : 'unknown'));
      return wechatFail(res, 500, '解密失败');
    }

    // 非成功状态的通知（例如用户取消支付）不影响订单，直接确认收到
    if (!plain || plain.trade_state !== 'SUCCESS') {
      return wechatOk(res, '非成功状态通知，已忽略');
    }

    // 校验 appid / mchid，防止跨应用或跨商户号的回调被误入账
    if (
      (config.WECHAT_APPID && String(plain.appid || '') !== config.WECHAT_APPID) ||
      (config.WECHAT_MCHID && String(plain.mchid || '') !== config.WECHAT_MCHID)
    ) {
      console.warn('微信支付回调 appid/mchid 不匹配，拒绝入账');
      return wechatFail(res, 400, '商户信息不匹配');
    }

    const outTradeNo = String(plain.out_trade_no || '');

    if (outTradeNo === '') {
      return wechatFail(res, 400, '缺少商户订单号');
    }

    let conn = null;

    try {
      // 2) 按 out_trade_no 找支付尝试 → 订单
      const attempt = await (async () => {
        const [rows] = await pool.execute(
          'SELECT id, order_id, out_trade_no, amount_cents, status FROM payment_attempts WHERE out_trade_no = ? LIMIT 1',
          [outTradeNo]
        );
        return rows.length > 0 ? rows[0] : null;
      })();

      if (!attempt) {
        console.warn('微信支付回调找不到支付尝试：' + outTradeNo);
        return wechatFail(res, 400, '订单不存在');
      }

      conn = await pool.getConnection();
      await conn.beginTransaction();

      const [orderRows] = await conn.execute(
        'SELECT id, status, total_cents, cancel_reason, rider_id, merchant_income_cents, ' +
          'platform_fee_cents, delivery_fee_cents FROM orders WHERE id = ? FOR UPDATE',
        [attempt.order_id]
      );

      if (orderRows.length === 0) {
        await conn.rollback();
        return wechatFail(res, 400, '订单不存在');
      }

      const order = orderRows[0];

      // 3) 金额校验：只认订单快照（所有分支统一先核对金额）
      const paidTotal = Number(plain.amount && plain.amount.total);

      if (!Number.isSafeInteger(paidTotal) || paidTotal !== Number(order.total_cents)) {
        // 告警日志只写金额与单号，不含任何用户信息
        console.warn(
          '微信支付回调金额不一致，拒绝入账：order=' + order.id +
            ' out_trade_no=' + outTradeNo +
            ' 微信=' + String(plain.amount && plain.amount.total) +
            ' 订单快照=' + String(order.total_cents)
        );
        await conn.rollback();
        return wechatFail(res, 400, '金额不一致');
      }

      // 4) 幂等：订单已经是支付后状态（含后续所有状态）就直接确认，不重复入账
      if (order.status !== 'pending_payment') {
        if (order.status === 'cancelled') {
          // 超时取消后微信又通知支付成功：钱确实收到了，订单不能改回已支付
          // （本地已经关单，商家可能已经重新出餐/另下单）。
          // 处置：标记支付尝试为 paid_after_cancel + 自动创建一笔全额退款走原路退回，
          // 并留告警日志给人工核对（第 27 轮修复项 2）。
          await conn.execute(
            "UPDATE payment_attempts SET status = 'paid_after_cancel', transaction_id = ?, paid_at = COALESCE(paid_at, NOW()) " +
              'WHERE out_trade_no = ?',
            [String(plain.transaction_id || ''), outTradeNo]
          );

          if (order.cancel_reason === 'payment_timeout') {
            const [existingRefund] = await conn.execute(
              "SELECT id, refund_no FROM refund_requests WHERE order_id = ? AND refund_type = 'full' LIMIT 1",
              [order.id]
            );

            let refundResult = null;

            if (existingRefund.length === 0) {
              refundResult = await createFullRefund(conn, {
                order: {
                  id: order.id,
                  status: 'cancelled',
                  total_cents: order.total_cents,
                  merchant_income_cents: order.merchant_income_cents,
                  platform_fee_cents: order.platform_fee_cents,
                  delivery_fee_cents: order.delivery_fee_cents,
                  rider_id: order.rider_id
                },
                initiatorType: 'system',
                initiatorId: null,
                reason: '订单已超时取消，微信支付仍成功，自动全额退款'
              });
            }

            await conn.commit();

            // 事务提交后再调微信退款接口（失败只记错误码，退款记录保持 pending）
            if (refundResult && refundResult.refund) {
              await requestWechatRefund(refundResult.refund, {
                total_cents: order.total_cents,
                pay_out_trade_no: outTradeNo,
                pay_transaction_id: String(plain.transaction_id || '')
              });
            }

            // 只告警、不打印任何用户信息
            console.warn(
              '微信支付回调命中「已超时取消」订单，已自动全额退款：order=' + order.id +
                ' out_trade_no=' + outTradeNo +
                ' refund_no=' + (refundResult && refundResult.refund ? refundResult.refund.refund_no : 'existing')
            );

            // 向微信返回成功，停止重试（我们已按规则处理完）
            return wechatOk(res, '订单已超时取消，已自动发起全额退款');
          }

          // 其它取消原因（顾客取消 / 商家拒单）：不自动退款，留给人工对账
          console.warn('微信支付回调命中已取消订单，需人工对账：order=' + order.id + ' out_trade_no=' + outTradeNo);
          await conn.commit();
          return wechatOk(res, '订单已取消，已记录待人工核对');
        }

        // 检查是否是同一订单的另一笔 out_trade_no 重复支付（非同一单号重试），留告警给人工对账
        const [otherPaid] = await conn.execute(
          "SELECT out_trade_no FROM payment_attempts WHERE order_id = ? AND status = 'paid' AND out_trade_no <> ? LIMIT 1",
          [order.id, outTradeNo]
        );

        await conn.execute(
          "UPDATE payment_attempts SET status = 'paid', transaction_id = ?, paid_at = COALESCE(paid_at, NOW()) " +
            "WHERE out_trade_no = ? AND status <> 'paid'",
          [String(plain.transaction_id || ''), outTradeNo]
        );

        if (otherPaid.length > 0) {
          console.warn(
            '微信支付回调检测到同一订单多笔支付成功，需人工对账：order=' + order.id +
              ' out_trade_no=' + outTradeNo +
              ' existing=' + otherPaid[0].out_trade_no
          );
        }

        await conn.commit();
        return wechatOk(res, '重复通知，已处理');
      }

      // 5) 入账：复用现有状态机，只做 pending_payment → paid_pending_accept
      const changed = await changeOrderStatus(conn, {
        orderId: order.id,
        fromStatus: 'pending_payment',
        toStatus: 'paid_pending_accept',
        touchColumns: ['paid_at'],
        actorType: 'customer',
        actorId: null,
        reason: 'wechat_payment'
      });

      if (!changed.ok) {
        await conn.rollback();
        // 状态没变成功说明被别的流程抢先（例如超时取消）：让微信稍后重试并留告警
        console.warn('微信支付回调入账时状态已变化：order=' + order.id + ' 当前=' + orderStatusText(order.status));
        return wechatFail(res, 500, '订单状态已变化');
      }

      await conn.execute(
        "UPDATE payment_attempts SET status = 'paid', transaction_id = ?, paid_at = NOW() WHERE out_trade_no = ?",
        [String(plain.transaction_id || ''), outTradeNo]
      );

      await conn.commit();

      return wechatOk(res, '入账成功');
    } catch (error) {
      if (conn) {
        try {
          await conn.rollback();
        } catch (rollbackError) {
          console.error('微信支付回调回滚失败：', rollbackError.code || rollbackError.message);
        }
      }

      console.error('微信支付回调处理异常：', error.code || error.message);
      // 5xx 让微信继续重试
      return wechatFail(res, 500, '处理失败，请重试');
    } finally {
      if (conn) {
        conn.release();
      }
    }
  });

  // ---------- 退款结果通知 ----------
  app.post('/api/wechat/notify/refund', async (req, res) => {
    const verified = wechatPay.verifyNotifySignature(req.headers, rawBodyOf(req));

    if (!verified.ok) {
      console.warn(
        '微信退款回调验签失败：' + verified.reason +
          ' serial=' + (verified.receivedSerial || 'none') +
          ' local=' + (verified.localSerial || 'unknown')
      );
      return wechatFail(res, 401, '签名验证失败');
    }

    let plain = null;

    try {
      plain = wechatPay.decryptResource((req.body || {}).resource);
    } catch (error) {
      console.error('微信退款回调解密失败：' + (error && error.message ? error.message : 'unknown'));
      return wechatFail(res, 500, '解密失败');
    }

    // 校验 mchid，防止跨商户号退款回调误入账
    if (config.WECHAT_MCHID && String((plain && plain.mchid) || '') !== config.WECHAT_MCHID) {
      console.warn('微信退款回调 mchid 不匹配，拒绝处理');
      return wechatFail(res, 400, '商户信息不匹配');
    }

    const outRefundNo = String((plain && plain.out_refund_no) || '');

    if (outRefundNo === '') {
      return wechatFail(res, 400, '缺少退款单号');
    }

    let conn = null;

    try {
      conn = await pool.getConnection();
      await conn.beginTransaction();

      const refund = await findRefundByNo(conn, outRefundNo);

      if (!refund) {
        await conn.rollback();
        console.warn('微信退款回调找不到退款记录：' + outRefundNo);
        return wechatFail(res, 400, '退款记录不存在');
      }

      // 幂等：已经是终态就直接确认
      if (refund.status === 'success' || refund.status === 'failed') {
        await conn.commit();
        return wechatOk(res, '重复通知，已处理');
      }

      const refundStatus = String(plain.refund_status || '').toUpperCase();

      if (refundStatus === 'SUCCESS') {
        // 金额校验：微信退款金额必须与退款记录一致
        const refundedAmount = Number(plain.amount && plain.amount.refund);

        if (!Number.isSafeInteger(refundedAmount) || refundedAmount !== Number(refund.amount_cents)) {
          console.warn(
            '微信退款回调金额不一致，拒绝入账：out_refund_no=' + outRefundNo +
              ' 微信=' + String(plain.amount && plain.amount.refund) +
              ' 退款单=' + String(refund.amount_cents)
          );
          await conn.rollback();
          return wechatFail(res, 400, '退款金额不一致');
        }

        const result = await markRefundSuccess(conn, refund.id, { via: 'wechat_notify' });
        await conn.commit();

        return wechatOk(res, result.changed ? '退款已完成' : '重复通知，已处理');
      }

      if (refundStatus === 'ABNORMAL' || refundStatus === 'CLOSED') {
        const failReason = refundStatus === 'CLOSED' ? '微信退款已关闭' : '微信退款异常，需人工处理';
        const result = await markRefundFailed(conn, refund.id, { via: 'wechat_notify', failReason });
        await conn.commit();

        console.warn('微信退款未成功：out_refund_no=' + outRefundNo + ' status=' + refundStatus);
        return wechatOk(res, result.changed ? '退款失败已记录' : '重复通知，已处理');
      }

      // PROCESSING 等中间态：先确认收到，等下一次通知
      await conn.commit();
      return wechatOk(res, '退款处理中，等待后续通知');
    } catch (error) {
      if (conn) {
        try {
          await conn.rollback();
        } catch (rollbackError) {
          console.error('微信退款回调回滚失败：', rollbackError.code || rollbackError.message);
        }
      }

      console.error('微信退款回调处理异常：', error.code || error.message);
      return wechatFail(res, 500, '处理失败，请重试');
    } finally {
      if (conn) {
        conn.release();
      }
    }
  });
}

module.exports = { register, toRefundView };
