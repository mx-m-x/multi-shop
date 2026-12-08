// 订单状态机与状态留痕：全项目唯一允许「改订单状态」的地方。
//
//   1. 任何状态变更都走 changeOrderStatus：带前置状态条件的原子 UPDATE + 同事务写 order_status_logs。
//   2. 需要事务的调用方传 connection，不需要的传 pool（两者都有 execute）。
//   3. SQL 语义、参数顺序与重构前完全一致。

const ORDER_STATUS_PENDING_PAYMENT = 'pending_payment';

const ACTOR_TYPES = ['customer', 'merchant', 'rider', 'admin', 'system'];

const STATUS_TOUCH_COLUMNS = [
  'paid_at',
  'accepted_at',
  'ready_at',
  'rider_accepted_at',
  'picked_up_at',
  'delivered_at',
  'completed_at',
  'cancelled_at'
];

const CANCEL_REASON_CUSTOMER = 'customer_cancel';

const CANCEL_REASON_PAYMENT_TIMEOUT = 'payment_timeout';

// 第 20 轮新增：已支付、商家还没接单时的两种关闭方式
//   customer_paid_cancel 顾客取消（会生成全额退款）
//   merchant_rejected    商家拒单（会生成全额退款）
const CANCEL_REASON_CUSTOMER_PAID_CANCEL = 'customer_paid_cancel';

const CANCEL_REASON_MERCHANT_REJECTED = 'merchant_rejected';

// 第 24 轮新增：商家已接单、骑手还没接单时，顾客申请取消并经商家同意
// 只有「商家同意取消申请」这一个入口会把订单推进到这个原因
const CANCEL_REASON_CUSTOMER_REQUEST_APPROVED = 'customer_cancel_approved';

const CANCEL_REASON_TEXT = {
  [CANCEL_REASON_CUSTOMER]: '顾客主动取消（未支付）',
  [CANCEL_REASON_PAYMENT_TIMEOUT]: '超时未支付，系统自动取消',
  [CANCEL_REASON_CUSTOMER_PAID_CANCEL]: '已支付，顾客取消并全额退款',
  [CANCEL_REASON_MERCHANT_REJECTED]: '商家拒单并全额退款',
  [CANCEL_REASON_CUSTOMER_REQUEST_APPROVED]: '顾客申请取消，商家同意并全额退款'
};

// 状态机的允许迁移表：changeOrderStatus 会拒绝表里没有的组合。
// 加新迁移时先改这里，再改调用方——这样「哪些状态能变成哪些状态」只有一处定义。
//
// 第 24 轮给 preparing / ready_for_pickup 加了 → cancelled，
// 但**只有商家同意取消申请才能走到**（routes/after-sales.js）。
// 没有其它接口能直接把这两个状态改成 cancelled，也没有中间态：
// 「审核中」是售后申请的状态（after_sales.status），不是订单状态。
const ORDER_ALLOWED_TRANSITIONS = {
  pending_payment: ['paid_pending_accept', 'cancelled'],
  paid_pending_accept: ['preparing', 'cancelled'],
  preparing: ['ready_for_pickup', 'cancelled'],
  ready_for_pickup: ['rider_accepted', 'cancelled'],
  rider_accepted: ['delivering'],
  delivering: ['delivered'],
  delivered: ['completed'],
  completed: [],
  cancelled: []
};

function isAllowedTransition(fromStatus, toStatus) {
  const allowed = ORDER_ALLOWED_TRANSITIONS[fromStatus];

  if (!allowed) {
    return false;
  }

  return allowed.indexOf(toStatus) >= 0;
}

const ORDER_ACTOR_TEXT = {
  customer: '顾客',
  merchant: '商家',
  rider: '骑手',
  admin: '管理员',
  system: '系统'
};

const ORDER_STATUS_TEXT = {
  pending_payment: '待支付',
  paid_pending_accept: '待商家接单',
  preparing: '商家制作中',
  ready_for_pickup: '待骑手接单',
  rider_accepted: '骑手已接单，待取餐',
  delivering: '已取餐，配送中',
  delivered: '已送达，待顾客确认',
  completed: '已完成',
  cancelled: '已取消'
};

function orderStatusText(status) {
  return ORDER_STATUS_TEXT[status] || status || '';
}

