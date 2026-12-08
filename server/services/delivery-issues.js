// 配送异常：骑手上报 + 管理端人工处理记录。
//
// 这个模块只做「记录」，永远不碰订单：
//   不取消订单、不退款、不改派骑手、不改配送状态、不改费用快照、不动退款记录。
// 任何想在这里顺手改 orders 的念头都要先回到需求确认——本轮明确不做自动化处置。
//
// 状态机（只有三条边）：
//   open --管理员标记处理中--> processing
//   open / processing --管理员填写处理结果--> resolved
//   resolved 是终点：不允许重复处理，也不允许改处理结果；
//   同一订单再出问题只能是「新建一条记录」，历史记录全部保留。

const { maskRiderPhone } = require('../middleware/rider');

const ISSUE_STATUS_OPEN = 'open';

const ISSUE_STATUS_PROCESSING = 'processing';

const ISSUE_STATUS_RESOLVED = 'resolved';

const ISSUE_STATUS_VALUES = [ISSUE_STATUS_OPEN, ISSUE_STATUS_PROCESSING, ISSUE_STATUS_RESOLVED];

const ISSUE_STATUS_TEXT = {
  open: '待处理',
  processing: '处理中',
  resolved: '已处理完成'
};

// 未解决 = 还占着「同一订单只能有一条未解决异常」这个名额
const ISSUE_ACTIVE_STATUSES = [ISSUE_STATUS_OPEN, ISSUE_STATUS_PROCESSING];

const ISSUE_TYPE_MERCHANT_NOT_READY = 'merchant_not_ready';

const ISSUE_TYPE_CUSTOMER_UNREACHABLE = 'customer_unreachable';

const ISSUE_TYPE_ADDRESS_PROBLEM = 'address_problem';

const ISSUE_TYPE_FOOD_DAMAGED = 'food_damaged';

const ISSUE_TYPE_OTHER = 'other';

const ISSUE_TYPE_VALUES = [
  ISSUE_TYPE_MERCHANT_NOT_READY,
  ISSUE_TYPE_CUSTOMER_UNREACHABLE,
  ISSUE_TYPE_ADDRESS_PROBLEM,
  ISSUE_TYPE_FOOD_DAMAGED,
  ISSUE_TYPE_OTHER
];

const ISSUE_TYPE_TEXT = {
  merchant_not_ready: '商家未出餐或无法取餐',
  customer_unreachable: '联系不上顾客',
  address_problem: '地址不清或无法找到交付位置',
  food_damaged: '包装或食品异常',
  other: '其他异常'
};

// 允许上报的订单状态：骑手已经接单、还没送达
const ISSUE_ORDER_STATUSES = ['rider_accepted', 'delivering'];

const ISSUE_DESCRIPTION_MAX_LENGTH = 500;

const ISSUE_ADMIN_NOTE_MAX_LENGTH = 500;

// 顾客端只允许看到一句通用提示：不下发异常类型、处理备注、管理员或骑手信息
const CUSTOMER_ISSUE_NOTICE = '配送异常，平台正在处理';

// 骑手端已有未解决异常时的提示
const RIDER_ACTIVE_ISSUE_HINT = '异常已上报，请按平台处理结果操作';

function isValidIssueType(value) {
  return ISSUE_TYPE_VALUES.indexOf(value) >= 0;
}

function isValidIssueStatus(value) {
  return ISSUE_STATUS_VALUES.indexOf(value) >= 0;
}

function issueTypeText(type) {
  return ISSUE_TYPE_TEXT[type] || '未知异常';
}

function issueStatusText(status) {
  return ISSUE_STATUS_TEXT[status] || '未知状态';
}

// 只有「其他异常」强制要求填说明，其余类型可留空
function requiresDescription(issueType) {
  return issueType === ISSUE_TYPE_OTHER;
}

function isActiveStatus(status) {
  return ISSUE_ACTIVE_STATUSES.indexOf(status) >= 0;
}

// 手机号脱敏：13912345678 -> 139****5678
function maskPhone(phone) {
  return maskRiderPhone(phone);
}

// 地址脱敏：只留前 6 个字，其余用 *** 代替（完整地址请走「订单排查」并留审计）
function maskAddress(address) {
  const text = typeof address === 'string' ? address.trim() : '';

  if (text === '') {
    return '';
  }

  const chars = Array.from(text);

  if (chars.length <= 6) {
    return chars.slice(0, 2).join('') + '***';
  }

  return chars.slice(0, 6).join('') + '***';
}

const ISSUE_FIELDS =
  'id, order_id, rider_user_id, issue_type, description, status, admin_note, ' +
  'processed_by, processed_at, resolved_by, resolved_at, created_at, updated_at';

