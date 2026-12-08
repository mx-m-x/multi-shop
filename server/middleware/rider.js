// 骑手资格四种状态的唯一判定处：抢新单必须 approved，履约允许 approved 与 suspended。
// 每次请求都现场查库，不信任前端缓存；手机号输出一律脱敏。

const pool = require('../db');
const { requireAuth } = require('./auth');

const RIDER_ORDER_FIELDS =
  'o.id, o.order_no, o.shop_id, o.shop_name, o.total_cents, o.rider_fee_cents, o.status, o.created_at, ' +
  'o.delivery_address, s.address AS shop_address, ' +
  'COALESCE((SELECT SUM(oi.quantity) FROM order_items oi WHERE oi.order_id = o.id), 0) AS item_count';

const RIDER_ACTIVE_STATUSES = ['rider_accepted', 'delivering', 'delivered'];

const RIDER_OCCUPYING_STATUSES = ['rider_accepted', 'delivering'];

const DEFAULT_MAX_ACTIVE_ORDERS = 6;

const RIDER_STATUS_PENDING = 'pending';

const RIDER_STATUS_APPROVED = 'approved';

const RIDER_STATUS_REJECTED = 'rejected';

const RIDER_STATUS_SUSPENDED = 'suspended';

const RIDER_STATUS_VALUES = [
  RIDER_STATUS_PENDING,
  RIDER_STATUS_APPROVED,
  RIDER_STATUS_REJECTED,
  RIDER_STATUS_SUSPENDED
];

const RIDER_STATUS_TEXT = {
  pending: '审核中',
  approved: '可接单',
  rejected: '已驳回',
  suspended: '已暂停接单'
};

const RIDER_WORKING_STATUSES = [RIDER_STATUS_APPROVED, RIDER_STATUS_SUSPENDED];

const RIDER_PHONE_PATTERN = /^1[3-9]\d{9}$/;

const RIDER_PHONE_MAX_LENGTH = 20;

const RIDER_DISPLAY_NAME_MAX_LENGTH = 20;

const RIDER_REJECT_REASON_MAX_LENGTH = 255;

const RIDER_PROFILE_FIELDS =
  'user_id, status, max_active_orders, phone, display_name, reject_reason, ' +
  'reviewed_by, reviewed_at, applied_at, created_at';

// 可接订单池的地址脱敏：只给到「楼栋/区域」级，接单后才给完整门牌。
// 例：南区3号楼2单元501 → 南区3号楼2单元 ***
//     XX路88号          → XX路88号 ***
const POOL_ADDRESS_MARKERS = ['号楼', '栋', '幢', '单元', '号', '路', '街', '区', '苑'];

function maskPoolAddress(address) {
  const text = typeof address === 'string' ? address.trim() : '';

  if (text === '') {
    return '';
  }

  let cut = -1;

  POOL_ADDRESS_MARKERS.forEach((marker) => {
    const index = text.lastIndexOf(marker);

    if (index >= 0) {
      cut = Math.max(cut, index + marker.length);
    }
  });

  if (cut > 0) {
    return text.slice(0, cut) + ' ***';
  }

  const chars = Array.from(text);

  if (chars.length <= 6) {
    return chars.slice(0, Math.max(2, chars.length - 1)).join('') + '***';
  }

  return chars.slice(0, 6).join('') + ' ***';
}

function maskRiderPhone(phone) {
  const text = typeof phone === 'string' ? phone.trim() : '';

  if (text === '') {
    return '';
  }

  if (text.length < 7) {
    return '***';
  }

  return text.slice(0, 3) + '****' + text.slice(-4);
}

function riderQualification(status) {
  return {
    can_accept: status === RIDER_STATUS_APPROVED,
    can_finish_existing: RIDER_WORKING_STATUSES.indexOf(status) >= 0
  };
}

