// RBAC：管理权限判定。只由 user_roles → role_permissions 决定，没有任何旁路。

const pool = require('../db');
const { requireAuth } = require('./auth');

const USER_STATUS_VALUES = ['active', 'disabled'];

const MANAGED_ROLE_CODE = 'admin';

const OWNER_ROLE_CODE = 'super_admin';

async function loadUserAccess(userId) {
  const [rows] = await pool.execute(
    'SELECT ur.role_code, rp.permission_code ' +
      'FROM user_roles ur ' +
      'LEFT JOIN role_permissions rp ON rp.role_code = ur.role_code ' +
      'WHERE ur.user_id = ?',
    [userId]
  );

  const roles = [];
  const permissions = [];

  for (const row of rows) {
    if (row.role_code && roles.indexOf(row.role_code) === -1) {
      roles.push(row.role_code);
    }

    if (row.permission_code && permissions.indexOf(row.permission_code) === -1) {
      permissions.push(row.permission_code);
    }
  }

  return { roles, permissions };
}

async function countActiveUsersWithRole(conn, roleCode) {
  const [rows] = await conn.execute(
    'SELECT COUNT(*) AS n FROM user_roles ur INNER JOIN users u ON u.id = ur.user_id ' +
      'WHERE ur.role_code = ? AND u.status = ?',
    [roleCode, 'active']
  );

  return Number(rows[0] ? rows[0].n : 0) || 0;
}

function requirePermission(permissionCode) {
  const middleware = function permissionMiddleware(req, res, next) {
    const proceed = async () => {
      try {
        const access = await loadUserAccess(req.user.id);
        req.userRoles = access.roles;
        req.userPermissions = access.permissions;

        if (access.permissions.indexOf(permissionCode) === -1) {
          return res.status(403).json({ code: 403, message: '权限不足', data: null });
        }

        next();
      } catch (error) {
        console.error(error);
        res.status(500).json({ code: 500, message: '服务器错误', data: null });
      }
    };

    if (req.user) {
      return proceed();
    }

    return requireAuth(req, res, proceed);
  };

  // 只挂一个只读标记，便于路由基线与自检工具读出「这个中间件要求什么权限」。
  // 不参与任何判定逻辑，删除它也不会改变任何行为。
  middleware.__permissionCode = permissionCode;
  return middleware;
}

const requireAdmin = requirePermission('merchant:review');

const requireRiderManager = requirePermission('rider:manage');

// 第 23 轮：配送异常处理（open → processing → resolved 的人工流转）
const requireIssueManager = requirePermission('order:issue:manage');

module.exports = {
  USER_STATUS_VALUES,
  MANAGED_ROLE_CODE,
  OWNER_ROLE_CODE,
  loadUserAccess,
  countActiveUsersWithRole,
  requirePermission,
  requireAdmin,
  requireRiderManager,
  requireIssueManager
};
