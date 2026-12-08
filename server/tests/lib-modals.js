// 小程序静态体检的公共实现：弹窗文案长度 + 敏感日志
// 微信 wx.showModal 官方约定：confirmText / cancelText 「最多 4 个字符」，
// 超长时开发者工具既不弹窗也不报错，表现为「点了按钮毫无反应」。
const fs = require('fs');
const path = require('path');

const MINI =
  process.platform === 'win32'
    ? path.join(__dirname, '..', '..', 'miniprogram')
    : '/mnt/d/code/multi-shop/miniprogram';

const MODAL_TEXT_MAX = 4;

function walk(dir, acc) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);

    if (entry.isDirectory()) {
      walk(full, acc);
    } else if (/\.js$/.test(entry.name)) {
      acc.push(full);
    }
  }

  return acc;
}

// 找到与 start 处括号配对的结束位置，跳过字符串与注释
function matchBalanced(src, start, open, close) {
  let depth = 0;
  let i = start;

  while (i < src.length) {
    const ch = src[i];

    if (ch === "'" || ch === '"' || ch === '`') {
      const quote = ch;
      i += 1;

      while (i < src.length && src[i] !== quote) {
        i += src[i] === '\\' ? 2 : 1;
      }

      i += 1;
      continue;
    }

    if (ch === '/' && src[i + 1] === '/') {
      while (i < src.length && src[i] !== '\n') i += 1;
      continue;
    }

    if (ch === '/' && src[i + 1] === '*') {
      i += 2;
      while (i < src.length && !(src[i] === '*' && src[i + 1] === '/')) i += 1;
      i += 2;
      continue;
    }

    if (ch === open) depth += 1;

    if (ch === close) {
      depth -= 1;
      if (depth === 0) return i;
    }

    i += 1;
  }

  return -1;
}

function stringLiterals(expr) {
  const out = [];
  const re = /'((?:[^'\\]|\\.)*)'|"((?:[^"\\]|\\.)*)"/g;
  let m;

  while ((m = re.exec(expr)) !== null) {
    out.push(m[1] !== undefined ? m[1] : m[2]);
  }

  return out;
}

// 找出表达式里「真正会作为文案值」的字符串：
// 三元表达式只取 ? : 两个分支，避免把条件里的 'disabled' 误判成按钮文案
function valueLiterals(expr) {
  let depth = 0;
  let questionAt = -1;
  let colonAt = -1;

  for (let i = 0; i < expr.length; i += 1) {
    const ch = expr[i];

    if (ch === "'" || ch === '"' || ch === '`') {
      const quote = ch;
      i += 1;
      while (i < expr.length && expr[i] !== quote) i += expr[i] === '\\' ? 2 : 1;
      continue;
    }

    if (ch === '(' || ch === '[' || ch === '{') depth += 1;
    if (ch === ')' || ch === ']' || ch === '}') depth -= 1;

    if (depth !== 0) continue;

    if (ch === '?') {
      questionAt = i;
      break;
    }
  }

  if (questionAt < 0) {
    return stringLiterals(expr);
  }

  depth = 0;

  for (let i = questionAt + 1; i < expr.length; i += 1) {
    const ch = expr[i];

    if (ch === "'" || ch === '"' || ch === '`') {
      const quote = ch;
      i += 1;
      while (i < expr.length && expr[i] !== quote) i += expr[i] === '\\' ? 2 : 1;
      continue;
    }

    if (ch === '(' || ch === '[' || ch === '{') depth += 1;
    if (ch === ')' || ch === ']' || ch === '}') depth -= 1;
    if (depth === 0 && ch === ':') {
      colonAt = i;
      break;
    }
  }

  if (colonAt < 0) {
    return stringLiterals(expr.slice(questionAt + 1));
  }

  return valueLiterals(expr.slice(questionAt + 1, colonAt)).concat(valueLiterals(expr.slice(colonAt + 1)));
}

