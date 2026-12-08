// 小程序页面静态体检（第 22 轮）：不跑页面，只检查两类容易静默出错的写法
//   1) wx.showModal 的 confirmText / cancelText 不得超过 4 个字符
//      （超长时微信既不弹窗也不报错，点了按钮「毫无反应」，第 21 轮踩过）
//   2) 不允许把完整响应 / 请求体 / token / 整个存储打进 console
//      （订单详情含收货人手机号与地址，登录响应含 token）
const fs = require('fs');
const { scanModals, scanSensitiveLogs, MODAL_TEXT_MAX } = require('./lib-modals.js');

const results = [];

function record(name, ok, detail) {
  results.push({ name, ok: Boolean(ok), detail });
  console.log((ok ? 'PASS ' : 'FAIL ') + name + (ok ? '' : ' :: ' + detail));
}

const modals = scanModals();
const logs = scanSensitiveLogs();

// ---------- 1. 覆盖率自检：扫描本身不能空转 ----------
record(
  'H1 体检覆盖到小程序里所有 showModal 调用点',
  modals.rows.length >= 20,
  '调用点=' + modals.rows.length
);

// ---------- 2. 弹窗按钮文案 ----------
const labelCount = modals.rows.reduce((acc, row) => acc + row.confirm.length + row.cancel.length, 0);

record(
  'H2 所有 confirmText / cancelText 都不超过 ' + MODAL_TEXT_MAX + ' 个字符',
  modals.bad.length === 0,
  modals.bad.map((b) => b.file + ':' + b.line + ' "' + b.text + '"(' + b.len + '字)').join(' | ')
);
record(
  'H3 弹窗文案都是字面量（没有无法静态校验的变量表达式）',
  modals.dynamic.length === 0,
  modals.dynamic.map((d) => d.file + ':' + d.line + ' ' + d.detail.join(';')).join(' | ')
);
record(
  'H4 至少校验到一个按钮文案（防止解析失效导致假绿）',
  labelCount >= 15,
  '文案数量=' + labelCount
);

// ---------- 3. 敏感日志 ----------
record(
  'H5 没有页面把完整响应 / 请求体 / token / 存储内容打进 console',
  logs.length === 0,
  logs.map((l) => l.file + ':' + l.line + ' [' + l.kind + ']').join(' | ')
);

// ---------- 4. 错误日志仍保留（可诊断但不含响应体） ----------
const MINI = require('./lib-modals.js').MINI;
const path = require('path');
let errorLogs = 0;
let errorLogsWithResponse = 0;
const leakSamples = [];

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

walk(MINI, []).forEach((file) => {
  fs.readFileSync(file, 'utf8')
    .split('\n')
    .forEach((line, index) => {
      if (!/console\.error\(/.test(line)) return;

      errorLogs += 1;

      // 错误日志里若带上 res / response / body / token 就属于泄露响应
      if (/console\.error\([^)]*,\s*(res|response|body)\b/.test(line) || /console\.error\([^)]*(token|openid|openId)/i.test(line)) {
        errorLogsWithResponse += 1;
        leakSamples.push(path.relative(MINI, file).replace(/\\/g, '/') + ':' + (index + 1) + ' ' + line.trim().slice(0, 100));
      }
    });
});

record(
  'H6 没有错误日志把响应体 / token 打出来',
  errorLogsWithResponse === 0,
  leakSamples.join(' | ')
);

record(
  'H7 错误日志保留为不含敏感信息的摘要（' + errorLogs + ' 处）',
  errorLogs > 0 && errorLogsWithResponse === 0,
  'errorLogs=' + errorLogs + ' withResponse=' + errorLogsWithResponse
);

const failed = results.filter((item) => !item.ok).length;

fs.writeFileSync(
  path.join(__dirname, 'result-page-hygiene.json'),
  JSON.stringify({ total: results.length, failed, results }, null, 2),
  'utf8'
);
console.log('---- summary: total=' + results.length + ' failed=' + failed);
process.exit(failed === 0 ? 0 : 1);
