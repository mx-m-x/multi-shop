// 商家资格：只有 merchants.status = 'approved' 能进商家接口，身份只来自 token。

const pool = require('../db');

async function findMerchantByUserId(userId) {
  const [rows] = await pool.execute(
    'SELECT id, user_id, name, status, reject_reason, reviewed_at FROM merchants WHERE user_id = ? LIMIT 1',
    [userId]
  );

  return rows.length > 0 ? rows[0] : null;
}

async function requireApprovedMerchant(req, res, next) {
  try {
    const merchant = await findMerchantByUserId(req.user.id);

    if (!merchant) {
      return res.status(403).json({
        code: 403,
        message: '当前账号还不是商家，请先提交商家申请',
        data: null
      });
    }

    if (merchant.status === 'pending') {
      return res.status(403).json({
        code: 403,
        message: '商家申请正在审核中，暂时无法使用商家功能',
        data: null
      });
    }

    if (merchant.status === 'rejected') {
      return res.status(403).json({
        code: 403,
        message: '商家申请未通过审核，暂时无法使用商家功能',
        data: null
      });
    }

    if (merchant.status !== 'approved') {
      return res.status(403).json({ code: 403, message: '商家状态异常', data: null });
    }

    req.merchant = merchant;
    next();
  } catch (error) {
    console.error(error);
    res.status(500).json({ code: 500, message: '服务器错误', data: null });
  }
}

module.exports = { findMerchantByUserId, requireApprovedMerchant };
