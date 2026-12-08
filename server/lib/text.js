// 文本清洗与计数：请求参数一律先 trim，长度按「字符」而不是字节算。

function countChars(value) {
  return Array.from(value).length;
}

function normalizeText(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function clampText(value, maxLength) {
  if (value === undefined || value === null) {
    return null;
  }

  const text = String(value);
  return Array.from(text).slice(0, maxLength).join('');
}

module.exports = { countChars, normalizeText, clampText };
