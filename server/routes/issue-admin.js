// 管理端配送异常处理：列表 / 详情 / 标记处理中 / 处理完成（权限码 order:issue:manage）。
//
// 边界（改之前先读）：
//   1. 这里只改 delivery_issues 一张表：不改 orders.status、不改 rider_id、
//      不改费用快照、不改退款记录，也不存在任何「自动退款 / 自动改派 / 强制送达」入口。
//   2. 处理动作全部写审计日志，且审计 detail 里不带手机号、地址等敏感字段。
//   3. 列表与详情对顾客手机号、详细地址一律脱敏（完整地址请走「订单排查」页并留审计）。
//   4. resolved 是终点：不允许重复处理、不允许改处理结果。

const { pool } = { pool: require('../db') };
const { requireAuth } = require('../middleware/auth');
const { requireIssueManager } = require('../middleware/rbac');
const { normalizeText, countChars } = require('../lib/text');
const { parsePositiveId } = require('../lib/ids');
const { sendBadRequest } = require('../lib/errors');
const { parsePagination, buildPageResult } = require('../lib/pagination');
const { insertAuditLog, isValidDateTimeText } = require('../services/audit');
const { orderStatusText } = require('../services/order-status');
const {
  ISSUE_STATUS_OPEN,
  ISSUE_STATUS_PROCESSING,
  ISSUE_STATUS_RESOLVED,
  ISSUE_STATUS_VALUES,
  ISSUE_TYPE_VALUES,
  ISSUE_ADMIN_NOTE_MAX_LENGTH,
  isValidIssueType,
  findIssueById,
  toAdminIssueListRow,
  toAdminIssueDetail
} = require('../services/delivery-issues');

const DATE_ONLY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

const ISSUE_LIST_FIELDS =
  'i.id, i.order_id, i.rider_user_id, i.issue_type, i.description, i.status, i.admin_note, ' +
  'i.processed_by, i.processed_at, i.resolved_by, i.resolved_at, i.created_at, i.updated_at, ' +
  'o.order_no, o.shop_name, o.status AS order_status, ' +
  'rp.display_name AS rider_display_name, ru.nickname AS rider_nickname';

const ISSUE_LIST_JOINS =
  ' FROM delivery_issues i ' +
  'LEFT JOIN orders o ON o.id = i.order_id ' +
  'LEFT JOIN rider_profiles rp ON rp.user_id = i.rider_user_id ' +
  'LEFT JOIN users ru ON ru.id = i.rider_user_id ';

function withOrderStatusText(row) {
  return Object.assign({}, row, {
    order_status_text: row.order_status ? orderStatusText(row.order_status) : ''
  });
}

function parseAdminNote(raw) {
  const note = normalizeText(raw);

  if (countChars(note) > ISSUE_ADMIN_NOTE_MAX_LENGTH) {
    return {
      ok: false,
      message: '处理结果不能超过 ' + ISSUE_ADMIN_NOTE_MAX_LENGTH + ' 个字符'
    };
  }

  return { ok: true, note };
}

