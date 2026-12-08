// 骑手上报配送异常 + 查看自己上报的异常。
//
// 边界（与需求一致，改之前先读）：
//   1. 只有「当前订单分配的骑手」能上报，身份完全来自 token，请求体里的
//      rider_user_id / 状态 / 处理备注一律不读。
//   2. 只有 rider_accepted / delivering 两种状态可以上报。
//   3. 同一订单已有 open / processing 异常时，直接返回那条记录（幂等，不新增）。
//   4. resolved 之后再有新情况可以重新上报，历史记录保留。
//   5. suspended 骑手仍可上报：暂停只禁止抢新单，不影响手上已有的配送。
//   6. 上报不会改变订单状态、骑手归属、费用快照或退款记录——这里没有任何一条
//      写 orders / refund_requests 的语句，请勿添加。

const { pool } = { pool: require('../db') };
const { normalizeText, countChars } = require('../lib/text');
const { parsePositiveId } = require('../lib/ids');
const { sendBadRequest } = require('../lib/errors');
const { parsePagination, buildPageResult } = require('../lib/pagination');
const { orderStatusText } = require('../services/order-status');
const { requireRiderMember } = require('../middleware/rider');
const {
  ISSUE_STATUS_VALUES,
  ISSUE_TYPE_VALUES,
  ISSUE_ORDER_STATUSES,
  ISSUE_DESCRIPTION_MAX_LENGTH,
  isValidIssueType,
  requiresDescription,
  issueTypeText,
  issueStatusText,
  findActiveIssueByOrder,
  toRiderIssueView
} = require('../services/delivery-issues');

