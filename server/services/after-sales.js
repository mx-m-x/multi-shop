// 售后申请（本轮只有一种类型：cancel_full = 取消整单并全额退款）。
//
// 边界（改这里之前先读 README 第二十三章）：
//   1. 只覆盖「商家已接单、骑手还没接单」这段窗口：orders.status 为 preparing 或
//      ready_for_pickup。其它状态各有各的既有流程，不要在这里兜底。
//   2. 「审核中」不是订单状态：orders.status 保持 preparing / ready_for_pickup，
//      只多一条 after_sales(status='pending')。所以 orders 不需要中间态。
//   3. 待审核期间：商家不能点「制作完成」、骑手不能抢单、顾客不能重复申请。
//      这三处校验都读这张表，不靠前端。
//   4. 同意 = 订单 cancelled + 一笔全额退款（复用 services/refunds.js），
//      金额只取订单实付快照，反向账务口径与「接单前全额退款」完全一致。
//   5. 拒绝 = 订单不动，只把申请置为 rejected 并记录理由；之后商家可以继续推进、
//      骑手可以正常抢单。
//   6. 本轮不做部分退款、顾客撤回申请、管理员强制同意/强制退款。

const AFTER_SALE_TYPE_CANCEL_FULL = 'cancel_full';

const AFTER_SALE_TYPE_VALUES = [AFTER_SALE_TYPE_CANCEL_FULL];

const AFTER_SALE_TYPE_TEXT = {
  cancel_full: '取消整单并全额退款'
};

const AFTER_SALE_STATUS_PENDING = 'pending';

const AFTER_SALE_STATUS_APPROVED = 'approved';

const AFTER_SALE_STATUS_REJECTED = 'rejected';

const AFTER_SALE_STATUS_VALUES = [
  AFTER_SALE_STATUS_PENDING,
  AFTER_SALE_STATUS_APPROVED,
  AFTER_SALE_STATUS_REJECTED
];

const AFTER_SALE_STATUS_TEXT = {
  pending: '待商家审核',
  approved: '商家已同意取消',
  rejected: '商家已拒绝取消'
};

// 只有这两种订单状态可以发起取消申请
const AFTER_SALE_APPLICABLE_ORDER_STATUSES = ['preparing', 'ready_for_pickup'];

// 不允许发起时给顾客的说明（按订单状态一一对应，避免一句笼统的「不能取消」）
const AFTER_SALE_BLOCKED_MESSAGE = {
  pending_payment: '订单还未支付，请直接取消订单',
  paid_pending_accept: '商家还没接单，可以直接取消订单',
  rider_accepted: '骑手已接单，请联系平台处理',
  delivering: '骑手正在配送，请联系平台处理',
  delivered: '订单已送达，请联系平台处理售后',
  completed: '订单已完成，请联系平台处理售后',
  cancelled: '订单已取消，不能重复申请'
};

const AFTER_SALE_REASON_MAX_LENGTH = 255;

const AFTER_SALE_NOTE_MAX_LENGTH = 255;

// 顾客页面上「审核中」的统一文案
const AFTER_SALE_PENDING_TEXT = '取消申请审核中';

function isValidType(value) {
  return AFTER_SALE_TYPE_VALUES.indexOf(value) >= 0;
}

function isValidStatus(value) {
  return AFTER_SALE_STATUS_VALUES.indexOf(value) >= 0;
}

function typeText(type) {
  return AFTER_SALE_TYPE_TEXT[type] || '取消申请';
}

function statusText(status) {
  return AFTER_SALE_STATUS_TEXT[status] || '未知状态';
}

function isApplicableOrderStatus(status) {
  return AFTER_SALE_APPLICABLE_ORDER_STATUSES.indexOf(status) >= 0;
}

const AFTER_SALE_FIELDS =
  'id, order_id, type, status, reason, merchant_note, requested_by, reviewed_by, refund_id, ' +
  'created_at, reviewed_at, updated_at';

