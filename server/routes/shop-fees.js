// 平台费用规则管理（权限码 order:fee:manage）。
//
// 职责边界：
//   - 配送费 delivery_fee、抽佣比例 commission_rate_bp、骑手配送费 rider_fee 由平台管理员设置；
//   - 包装费 packaging_fee 归商家，在 /api/merchant/shops 里改，这里不碰；
//   - 普通顾客、商家、骑手都没有 order:fee:manage，一律 403。
//
// 重要口径：
//   1. 规则只影响「之后新建的订单」。已创建订单的账务快照永不变（快照在 orders 表里）。
//   2. 配送费（顾客付）与骑手配送费（给骑手的单费）是两个不同的字段，分开存、分开改。
//   3. 每次修改都写审计日志，只记 shop_id 与前后数值，不记任何个人信息。

const { pool } = { pool: require('../db') };
const { requireAuth } = require('../middleware/auth');
const { requirePermission } = require('../middleware/rbac');
const { parsePositiveId } = require('../lib/ids');
const { parsePagination, buildPageResult } = require('../lib/pagination');
const { sendBadRequest } = require('../lib/errors');
const { normalizeText, countChars } = require('../lib/text');
const { insertAuditLog, AUDIT_REASON_MAX_LENGTH } = require('../services/audit');
const {
  parseCentsField,
  parseCommissionRateBp,
  COMMISSION_RATE_BP_MAX
} = require('../services/pricing');

const requireFeeManager = requirePermission('order:fee:manage');