function register(app) {
  // ---------- 列表：支持状态 / 类型 / 时间筛选与分页 ----------
  app.get('/api/admin/delivery-issues', requireAuth, requireIssueManager, async (req, res) => {
    const paging = parsePagination(req.query);

    if (!paging.ok) {
      return sendBadRequest(res, paging.message);
    }

    const status = normalizeText(req.query && req.query.status);
    const issueType = normalizeText(req.query && req.query.issue_type);
    const dateFrom = normalizeText(req.query && req.query.date_from);
    const dateTo = normalizeText(req.query && req.query.date_to);

    const where = [];
    const params = [];

    if (status !== '' && status !== 'all') {
      if (ISSUE_STATUS_VALUES.indexOf(status) === -1) {
        return sendBadRequest(res, 'status 不合法，可选值：' + ISSUE_STATUS_VALUES.join('、') + '、all');
      }

      where.push('i.status = ?');
      params.push(status);
    }

    if (issueType !== '' && issueType !== 'all') {
      if (!isValidIssueType(issueType)) {
        return sendBadRequest(res, 'issue_type 不合法，可选值：' + ISSUE_TYPE_VALUES.join('、') + '、all');
      }

      where.push('i.issue_type = ?');
      params.push(issueType);
    }

    if (dateFrom !== '') {
      if (!DATE_ONLY_PATTERN.test(dateFrom) || !isValidDateTimeText(dateFrom)) {
        return sendBadRequest(res, 'date_from 格式必须是 YYYY-MM-DD');
      }

      where.push('i.created_at >= ?');
      params.push(dateFrom + ' 00:00:00');
    }

    if (dateTo !== '') {
      if (!DATE_ONLY_PATTERN.test(dateTo) || !isValidDateTimeText(dateTo)) {
        return sendBadRequest(res, 'date_to 格式必须是 YYYY-MM-DD');
      }

      where.push('i.created_at <= ?');
      params.push(dateTo + ' 23:59:59');
    }

    const whereSql = where.length > 0 ? ' WHERE ' + where.join(' AND ') : '';

    try {
      const [countRows] = await pool.execute(
        'SELECT COUNT(*) AS total FROM delivery_issues i' + whereSql,
        params
      );
      const total = Number(countRows[0].total) || 0;

      // 排序固定 created_at DESC, id DESC：同一秒产生的多条也有稳定次序
      const [rows] = await pool.execute(
        'SELECT ' + ISSUE_LIST_FIELDS + ISSUE_LIST_JOINS + whereSql +
          ' ORDER BY i.created_at DESC, i.id DESC LIMIT ' + paging.pageSize + ' OFFSET ' + paging.offset,
        params
      );

      res.json({
        code: 0,
        message: '成功',
        data: buildPageResult(rows.map((row) => toAdminIssueListRow(withOrderStatusText(row))), paging.page, paging.pageSize, total)
      });
    } catch (error) {
      console.error(error);
      res.status(500).json({ code: 500, message: '服务器错误', data: null });
    }
  });

  // ---------- 详情：手机号与地址脱敏 ----------
  app.get('/api/admin/delivery-issues/:id', requireAuth, requireIssueManager, async (req, res) => {
    const issueId = parsePositiveId(req.params.id);

    if (issueId === null) {
      return sendBadRequest(res, '异常 id 不合法');
    }

    try {
      const [rows] = await pool.execute(
        'SELECT ' + ISSUE_LIST_FIELDS + ', o.receiver_phone, o.delivery_address, ' +
          'pu.nickname AS processed_by_name, pu.username AS processed_by_username, ' +
          'ru2.nickname AS resolved_by_name, ru2.username AS resolved_by_username' +
          ISSUE_LIST_JOINS +
          'LEFT JOIN users pu ON pu.id = i.processed_by ' +
          'LEFT JOIN users ru2 ON ru2.id = i.resolved_by ' +
          'WHERE i.id = ? LIMIT 1',
        [issueId]
      );

      if (rows.length === 0) {
        return res.status(404).json({ code: 404, message: '配送异常记录不存在', data: null });
      }

      const row = withOrderStatusText(rows[0]);

      res.json({ code: 0, message: '成功', data: { issue: toAdminIssueDetail(row) } });
    } catch (error) {
      console.error(error);
      res.status(500).json({ code: 500, message: '服务器错误', data: null });
    }
  });

  // ---------- 标记处理中：open → processing（备注可选） ----------
  app.post(
    '/api/admin/delivery-issues/:id/processing',
    requireAuth,
    requireIssueManager,
    async (req, res) => {
      const issueId = parsePositiveId(req.params.id);

      if (issueId === null) {
        return sendBadRequest(res, '异常 id 不合法');
      }

      const parsedNote = parseAdminNote((req.body || {}).admin_note);

      if (!parsedNote.ok) {
        return sendBadRequest(res, parsedNote.message);
      }

      let conn = null;

      try {
        conn = await pool.getConnection();
        await conn.beginTransaction();

        const current = await findIssueById(conn, issueId, { forUpdate: true });

        if (!current) {
          await conn.rollback();
          return res.status(404).json({ code: 404, message: '配送异常记录不存在', data: null });
        }

        if (current.status === ISSUE_STATUS_RESOLVED) {
          await conn.rollback();
          return res.status(409).json({
            code: 409,
            message: '该异常已处理完成，不能再改为处理中',
            data: { error_code: 'ISSUE_ALREADY_RESOLVED', status: current.status }
          });
        }

        if (current.status === ISSUE_STATUS_PROCESSING) {
          await conn.rollback();
          return res.status(409).json({
            code: 409,
            message: '该异常已经在处理中',
            data: { error_code: 'ISSUE_ALREADY_PROCESSING', status: current.status }
          });
        }

        // 带前置状态条件的原子更新：并发下只有一个请求能改成功
        const setParts = ["status = 'processing'", 'processed_by = ?', 'processed_at = NOW()'];
        const params = [req.user.id];

        if (parsedNote.note !== '') {
          setParts.push('admin_note = ?');
          params.push(parsedNote.note);
        }

        params.push(issueId);

        const [result] = await conn.execute(
          'UPDATE delivery_issues SET ' + setParts.join(', ') +
            " WHERE id = ? AND status = 'open'",
          params
        );

        if (result.affectedRows === 0) {
          await conn.rollback();
          return res.status(409).json({
            code: 409,
            message: '异常状态已变化，请刷新后重试',
            data: { error_code: 'ISSUE_STATE_CHANGED' }
          });
        }

        // 审计与状态变更同事务：留痕失败就一起回滚，绝不出现「改了却没记录」
        await insertAuditLog(conn, {
          actorUserId: req.user.id,
          action: 'order:issue:processing',
          targetType: 'delivery_issue',
          targetId: issueId,
          reason: parsedNote.note === '' ? null : parsedNote.note,
          req,
          // 刻意不放顾客手机号、地址、订单金额
          detail: {
            issue_id: issueId,
            order_id: current.order_id,
            issue_type: current.issue_type,
            from_status: current.status,
            to_status: ISSUE_STATUS_PROCESSING
          }
        });

        await conn.commit();

        const fresh = await findIssueById(pool, issueId);

        res.json({
          code: 0,
          message: '已标记为处理中',
          data: { issue: toAdminIssueListRow(withOrderStatusText(await reloadForView(fresh))) }
        });
      } catch (error) {
        if (conn) {
          try {
            await conn.rollback();
          } catch (rollbackError) {
            console.error('标记处理中回滚失败：', rollbackError.code || rollbackError.message);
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

  // ---------- 处理完成：open / processing → resolved（必须填写处理结果） ----------
  app.post(
    '/api/admin/delivery-issues/:id/resolve',
    requireAuth,
    requireIssueManager,
    async (req, res) => {
      const issueId = parsePositiveId(req.params.id);

      if (issueId === null) {
        return sendBadRequest(res, '异常 id 不合法');
      }

      const parsedNote = parseAdminNote((req.body || {}).admin_note);

      if (!parsedNote.ok) {
        return sendBadRequest(res, parsedNote.message);
      }

      if (parsedNote.note === '') {
        return sendBadRequest(res, '处理完成必须填写处理结果');
      }

      let conn = null;

      try {
        conn = await pool.getConnection();
        await conn.beginTransaction();

        const current = await findIssueById(conn, issueId, { forUpdate: true });

        if (!current) {
          await conn.rollback();
          return res.status(404).json({ code: 404, message: '配送异常记录不存在', data: null });
        }

        if (current.status === ISSUE_STATUS_RESOLVED) {
          await conn.rollback();
          return res.status(409).json({
            code: 409,
            message: '该异常已处理完成，不能重复处理或修改处理结果',
            data: { error_code: 'ISSUE_ALREADY_RESOLVED', status: current.status }
          });
        }

        // processed_by 只在还没人接手时补上，保留「谁先接手」的痕迹
        const [result] = await conn.execute(
          "UPDATE delivery_issues SET status = 'resolved', admin_note = ?, resolved_by = ?, resolved_at = NOW(), " +
            'processed_by = COALESCE(processed_by, ?), processed_at = COALESCE(processed_at, NOW()) ' +
            "WHERE id = ? AND status IN ('open', 'processing')",
          [parsedNote.note, req.user.id, req.user.id, issueId]
        );

        if (result.affectedRows === 0) {
          await conn.rollback();
          return res.status(409).json({
            code: 409,
            message: '异常状态已变化，请刷新后重试',
            data: { error_code: 'ISSUE_STATE_CHANGED' }
          });
        }

        await insertAuditLog(conn, {
          actorUserId: req.user.id,
          action: 'order:issue:resolve',
          targetType: 'delivery_issue',
          targetId: issueId,
          reason: parsedNote.note,
          req,
          detail: {
            issue_id: issueId,
            order_id: current.order_id,
            issue_type: current.issue_type,
            from_status: current.status,
            to_status: ISSUE_STATUS_RESOLVED
          }
        });

        await conn.commit();

        const fresh = await findIssueById(pool, issueId);

        res.json({
          code: 0,
          message: '已标记处理完成',
          data: { issue: toAdminIssueListRow(withOrderStatusText(await reloadForView(fresh))) }
        });
      } catch (error) {
        if (conn) {
          try {
            await conn.rollback();
          } catch (rollbackError) {
            console.error('处理完成回滚失败：', rollbackError.code || rollbackError.message);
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

// 处理动作后回显用：补上订单号 / 店铺 / 订单状态，避免前端再请求一次详情
async function reloadForView(issueRow) {
  if (!issueRow) {
    return {};
  }

  const [rows] = await pool.execute(
    'SELECT ' + ISSUE_LIST_FIELDS + ISSUE_LIST_JOINS + ' WHERE i.id = ? LIMIT 1',
    [issueRow.id]
  );

  return rows.length > 0 ? rows[0] : issueRow;
}

module.exports = { register };