// 取 body 里 depth=0 处某个 key 的值表达式
function valueExpression(body, key) {
  const keyRe = new RegExp('(^|[\\s,{])' + key + '\\s*:', 'g');
  const km = keyRe.exec(body);

  if (!km) return null;

  let i = km.index + km[0].length;
  let depth = 0;
  const start = i;

  while (i < body.length) {
    const ch = body[i];

    if (ch === "'" || ch === '"' || ch === '`') {
      const q = ch;
      i += 1;
      while (i < body.length && body[i] !== q) i += body[i] === '\\' ? 2 : 1;
      i += 1;
      continue;
    }

    if (ch === '(' || ch === '[' || ch === '{') depth += 1;
    if (ch === ')' || ch === ']' || ch === '}') depth -= 1;
    if (ch === ',' && depth === 0) break;

    i += 1;
  }

  return body.slice(start, i).trim();
}

function scanModals() {
  const rows = [];

  for (const file of walk(MINI, []).sort()) {
    const src = fs.readFileSync(file, 'utf8');
    const rel = path.relative(MINI, file).replace(/\\/g, '/');
    let from = 0;

    for (;;) {
      const call = src.indexOf('wx.showModal(', from);

      if (call < 0) break;

      from = call + 1;

      const braceStart = src.indexOf('{', call);

      if (braceStart < 0) continue;

      const braceEnd = matchBalanced(src, braceStart, '{', '}');

      if (braceEnd < 0) continue;

      const body = src.slice(braceStart + 1, braceEnd);
      const row = {
        file: rel,
        line: src.slice(0, call).split('\n').length,
        title: valueLiterals(valueExpression(body, 'title') || ''),
        confirm: [],
        cancel: [],
        dynamic: []
      };

      for (const key of ['confirmText', 'cancelText']) {
        const expr = valueExpression(body, key);

        if (expr === null) continue;

        const literals = valueLiterals(expr);

        if (literals.length === 0) {
          row.dynamic.push(key + ' = ' + expr);
          continue;
        }

        literals.forEach((text) => {
          const len = [...text].length;
          row[key === 'confirmText' ? 'confirm' : 'cancel'].push({ text, len, ok: len <= MODAL_TEXT_MAX });
        });
      }

      rows.push(row);
    }
  }

  const bad = [];
  const dynamic = [];

  rows.forEach((row) => {
    [...row.confirm, ...row.cancel].forEach((item) => {
      if (!item.ok) bad.push({ file: row.file, line: row.line, text: item.text, len: item.len });
    });

    if (row.dynamic.length > 0) dynamic.push({ file: row.file, line: row.line, detail: row.dynamic });
  });

  return { rows, bad, dynamic };
}

// 敏感日志：把完整响应对象打进 console 的写法
// 命中即视为「可能输出订单/用户/手机号/地址/token/微信登录响应」
const SENSITIVE_LOG_PATTERNS = [
  { name: '打印完整响应', re: /console\.(log|info|debug|warn)\s*\([^)]*返回[^)]*,\s*(res|response|result)\b/ },
  { name: '打印响应体', re: /console\.(log|info|debug|warn)\s*\(\s*(res|response|body)\b/ },
  { name: '打印请求体', re: /console\.(log|info|debug|warn)\s*\(\s*(options|option|data|payload)\b/ },
  { name: '打印整个存储', re: /console\.(log|info|debug|warn)\s*\([^)]*(getStorageSync\(\)|wx\.getStorageSync\(\))/ },
  { name: '打印 token', re: /console\.(log|info|debug|warn)\s*\([^)]*(token|openid|openId|session_key|secret)/i }
];

function scanSensitiveLogs() {
  const hits = [];

  for (const file of walk(MINI, []).sort()) {
    const rel = path.relative(MINI, file).replace(/\\/g, '/');
    const lines = fs.readFileSync(file, 'utf8').split('\n');

    lines.forEach((text, index) => {
      SENSITIVE_LOG_PATTERNS.forEach((pattern) => {
        if (pattern.re.test(text)) {
          hits.push({ file: rel, line: index + 1, kind: pattern.name, text: text.trim().slice(0, 120) });
        }
      });
    });
  }

  return hits;
}

module.exports = { MINI, MODAL_TEXT_MAX, scanModals, scanSensitiveLogs, SENSITIVE_LOG_PATTERNS };