// 平台费用规则列表：分页返回所有店铺的费用配置，方便管理员统一核对
function register(app) {
  app.get('/api/admin/shop-fees', requireAuth, requireFeeManager, async (req, res) => {
    const paging = parsePagination(req.query);

    if (!paging.ok) {
      return sendBadRequest(res, paging.message);
    }

    try {
      const [countRows] = await pool.execute('SELECT COUNT(*) AS total FROM shops');
      const total = Number(countRows[0].total) || 0;

      const [rows] = await pool.execute(
        'SELECT s.id, s.name, s.status, s.merchant_id, m.name AS merchant_name, ' +
          's.packaging_fee_cents, s.delivery_fee_cents, s.commission_rate_bp, s.rider_fee_cents ' +
          'FROM shops s LEFT JOIN merchants m ON m.id = s.merchant_id ' +
          'ORDER BY s.id ASC LIMIT ' + paging.pageSize + ' OFFSET ' + paging.offset
      );

      const list = rows.map((row) => ({
        shop_id: row.id,
        shop_name: row.name,
        shop_status: row.status,
        merchant_id: row.merchant_id,
        merchant_name: row.merchant_name,
        // 包装费归商家，这里只展示
        packaging_fee_cents: Number(row.packaging_fee_cents || 0),
        // 下面三项是平台规则，管理员可改
        delivery_fee_cents: Number(row.delivery_fee_cents || 0),
        commission_rate_bp: Number(row.commission_rate_bp || 0),
        rider_fee_cents: Number(row.rider_fee_cents || 0)
      }));

      res.json({
        code: 0,
        message: '成功',
        data: Object.assign({}, buildPageResult(list, paging.page, paging.pageSize, total), {
          commission_rate_bp_max: COMMISSION_RATE_BP_MAX
        })
      });
    } catch (error) {
      console.error(error);
      res.status(500).json({ code: 500, message: '服务器错误', data: null });
    }
  });

  // 修改某店铺的平台费用规则。
  // 只接受 delivery_fee_cents / commission_rate_bp / rider_fee_cents 三项：
  //   - 传了就校验（非负整数分 / 0—10000 基点），不合法直接 400；
  //   - 不传就保持库里原值；
  //   - 包装费、店铺名等其他字段一律不读。
  app.patch(
    '/api/admin/shops/:id/fee-rules',
    requireAuth,
    requireFeeManager,
    async (req, res) => {
      const shopId = parsePositiveId(req.params.id);

      if (shopId === null) {
        return sendBadRequest(res, '店铺 id 不合法');
      }

      const body = req.body || {};
      const reason = normalizeText(body.reason);

      if (countChars(reason) > AUDIT_REASON_MAX_LENGTH) {
        return sendBadRequest(res, '操作原因不能超过' + AUDIT_REASON_MAX_LENGTH + '个字符');
      }

      const deliveryFee = parseCentsField(body.delivery_fee_cents, '配送费');

      if (!deliveryFee.ok) {
        return sendBadRequest(res, deliveryFee.message);
      }

      const riderFee = parseCentsField(body.rider_fee_cents, '骑手配送费');

      if (!riderFee.ok) {
        return sendBadRequest(res, riderFee.message);
      }

      const commissionRate = parseCommissionRateBp(body.commission_rate_bp);

      if (!commissionRate.ok) {
        return sendBadRequest(res, commissionRate.message);
      }

      if (deliveryFee.value === null && riderFee.value === null && commissionRate.value === null) {
        return sendBadRequest(res, '至少需要提交配送费、抽佣比例或骑手配送费中的一项');
      }

      let conn = null;

      try {
        conn = await pool.getConnection();
        await conn.beginTransaction();

        // 锁住店铺行：与下单事务用同一把锁，避免「改规则」和「下单」互相读到中间态
        const [rows] = await conn.execute(
          'SELECT id, name, packaging_fee_cents, delivery_fee_cents, commission_rate_bp, rider_fee_cents ' +
            'FROM shops WHERE id = ? FOR UPDATE',
          [shopId]
        );

        if (rows.length === 0) {
          await conn.rollback();
          return res.status(404).json({ code: 404, message: '店铺不存在', data: null });
        }

        const before = rows[0];
        const nextDelivery = deliveryFee.value === null ? before.delivery_fee_cents : deliveryFee.value;
        const nextCommission =
          commissionRate.value === null ? before.commission_rate_bp : commissionRate.value;
        const nextRiderFee = riderFee.value === null ? before.rider_fee_cents : riderFee.value;

        // 显式列出可更新字段：包装费与店铺信息不在其中
        await conn.execute(
          'UPDATE shops SET delivery_fee_cents = ?, commission_rate_bp = ?, rider_fee_cents = ? WHERE id = ?',
          [nextDelivery, nextCommission, nextRiderFee, shopId]
        );

        await insertAuditLog(conn, {
          actorUserId: req.user.id,
          action: 'shop:fee-rules',
          targetType: 'shop',
          targetId: shopId,
          reason: reason === '' ? null : reason,
          req,
          detail: {
            // 只记店铺 id 与前后数值，不记商家个人信息
            from: {
              delivery_fee_cents: Number(before.delivery_fee_cents || 0),
              commission_rate_bp: Number(before.commission_rate_bp || 0),
              rider_fee_cents: Number(before.rider_fee_cents || 0)
            },
            to: {
              delivery_fee_cents: Number(nextDelivery || 0),
              commission_rate_bp: Number(nextCommission || 0),
              rider_fee_cents: Number(nextRiderFee || 0)
            }
          }
        });

        await conn.commit();

        res.json({
          code: 0,
          message: '已保存费用规则',
          data: {
            shop_id: shopId,
            // 包装费归商家，接口原样回显，方便管理员确认自己没动它
            packaging_fee_cents: Number(before.packaging_fee_cents || 0),
            delivery_fee_cents: Number(nextDelivery || 0),
            commission_rate_bp: Number(nextCommission || 0),
            rider_fee_cents: Number(nextRiderFee || 0),
            // 只影响之后的新订单
            affects: 'new_orders_only'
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

        console.error(error);
        res.status(500).json({ code: 500, message: '服务器错误', data: null });
      } finally {
        if (conn) {
          conn.release();
        }
      }
    }
  );
}

module.exports = { register };
