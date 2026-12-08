// 个人资料：本人维护自己的手机号（超管开店/绑商家时需要按手机号找账号）。
//
// 边界：
//   1. 只允许改「自己的」手机号：用户身份来自 token，请求体里的 user_id 一律不读。
//   2. 手机号 11 位、以 1[3-9] 开头（与骑手申请、后台绑商家同一套规则）。
//   3. 唯一冲突返回 409，不覆盖别人的手机号。
//   4. 写审计日志，detail 里只放脱敏手机号，不写完整号码。

const { pool } = { pool: require('../db') };
const { requireAuth } = require('../middleware/auth');
const { normalizeText } = require('../lib/text');
const { sendBadRequest } = require('../lib/errors');
const { insertAuditLog } = require('../services/audit');
const { maskRiderPhone } = require('../middleware/rider');

// 与 routes/super-admin-shops.js 里的 PHONE_PATTERN 保持一致
const PHONE_PATTERN = /^1[3-9]\d{9}$/;

function register(app) {
  // 修改自己的手机号
  app.patch('/api/users/me/phone', requireAuth, async (req, res) => {
    const userId = req.user.id;
    const body = req.body || {};
    const phone = normalizeText(body.phone);

    if (phone === '') {
      return sendBadRequest(res, '请填写手机号');
    }

    if (!PHONE_PATTERN.test(phone)) {
      return sendBadRequest(res, '手机号格式不正确，请填写 11 位中国大陆手机号');
    }

    try {
      // 唯一冲突先查一次，给出明确 409（并发下仍有唯一索引兜底）
      const [conflictRows] = await pool.execute(
        'SELECT id FROM users WHERE phone = ? AND id <> ? LIMIT 1',
        [phone, userId]
      );

      if (conflictRows.length > 0) {
        return res.status(409).json({
          code: 409,
          message: '该手机号已被其他账号绑定，请更换或联系平台',
          data: { error_code: 'PHONE_ALREADY_USED' }
        });
      }

      try {
        await pool.execute('UPDATE users SET phone = ? WHERE id = ?', [phone, userId]);
      } catch (error) {
        if (error && error.code === 'ER_DUP_ENTRY') {
          return res.status(409).json({
            code: 409,
            message: '该手机号已被其他账号绑定，请更换或联系平台',
            data: { error_code: 'PHONE_ALREADY_USED' }
          });
        }

        throw error;
      }

      // 审计只记脱敏号码，够人工核对即可
      await insertAuditLog(pool, {
        actorUserId: userId,
        action: 'user:profile-phone',
        targetType: 'user',
        targetId: userId,
        reason: null,
        req,
        detail: { phone_masked: maskRiderPhone(phone) }
      });

      res.json({
        code: 0,
        message: '手机号已更新',
        data: { phone }
      });
    } catch (error) {
      console.error(error);
      res.status(500).json({ code: 500, message: '服务器错误', data: null });
    }
  });
}

module.exports = { register, PHONE_PATTERN };
