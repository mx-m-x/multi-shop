// 未支付订单超时自动取消（单机定时任务）。
//
// 说明：本阶段不引入 Redis、不做多实例调度。多实例部署时每个实例都会扫，
// 但取消动作是带状态条件的原子 UPDATE，重复扫描只会有一个成功（不会重复写日志）。
//
// 对外暴露：
//   cancelExpiredOrderBatch()      执行一轮扫描（启动时先跑一次，也便于测试手动触发）
//   startOrderExpireScanner()      启动定时器（幂等：已启动就什么都不做）
//   stopOrderExpireScanner()       停止定时器并置空（关停与测试清理用）
//   isOrderExpireScannerRunning()  当前是否有定时器在跑（自检用）

const pool = require('../db');
const { ORDER_PAYMENT_TIMEOUT_SECONDS, ORDER_EXPIRE_SCAN_INTERVAL_MS } = require('../config');
const {
  ORDER_STATUS_PENDING_PAYMENT,
  CANCEL_REASON_PAYMENT_TIMEOUT,
  changeOrderStatus
} = require('../services/order-status');

let orderExpireTimer = null;
let isScanning = false;

async function cancelExpiredOrderBatch() {
  if (isScanning) {
    return 0;
  }

  isScanning = true;
  let conn = null;
  let cancelled = 0;

  try {
    // 候选只用于「减少无效事务」，真正的取消仍然靠原子 UPDATE 的状态条件，
    // 所以即使这里读到过期数据，也不会误取消已支付/已取消的订单。
    const [candidates] = await pool.execute(
      "SELECT id FROM orders WHERE status = ? AND payment_expire_at IS NOT NULL AND payment_expire_at <= NOW() LIMIT 200",
      [ORDER_STATUS_PENDING_PAYMENT]
    );

    for (const candidate of candidates) {
      conn = await pool.getConnection();

      try {
        await conn.beginTransaction();

        const changed = await changeOrderStatus(conn, {
          orderId: candidate.id,
          fromStatus: ORDER_STATUS_PENDING_PAYMENT,
          toStatus: 'cancelled',
          touchColumns: ['cancelled_at'],
          extraSet: [{ column: 'cancel_reason', value: CANCEL_REASON_PAYMENT_TIMEOUT }],
          // 关键：把「仍未支付且确实已过期」写进 WHERE，避免先查后改的竞态
          extraWhere: ['payment_expire_at IS NOT NULL', 'payment_expire_at <= NOW()'],
          actorType: 'system',
          actorId: null,
          reason: CANCEL_REASON_PAYMENT_TIMEOUT
        });

        if (changed.ok) {
          await conn.commit();
          cancelled += 1;
        } else {
          await conn.rollback();
        }
      } catch (error) {
        try {
          await conn.rollback();
        } catch (rollbackError) {
          console.error(rollbackError);
        }

        console.error('[超时取消] 处理订单 ' + candidate.id + ' 失败:', (error && error.code) || 'unknown');
      } finally {
        conn.release();
        conn = null;
      }
    }

    if (cancelled > 0) {
      console.log('[超时取消] 本轮自动取消 ' + cancelled + ' 笔未支付订单');
    }

    return cancelled;
  } catch (error) {
    console.error('[超时取消] 扫描失败:', (error && error.code) || 'unknown');
    return 0;
  } finally {
    isScanning = false;
  }
}

function startOrderExpireScanner() {
  if (orderExpireTimer) {
    // 重复调用不会注册第二个定时器
    return;
  }

  // 启动后先立刻扫一次：进程重启后也能马上收拾已过期的待支付订单
  cancelExpiredOrderBatch();

  orderExpireTimer = setInterval(() => {
    cancelExpiredOrderBatch();
  }, ORDER_EXPIRE_SCAN_INTERVAL_MS);

  console.log(
    '订单超时取消: 已启动（支付超时 ' + ORDER_PAYMENT_TIMEOUT_SECONDS + ' 秒 / 每 ' + ORDER_EXPIRE_SCAN_INTERVAL_MS + ' 毫秒扫描一次）'
  );
}

function stopOrderExpireScanner() {
  if (!orderExpireTimer) {
    return;
  }

  clearInterval(orderExpireTimer);
  orderExpireTimer = null;
  console.log('订单超时取消: 定时器已停止');
}

function isOrderExpireScannerRunning() {
  return Boolean(orderExpireTimer);
}

module.exports = {
  cancelExpiredOrderBatch,
  startOrderExpireScanner,
  stopOrderExpireScanner,
  isOrderExpireScannerRunning
};
