// 命令行体检工具：node scan-modals.js
// 检查两件事（与 test-page-hygiene.js 共用 lib-modals.js）：
//   1) 所有 wx.showModal 的 confirmText / cancelText 是否 ≤ 4 个字符
//   2) 是否有页面把完整响应 / token / 存储内容打进 console
const { scanModals, scanSensitiveLogs, MODAL_TEXT_MAX } = require('./lib-modals.js');

const modals = scanModals();
const logs = scanSensitiveLogs();

console.log('showModal 调用点：' + modals.rows.length + ' 个');
modals.rows.forEach((row) => {
  const parts = [];

  if (row.confirm.length) {
    parts.push('confirm=' + row.confirm.map((x) => '"' + x.text + '"(' + x.len + ')').join('|'));
  }

  if (row.cancel.length) {
    parts.push('cancel=' + row.cancel.map((x) => '"' + x.text + '"(' + x.len + ')').join('|'));
  }

  if (row.dynamic.length) {
    parts.push('动态:' + row.dynamic.join('; '));
  }

  console.log('  ' + row.file + ':' + row.line + '  ' + parts.join('  '));
});

console.log('---- 超过 ' + MODAL_TEXT_MAX + ' 字符：' + modals.bad.length);
modals.bad.forEach((b) => console.log('  FAIL ' + b.file + ':' + b.line + ' "' + b.text + '" (' + b.len + ' 字)'));

console.log('---- 动态表达式（需人工确认）：' + modals.dynamic.length);
modals.dynamic.forEach((d) => console.log('  ' + d.file + ':' + d.line + '  ' + d.detail.join('; ')));

console.log('---- 可疑敏感日志：' + logs.length);
logs.forEach((l) => console.log('  ' + l.file + ':' + l.line + ' [' + l.kind + '] ' + l.text));

process.exit(modals.bad.length === 0 && logs.length === 0 ? 0 : 1);
