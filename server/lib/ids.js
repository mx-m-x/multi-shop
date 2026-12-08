// 请求参数里的 id / 数量 / 手机号解析。

function parsePositiveId(value) {
  if (value === undefined || value === null || value === '') {
    return null;
  }

  if (typeof value !== 'number' && typeof value !== 'string') {
    return null;
  }

  const num = Number(value);

  if (!Number.isSafeInteger(num) || num <= 0) {
    return null;
  }

  return num;
}

function parseStrictPositiveInt(value) {
  if (typeof value !== 'number') {
    return null;
  }

  if (!Number.isSafeInteger(value) || value <= 0) {
    return null;
  }

  return value;
}

function buildOrderNo() {
  const random = Math.floor(Math.random() * 1000000)
    .toString()
    .padStart(6, '0');

  return 'MO' + Date.now() + random;
}

function isValidPhone(value) {
  return /^\d{6,20}$/.test(value);
}

module.exports = { parsePositiveId, parseStrictPositiveInt, buildOrderNo, isValidPhone };
