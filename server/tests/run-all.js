// 依次运行全部自动化套件，汇总结果（不改变各套件自身行为）
const { spawnSync } = require('child_process');

const SUITES = [
  'test-regression.js',
  'test-rbac.js',
  'test-wechat13.js',
  'test-shop-hours.js',
  'test-order-timeout.js',
  'test-order-pages.js',
  'test-rbac-pages.js',
  'test-pages.js',
  'test-shop-pages.js',
  'test-rider-review.js',
  'test-rider-pages.js',
  'test-amount-split.js',
  'test-amount-pages.js',
  'test-refund.js',
  'test-refund-pages.js',
  // 第 22 轮：弹窗文案/敏感日志静态体检 + 角色页真实点击链路
  'test-page-hygiene.js',
  'test-role-pages.js',
  // 第 23 轮：配送异常（骑手上报 + 管理端处理）
  'test-issues.js',
  'test-issues-pages.js',
  // 第 24 轮：商家接单后、骑手接单前的顾客取消申请与商家审核
  'test-after-sales.js',
  'test-after-sales-pages.js',
  // 第 25 轮：微信支付接入 + 商家入驻开关 + 管理员开店
  'test-pay-wechat.js',
  'test-shop-open.js',
  'test-shop-open-pages.js',
  // 第 26 轮：店铺管理页 + 个人资料（手机号自助录入）
  'test-profile-shop.js',
  'test-shop-manage-pages.js',
  // 第 27 轮：上线前修复批次（商家入口锁死 / 支付超时竞态 / 地址脱敏 / 登录限流）
  'test-onboarding-pay.js'
];

// node tests/run-all.js --list  只列套件清单，不执行
if (process.argv.includes('--list')) {
  SUITES.forEach((name) => console.log(name));
  process.exit(0);
}

const out = [];

for (const suite of SUITES) {
  const started = Date.now();
  const r = spawnSync('node', [__dirname + '/' + suite], { encoding: 'utf8', cwd: __dirname });
  const text = (r.stdout || '') + '\n' + (r.stderr || '');
  const m = /summary: total=(\d+) failed=(\d+)/.exec(text);
  const fails = text.split('\n').filter((l) => l.startsWith('FAIL '));
  const row = {
    suite,
    total: m ? Number(m[1]) : null,
    failed: m ? Number(m[2]) : null,
    exit: r.status,
    seconds: Math.round((Date.now() - started) / 1000),
    fails: fails.slice(0, 12)
  };
  out.push(row);
  console.log(
    suite.padEnd(24),
    'total=' + (row.total === null ? '?' : row.total),
    'failed=' + (row.failed === null ? '?' : row.failed),
    'exit=' + row.exit,
    row.seconds + 's'
  );
}

const sum = out.reduce((a, b) => a + (b.total || 0), 0);
const bad = out.reduce((a, b) => a + (b.failed === null ? 1 : b.failed), 0);
require('fs').writeFileSync(__dirname + '/run-all-result.json', JSON.stringify({ sum, bad, out }, null, 2), 'utf8');
console.log('==== TOTAL items=' + sum + ' failed=' + bad);
if (bad > 0) {
  process.exitCode = 1;
}