function toSafeRiderProfile(row, options) {
  const opts = options || {};
  const qualify = riderQualification(row.status);

  return {
    user_id: row.user_id,
    status: row.status,
    status_text: RIDER_STATUS_TEXT[row.status] || '未知状态',
    can_accept: qualify.can_accept,
    can_finish_existing: qualify.can_finish_existing,
    phone: opts.maskedPhone ? maskRiderPhone(row.phone) : row.phone || '',
    display_name: row.display_name || '',
    reject_reason: row.reject_reason || '',
    max_active_orders: row.max_active_orders,
    applied_at: row.applied_at,
    reviewed_at: row.reviewed_at,
    created_at: row.created_at
  };
}

async function findRiderProfile(userId, executor) {
  const runner = executor || pool;
  const [rows] = await runner.execute(
    'SELECT ' + RIDER_PROFILE_FIELDS + ' FROM rider_profiles WHERE user_id = ? LIMIT 1',
    [userId]
  );

  return rows.length > 0 ? rows[0] : null;
}

const RIDER_BLOCK_MESSAGES = {
  pending: {
    error_code: 'RIDER_PENDING',
    message: '骑手申请正在审核中，暂时不能接单'
  },
  rejected: {
    error_code: 'RIDER_REJECTED',
    message: '骑手申请已被驳回，请修改后重新提交申请'
  },
  suspended: {
    error_code: 'RIDER_SUSPENDED',
    message: '骑手接单资格已被暂停，暂时不能接新订单'
  }
};

function sendRiderQualificationError(res, profile) {
  const status = profile ? profile.status : null;
  const info = status ? RIDER_BLOCK_MESSAGES[status] : null;

  return res.status(403).json({
    code: 403,
    message: info ? info.message : '请先提交骑手申请，审核通过后才能接单',
    data: {
      error_code: info ? info.error_code : 'RIDER_NOT_APPLIED',
      rider_status: status
    }
  });
}

function requireRiderMember(req, res, next) {
  requireAuth(req, res, (authError) => {
    if (authError) {
      next(authError);
      return;
    }

    findRiderProfile(req.user.id, pool)
      .then((profile) => {
        if (!profile) {
          return sendRiderQualificationError(res, null);
        }

        if (RIDER_WORKING_STATUSES.indexOf(profile.status) === -1) {
          return sendRiderQualificationError(res, profile);
        }

        req.rider_user_id = req.user.id;
        req.riderProfile = profile;
        next();
      })
      .catch((error) => {
        console.error(error);
        res.status(500).json({ code: 500, message: '服务器错误', data: null });
      });
  });
}

function requireApprovedRider(req, res, next) {
  requireAuth(req, res, (authError) => {
    if (authError) {
      next(authError);
      return;
    }

    findRiderProfile(req.user.id, pool)
      .then((profile) => {
        if (!profile || profile.status !== RIDER_STATUS_APPROVED) {
          return sendRiderQualificationError(res, profile);
        }

        req.rider_user_id = req.user.id;
        req.riderProfile = profile;
        next();
      })
      .catch((error) => {
        console.error(error);
        res.status(500).json({ code: 500, message: '服务器错误', data: null });
      });
  });
}

module.exports = {
  RIDER_ORDER_FIELDS,
  RIDER_ACTIVE_STATUSES,
  RIDER_OCCUPYING_STATUSES,
  DEFAULT_MAX_ACTIVE_ORDERS,
  RIDER_STATUS_PENDING,
  RIDER_STATUS_APPROVED,
  RIDER_STATUS_REJECTED,
  RIDER_STATUS_SUSPENDED,
  RIDER_STATUS_VALUES,
  RIDER_STATUS_TEXT,
  RIDER_WORKING_STATUSES,
  RIDER_PHONE_PATTERN,
  RIDER_PHONE_MAX_LENGTH,
  RIDER_DISPLAY_NAME_MAX_LENGTH,
  RIDER_REJECT_REASON_MAX_LENGTH,
  RIDER_PROFILE_FIELDS,
  maskRiderPhone,
  maskPoolAddress,
  riderQualification,
  toSafeRiderProfile,
  findRiderProfile,
  RIDER_BLOCK_MESSAGES,
  sendRiderQualificationError,
  requireRiderMember,
  requireApprovedRider
};
