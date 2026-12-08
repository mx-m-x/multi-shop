// 审计日志：只追加，不提供删除或修改入口；只写白名单字段，绝不写凭据或完整手机号。

const { clampText } = require('../lib/text');
const { clientIp } = require('../lib/client-ip');

const AUDIT_ACTION_MAX_LENGTH = 100;

const AUDIT_REASON_MAX_LENGTH = 255;

const AUDIT_IP_MAX_LENGTH = 64;

const AUDIT_USER_AGENT_MAX_LENGTH = 255;

const AUDIT_TARGET_TYPE_MAX_LENGTH = 50;

const AUDIT_TARGET_ID_MAX_LENGTH = 64;

function isValidDateTimeText(value) {
  const matched = /^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2})(?::(\d{2}))?)?$/.exec(value);

  if (!matched) {
    return false;
  }

  const year = Number(matched[1]);
  const month = Number(matched[2]);
  const day = Number(matched[3]);

  if (month < 1 || month > 12 || day < 1 || day > 31) {
    return false;
  }

  const date = new Date(Date.UTC(year, month - 1, day));

  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month - 1 ||
    date.getUTCDate() !== day
  ) {
    return false;
  }

  if (matched[4] !== undefined) {
    const hour = Number(matched[4]);
    const minute = Number(matched[5]);
    const second = matched[6] === undefined ? 0 : Number(matched[6]);

    if (hour > 23 || minute > 59 || second > 59) {
      return false;
    }
  }

  return true;
}

async function insertAuditLog(executor, params) {
  const source = params || {};
  const detail = source.detail ? JSON.stringify(source.detail) : null;
  const req = source.req;

  const ip = req ? clampText(clientIp(req), AUDIT_IP_MAX_LENGTH) : null;
  const userAgent = clampText(
    (req && req.headers && req.headers['user-agent']) || '',
    AUDIT_USER_AGENT_MAX_LENGTH
  );

  await executor.execute(
    'INSERT INTO audit_logs (actor_user_id, action, target_type, target_id, reason, ip, user_agent, detail_json) ' +
      'VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    [
      source.actorUserId,
      clampText(source.action, AUDIT_ACTION_MAX_LENGTH),
      clampText(source.targetType, AUDIT_TARGET_TYPE_MAX_LENGTH),
      clampText(source.targetId, AUDIT_TARGET_ID_MAX_LENGTH),
      clampText(source.reason, AUDIT_REASON_MAX_LENGTH),
      ip,
      userAgent,
      detail
    ]
  );
}

module.exports = {
  AUDIT_ACTION_MAX_LENGTH,
  AUDIT_REASON_MAX_LENGTH,
  AUDIT_IP_MAX_LENGTH,
  AUDIT_USER_AGENT_MAX_LENGTH,
  AUDIT_TARGET_TYPE_MAX_LENGTH,
  AUDIT_TARGET_ID_MAX_LENGTH,
  isValidDateTimeText,
  insertAuditLog
};