// 待审核申请：申请/审核/抢单/制作完成四处都用它做互斥判断
async function findPendingByOrder(executor, orderId, options) {
  const opts = options || {};
  const suffix = opts.forUpdate ? ' FOR UPDATE' : '';
  const [rows] = await executor.execute(
    "SELECT " + AFTER_SALE_FIELDS + " FROM after_sales WHERE order_id = ? AND status = 'pending' LIMIT 1" + suffix,
    [orderId]
  );

  return rows.length > 0 ? rows[0] : null;
}

async function findById(executor, afterSaleId, options) {
  const opts = options || {};
  const suffix = opts.forUpdate ? ' FOR UPDATE' : '';
  const [rows] = await executor.execute(
    'SELECT ' + AFTER_SALE_FIELDS + ' FROM after_sales WHERE id = ? LIMIT 1' + suffix,
    [afterSaleId]
  );

  return rows.length > 0 ? rows[0] : null;
}

// 最新一条申请（含已同意/已拒绝），用于详情页展示
async function findLatestByOrder(executor, orderId) {
  const [rows] = await executor.execute(
    'SELECT ' + AFTER_SALE_FIELDS + ' FROM after_sales WHERE order_id = ? ORDER BY id DESC LIMIT 1',
    [orderId]
  );

  return rows.length > 0 ? rows[0] : null;
}

async function countPendingForMerchant(executor, merchantId) {
  const [rows] = await executor.execute(
    'SELECT COUNT(*) AS n FROM after_sales a ' +
      'INNER JOIN orders o ON o.id = a.order_id ' +
      'INNER JOIN shops s ON s.id = o.shop_id ' +
      "WHERE s.merchant_id = ? AND a.status = 'pending'",
    [merchantId]
  );

  return Number(rows[0] ? rows[0].n : 0) || 0;
}

// 顾客 / 商家共用的视图：没有内部 id、没有管理员信息
function toAfterSaleView(row) {
  if (!row) {
    return null;
  }

  return {
    id: row.id,
    order_id: row.order_id,
    type: row.type,
    type_text: typeText(row.type),
    status: row.status,
    status_text: statusText(row.status),
    is_pending: row.status === AFTER_SALE_STATUS_PENDING,
    // 顾客填写的原因：商家要看到；顾客自己也能看到
    reason: row.reason || '',
    // 商家的拒绝理由：顾客要看得到（同意时这里是空的）
    merchant_note: row.merchant_note || '',
    refund_id: row.refund_id === undefined || row.refund_id === null ? null : Number(row.refund_id),
    created_at: row.created_at,
    reviewed_at: row.reviewed_at
  };
}

// 管理端视图：不返回申请人的手机号等敏感信息，只给排查需要的字段
function toAdminAfterSaleView(row, options) {
  const opts = options || {};
  const view = toAfterSaleView(row);

  if (!view) {
    return null;
  }

  return Object.assign(view, {
    requested_by: row.requested_by,
    requested_by_name: opts.requestedByName || '',
    reviewed_by: row.reviewed_by === undefined || row.reviewed_by === null ? null : Number(row.reviewed_by),
    reviewed_by_name: opts.reviewedByName || '',
    // 管理端只读：这里没有任何「强制同意 / 强制退款」能力，也不返回申请人手机号
    read_only: true
  });
}

module.exports = {
  AFTER_SALE_TYPE_CANCEL_FULL,
  AFTER_SALE_TYPE_VALUES,
  AFTER_SALE_TYPE_TEXT,
  AFTER_SALE_STATUS_PENDING,
  AFTER_SALE_STATUS_APPROVED,
  AFTER_SALE_STATUS_REJECTED,
  AFTER_SALE_STATUS_VALUES,
  AFTER_SALE_STATUS_TEXT,
  AFTER_SALE_APPLICABLE_ORDER_STATUSES,
  AFTER_SALE_BLOCKED_MESSAGE,
  AFTER_SALE_REASON_MAX_LENGTH,
  AFTER_SALE_NOTE_MAX_LENGTH,
  AFTER_SALE_PENDING_TEXT,
  AFTER_SALE_FIELDS,
  isValidType,
  isValidStatus,
  typeText,
  statusText,
  isApplicableOrderStatus,
  findPendingByOrder,
  findById,
  findLatestByOrder,
  countPendingForMerchant,
  toAfterSaleView,
  toAdminAfterSaleView
};