async function findIssueById(executor, issueId, options) {
  const opts = options || {};
  const suffix = opts.forUpdate ? ' FOR UPDATE' : '';
  const [rows] = await executor.execute(
    'SELECT ' + ISSUE_FIELDS + ' FROM delivery_issues WHERE id = ? LIMIT 1' + suffix,
    [issueId]
  );

  return rows.length > 0 ? rows[0] : null;
}

async function findActiveIssueByOrder(executor, orderId, options) {
  const opts = options || {};
  const suffix = opts.forUpdate ? ' FOR UPDATE' : '';
  const placeholders = ISSUE_ACTIVE_STATUSES.map(() => '?').join(', ');
  const [rows] = await executor.execute(
    'SELECT ' + ISSUE_FIELDS + ' FROM delivery_issues WHERE order_id = ? AND status IN (' +
      placeholders +
      ') LIMIT 1' + suffix,
    [orderId, ...ISSUE_ACTIVE_STATUSES]
  );

  return rows.length > 0 ? rows[0] : null;
}

// 骑手端视图：只给自己看，不含任何管理员内部信息（admin_note、processed_by 等不给骑手）
function toRiderIssueView(row) {
  if (!row) {
    return null;
  }

  return {
    id: row.id,
    order_id: row.order_id,
    issue_type: row.issue_type,
    issue_type_text: issueTypeText(row.issue_type),
    description: row.description || '',
    status: row.status,
    status_text: issueStatusText(row.status),
    is_active: isActiveStatus(row.status),
    hint: isActiveStatus(row.status) ? RIDER_ACTIVE_ISSUE_HINT : '',
    created_at: row.created_at,
    updated_at: row.updated_at
  };
}

// 顾客端只有这一句提示：没有类型、没有备注、没有管理员与骑手信息
function toCustomerIssueNotice(activeRow) {
  if (!activeRow || !isActiveStatus(activeRow.status)) {
    return null;
  }

  return { notice: CUSTOMER_ISSUE_NOTICE };
}

// 管理端列表行：刻意不含手机号、详细地址与任何凭据
function toAdminIssueListRow(row) {
  return {
    id: row.id,
    order_id: row.order_id,
    order_no: row.order_no || '',
    shop_name: row.shop_name || '',
    order_status: row.order_status || '',
    order_status_text: row.order_status_text || '',
    rider_user_id: row.rider_user_id,
    rider_display_name: row.rider_display_name || row.rider_nickname || '',
    issue_type: row.issue_type,
    issue_type_text: issueTypeText(row.issue_type),
    description: row.description || '',
    status: row.status,
    status_text: issueStatusText(row.status),
    is_active: isActiveStatus(row.status),
    created_at: row.created_at,
    processed_at: row.processed_at,
    resolved_at: row.resolved_at
  };
}

// 管理端详情：补上脱敏后的手机号与地址，以及处理痕迹
function toAdminIssueDetail(row) {
  const detail = toAdminIssueListRow(row);

  return Object.assign(detail, {
    admin_note: row.admin_note || '',
    customer_phone_masked: maskPhone(row.receiver_phone || ''),
    delivery_address_masked: maskAddress(row.delivery_address || ''),
    processed_by: row.processed_by,
    processed_by_name: row.processed_by_name || '',
    resolved_by: row.resolved_by,
    resolved_by_name: row.resolved_by_name || '',
    // 明确告诉前端：本页只有人工处理记录，没有任何自动处置能力
    automation: {
      cancels_order: false,
      refunds_money: false,
      reassigns_rider: false,
      changes_order_status: false
    }
  });
}

module.exports = {
  ISSUE_STATUS_OPEN,
  ISSUE_STATUS_PROCESSING,
  ISSUE_STATUS_RESOLVED,
  ISSUE_STATUS_VALUES,
  ISSUE_STATUS_TEXT,
  ISSUE_ACTIVE_STATUSES,
  ISSUE_TYPE_MERCHANT_NOT_READY,
  ISSUE_TYPE_CUSTOMER_UNREACHABLE,
  ISSUE_TYPE_ADDRESS_PROBLEM,
  ISSUE_TYPE_FOOD_DAMAGED,
  ISSUE_TYPE_OTHER,
  ISSUE_TYPE_VALUES,
  ISSUE_TYPE_TEXT,
  ISSUE_ORDER_STATUSES,
  ISSUE_DESCRIPTION_MAX_LENGTH,
  ISSUE_ADMIN_NOTE_MAX_LENGTH,
  CUSTOMER_ISSUE_NOTICE,
  RIDER_ACTIVE_ISSUE_HINT,
  ISSUE_FIELDS,
  isValidIssueType,
  isValidIssueStatus,
  issueTypeText,
  issueStatusText,
  requiresDescription,
  isActiveStatus,
  maskPhone,
  maskAddress,
  findIssueById,
  findActiveIssueByOrder,
  toRiderIssueView,
  toCustomerIssueNotice,
  toAdminIssueListRow,
  toAdminIssueDetail
};