async function insertOrderStatusLog(conn, params) {
  const source = params || {};

  await conn.execute(
    'INSERT INTO order_status_logs (order_id, from_status, to_status, actor_type, actor_id, reason) VALUES (?, ?, ?, ?, ?, ?)',
    [
      source.orderId,
      source.fromStatus === undefined || source.fromStatus === null ? null : source.fromStatus,
      source.toStatus,
      source.actorType,
      source.actorId === undefined || source.actorId === null ? null : source.actorId,
      source.reason === undefined || source.reason === null ? null : source.reason
    ]
  );
}

async function changeOrderStatus(conn, options) {
  const opts = options || {};
  const fromList = Array.isArray(opts.fromStatuses)
    ? opts.fromStatuses
    : [opts.fromStatus];

  if (fromList.length === 0 || fromList.some((item) => typeof item !== 'string' || item === '')) {
    throw new Error('changeOrderStatus: fromStatus 不合法');
  }

  if (typeof opts.toStatus !== 'string' || opts.toStatus === '') {
    throw new Error('changeOrderStatus: toStatus 不合法');
  }

  if (ACTOR_TYPES.indexOf(opts.actorType) === -1) {
    throw new Error('changeOrderStatus: actorType 不合法');
  }

  // 统一状态机：迁移表里没有的组合直接拒绝，避免某个接口把订单改成不该有的状态
  for (const from of fromList) {
    if (!isAllowedTransition(from, opts.toStatus)) {
      throw new Error(
        'changeOrderStatus: 不允许的状态迁移 ' + from + ' -> ' + opts.toStatus
      );
    }
  }

  const touchColumns = opts.touchColumns || [];

  for (const column of touchColumns) {
    if (STATUS_TOUCH_COLUMNS.indexOf(column) === -1) {
      throw new Error('changeOrderStatus: 不允许的时间列 ' + column);
    }
  }

  const setParts = ['status = ?'];
  const params = [opts.toStatus];

  for (const column of touchColumns) {
    setParts.push(column + ' = NOW()');
  }

  for (const item of opts.extraSet || []) {
    // 这里的列名同样来自代码常量，不是前端输入
    setParts.push(item.column + ' = ?');
    params.push(item.value);
  }

  const whereParts = ['id = ?', 'status IN (' + fromList.map(() => '?').join(', ') + ')'];
  params.push(opts.orderId, ...fromList);

  for (const rawWhere of opts.extraWhere || []) {
    // 只允许后端写死的条件片段（例如 user_id = ? 由 extraWhereParams 提供参数）
    whereParts.push(rawWhere);
  }

  params.push(...(opts.extraWhereParams || []));

  const [result] = await conn.execute(
    'UPDATE orders SET ' + setParts.join(', ') + ' WHERE ' + whereParts.join(' AND '),
    params
  );

  if (result.affectedRows === 0) {
    // 状态没变成功，绝不写日志
    return { ok: false };
  }

  await insertOrderStatusLog(conn, {
    orderId: opts.orderId,
    fromStatus: fromList.length === 1 ? fromList[0] : null,
    toStatus: opts.toStatus,
    actorType: opts.actorType,
    actorId: opts.actorId,
    reason: opts.reason
  });

  return { ok: true };
}

function buildStatusTimeline(rows) {
  return (rows || []).map((row) => ({
    // 时间线需要稳定主键：小程序 wx:key 用记录 id（没有 id 时退化到 created_at）
    id: row.id === undefined || row.id === null ? row.created_at : row.id,
    to_status: row.to_status,
    status_text: orderStatusText(row.to_status),
    reason: row.reason || null,
    reason_text: row.reason ? CANCEL_REASON_TEXT[row.reason] || null : null,
    actor_type: row.actor_type,
    actor_text: ORDER_ACTOR_TEXT[row.actor_type] || row.actor_type,
    created_at: row.created_at
  }));
}

module.exports = {
  ORDER_STATUS_PENDING_PAYMENT,
  ACTOR_TYPES,
  STATUS_TOUCH_COLUMNS,
  ORDER_ALLOWED_TRANSITIONS,
  isAllowedTransition,
  CANCEL_REASON_CUSTOMER,
  CANCEL_REASON_PAYMENT_TIMEOUT,
  CANCEL_REASON_CUSTOMER_PAID_CANCEL,
  CANCEL_REASON_MERCHANT_REJECTED,
  CANCEL_REASON_CUSTOMER_REQUEST_APPROVED,
  CANCEL_REASON_TEXT,
  ORDER_ACTOR_TEXT,
  ORDER_STATUS_TEXT,
  orderStatusText,
  insertOrderStatusLog,
  changeOrderStatus,
  buildStatusTimeline
};