function register(app) {
  // ---------- 上报配送异常 ----------
  app.post('/api/rider/orders/:id/issues', requireRiderMember, async (req, res) => {
    const riderUserId = req.rider_user_id;
    const orderId = parsePositiveId(req.params.id);

    if (orderId === null) {
      return sendBadRequest(res, '订单 id 不合法');
    }

    const body = req.body || {};
    const issueType = normalizeText(body.issue_type);
    const description = normalizeText(body.description);

    if (!isValidIssueType(issueType)) {
      return sendBadRequest(
        res,
        '异常类型不合法，可选值：' + ISSUE_TYPE_VALUES.join('、')
      );
    }

    if (countChars(description) > ISSUE_DESCRIPTION_MAX_LENGTH) {
      return sendBadRequest(
        res,
        '异常说明不能超过 ' + ISSUE_DESCRIPTION_MAX_LENGTH + ' 个字符'
      );
    }

    if (requiresDescription(issueType) && description === '') {
      return sendBadRequest(res, '选择「其他异常」时必须填写异常说明');
    }

    let conn = null;

    try {
      conn = await pool.getConnection();
      await conn.beginTransaction();

      // 锁订单行：同一订单的并发上报在这里串行，配合唯一键双保险
      const [orderRows] = await conn.execute(
        'SELECT id, status, rider_id FROM orders WHERE id = ? FOR UPDATE',
        [orderId]
      );

      // 与取餐/送达保持一致的口径：不区分「订单不存在」和「不是你的单」
      if (orderRows.length === 0 || orderRows[0].rider_id !== riderUserId) {
        await conn.rollback();
        return res.status(403).json({
          code: 403,
          message: '订单不存在或不属于当前骑手',
          data: null
        });
      }

      const order = orderRows[0];

      if (ISSUE_ORDER_STATUSES.indexOf(order.status) === -1) {
        await conn.rollback();
        return res.status(409).json({
          code: 409,
          message: '当前订单状态为「' + orderStatusText(order.status) + '」，不能上报配送异常',
          data: { error_code: 'ORDER_STATUS_NOT_REPORTABLE', status: order.status }
        });
      }

      const existing = await findActiveIssueByOrder(conn, orderId, { forUpdate: true });

      if (existing) {
        await conn.rollback();
        // 幂等：不新增，把已有记录原样返回，前端据此提示「已上报过」
        return res.json({
          code: 0,
          message: '该订单已有未处理异常，已返回原记录',
          data: {
            issue: toRiderIssueView(existing),
            reused: true
          }
        });
      }

      let insertId = 0;

      try {
        const [result] = await conn.execute(
          'INSERT INTO delivery_issues (order_id, rider_user_id, issue_type, description, status, created_at) ' +
            "VALUES (?, ?, ?, ?, 'open', NOW())",
          [orderId, riderUserId, issueType, description]
        );
        insertId = result.insertId;
      } catch (error) {
        // 并发下另一请求已插入未解决异常：唯一键挡住，先回滚再走 pool 读最新已提交记录，
        // 避免在 REPEATABLE READ 快照里读不到刚提交的行而误抛 500
        if (error && error.code === 'ER_DUP_ENTRY') {
          await conn.rollback();

          const raced = await findActiveIssueByOrder(pool, orderId);

          if (raced) {
            return res.json({
              code: 0,
              message: '该订单已有未处理异常，已返回原记录',
              data: { issue: toRiderIssueView(raced), reused: true }
            });
          }
        }

        throw error;
      }

      const [createdRows] = await conn.execute(
        'SELECT id, order_id, rider_user_id, issue_type, description, status, created_at, updated_at ' +
          'FROM delivery_issues WHERE id = ? LIMIT 1',
        [insertId]
      );

      await conn.commit();

      res.json({
        code: 0,
        message: '已上报' + issueTypeText(issueType) + '，平台会尽快处理',
        data: {
          issue: toRiderIssueView(createdRows[0]),
          reused: false
        }
      });
    } catch (error) {
      if (conn) {
        try {
          await conn.rollback();
        } catch (rollbackError) {
          console.error('上报配送异常回滚失败：', rollbackError.code || rollbackError.message);
        }
      }

      console.error(error);
      res.status(500).json({ code: 500, message: '服务器错误', data: null });
    } finally {
      if (conn) {
        conn.release();
      }
    }
  });

  // ---------- 查看自己上报的异常 ----------
  app.get('/api/rider/issues', requireRiderMember, async (req, res) => {
    const riderUserId = req.rider_user_id;
    const paging = parsePagination(req.query);

    if (!paging.ok) {
      return sendBadRequest(res, paging.message);
    }

    const statusFilter = normalizeText(req.query && req.query.status);
    const where = ['i.rider_user_id = ?'];
    const params = [riderUserId];

    if (statusFilter !== '' && statusFilter !== 'all') {
      if (ISSUE_STATUS_VALUES.indexOf(statusFilter) === -1) {
        return sendBadRequest(res, 'status 不合法，可选值：' + ISSUE_STATUS_VALUES.join('、') + '、all');
      }

      where.push('i.status = ?');
      params.push(statusFilter);
    }

    try {
      const [countRows] = await pool.execute(
        'SELECT COUNT(*) AS total FROM delivery_issues i WHERE ' + where.join(' AND '),
        params
      );
      const total = Number(countRows[0].total) || 0;

      // 排序固定 created_at DESC, id DESC：同一秒上报的多条也有稳定次序
      const [rows] = await pool.execute(
        'SELECT i.id, i.order_id, i.issue_type, i.description, i.status, i.created_at, i.updated_at, ' +
          'o.order_no, o.shop_name, o.status AS order_status ' +
          'FROM delivery_issues i LEFT JOIN orders o ON o.id = i.order_id ' +
          'WHERE ' + where.join(' AND ') +
          ' ORDER BY i.created_at DESC, i.id DESC LIMIT ' + paging.pageSize + ' OFFSET ' + paging.offset,
        params
      );

      const list = rows.map((row) =>
        Object.assign({}, toRiderIssueView(row), {
          order_no: row.order_no || '',
          shop_name: row.shop_name || '',
          order_status: row.order_status || '',
          order_status_text: row.order_status ? orderStatusText(row.order_status) : '',
          status_text: issueStatusText(row.status)
        })
      );

      res.json({
        code: 0,
        message: '成功',
        data: buildPageResult(list, paging.page, paging.pageSize, total)
      });
    } catch (error) {
      console.error(error);
      res.status(500).json({ code: 500, message: '服务器错误', data: null });
    }
  });
}

module.exports = { register };
