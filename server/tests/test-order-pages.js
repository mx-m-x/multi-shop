// 订单详情页（倒计时 + 时间线 + 超时提示）与确认页（支付时限提示）逻辑测试
// mock wx，不联网。

const path = require('path');
const MINI = process.platform === 'win32' ? path.join(__dirname, '..', '..', 'miniprogram') : '/mnt/d/code/multi-shop/miniprogram';
const results = [];

function record(name, ok, detail) {
  results.push({ name, ok, detail });
  console.log((ok ? 'PASS ' : 'FAIL ') + name + (ok ? '' : ' :: ' + detail));
}

const storage = {};
const calls = { requests: [], toasts: [], nav: [], modals: [] };
let routes = {};
let modalAnswer = { confirm: true };

global.wx = {
  getStorageSync: (k) => (k in storage ? storage[k] : ''),
  setStorageSync: (k, v) => {
    storage[k] = v;
  },
  removeStorageSync: (k) => {
    delete storage[k];
  },
  request: (o) => {
    calls.requests.push({ url: o.url, method: o.method, data: o.data });
    const key = String(o.url).split('?')[0];
    const handler = routes[o.url] || routes[key];
    o.success && o.success(handler ? handler(o) : { statusCode: 404, data: { code: 404, message: '未 mock', data: null } });
  },
  showToast: (o) => {
    calls.toasts.push(o.title);
  },
  showModal: (o) => {
    calls.modals.push(o.title);
    o.success && o.success(modalAnswer);
  },
  redirectTo: (o) => calls.nav.push('redirectTo:' + o.url),
  navigateTo: (o) => calls.nav.push('navigateTo:' + o.url),
  navigateBack: () => calls.nav.push('back'),
  stopPullDownRefresh: () => {}
};

global.getCurrentPages = () => [{}, {}];

let cfg = null;
global.Page = (c) => {
  cfg = c;
};

function loadPage(rel) {
  cfg = null;
  const full = path.join(MINI, rel);
  delete require.cache[require.resolve(full)];
  require(full);
  const conf = cfg;
  const inst = Object.assign({}, conf, {
    data: JSON.parse(JSON.stringify(conf.data || {})),
    setData(p) {
      Object.assign(this.data, p);
    }
  });
  return inst;
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

function orderPayload(overrides) {
  return {
    order: Object.assign(
      {
        id: 123,
        order_no: 'MO1',
        status: 'pending_payment',
        total_cents: 2990,
        shop_name: '测试包子铺',
        receiver_name: '张三',
        receiver_phone: '13000000000',
        delivery_address: '地址',
        remark: '',
        created_at: '2026-11-10 20:00:00',
        payment_expire_at: '2026-11-10 20:15:00',
        pay_remaining_seconds: 300,
        is_expired: false,
        cancel_reason: null,
        cancel_reason_text: null
      },
      overrides || {}
    ),
    items: [],
    status_timeline: [
      { to_status: 'pending_payment', status_text: '待支付', reason: 'customer_create', reason_text: null, actor_type: 'customer', actor_text: '顾客', created_at: '2026-11-10 20:00:00' }
    ]
  };
}

async function main() {
  // ---------- 待支付：显示倒计时、可支付、可取消 ----------
  routes = { 'http://127.1:3000/api/orders/123': () => ({ statusCode: 200, data: { code: 0, message: '成功', data: orderPayload() } }) };

  let page = loadPage('pages/order/detail/detail.js');
  page.setData({ orderId: 123 });
  page.loadOrder();
  await wait(60);

  record('待支付订单显示倒计时', page.data.payCountdownText === '05:00', String(page.data.payCountdownText));
  record('待支付订单可支付且可取消', page.data.canPay === true && page.data.canCancel === true, 'canPay=' + page.data.canPay + ' canCancel=' + page.data.canCancel);
  record('时间线渲染（含操作者文案，不含内部 ID）', page.data.timeline.length === 1 && page.data.timeline[0].actor_text === '顾客' && page.data.timeline[0].status_text === '待支付', JSON.stringify(page.data.timeline));
  record('时间线里没有 actor_id 字段', JSON.stringify(page.data.timeline).indexOf('actor_id') === -1, JSON.stringify(page.data.timeline));

  page.stopCountdown();

  // ---------- 已支付：不显示倒计时、不能支付 ----------
  routes = {
    'http://127.1:3000/api/orders/123': () => ({
      statusCode: 200,
      data: { code: 0, message: '成功', data: orderPayload({ status: 'paid_pending_accept', pay_remaining_seconds: 0 }) }
    })
  };
  page = loadPage('pages/order/detail/detail.js');
  page.setData({ orderId: 123 });
  page.loadOrder();
  await wait(60);
  record('已支付订单不显示倒计时', page.data.payCountdownText === '', '[' + page.data.payCountdownText + ']');
  record('已支付订单不能支付也不能取消', page.data.canPay === false && page.data.canCancel === false, 'canPay=' + page.data.canPay);
  page.stopCountdown();

  // ---------- 超时已取消：显示「订单已超时取消」、禁用支付 ----------
  routes = {
    'http://127.1:3000/api/orders/123': () => ({
      statusCode: 200,
      data: {
        code: 0,
        message: '成功',
        data: orderPayload({ status: 'cancelled', pay_remaining_seconds: 0, cancel_reason: 'payment_timeout', cancel_reason_text: '超时未支付，系统自动取消' })
      }
    })
  };
  page = loadPage('pages/order/detail/detail.js');
  page.setData({ orderId: 123 });
  page.loadOrder();
  await wait(60);
  record('超时取消后显示「订单已超时取消」', page.data.expiredText === '订单已超时取消', page.data.expiredText);
  record('超时取消后禁用支付按钮', page.data.canPay === false, String(page.data.canPay));
  record('超时取消后不显示取消按钮', page.data.canCancel === false, String(page.data.canCancel));
  record('显示取消原因文案', page.data.order.cancelReasonText === '超时未支付，系统自动取消', String(page.data.order.cancelReasonText));
  page.stopCountdown();

  // ---------- 过期但还没被扫描：提示 + 禁用支付 ----------
  routes = {
    'http://127.1:3000/api/orders/123': () => ({
      statusCode: 200,
      data: { code: 0, message: '成功', data: orderPayload({ is_expired: true, pay_remaining_seconds: 0 }) }
    })
  };
  page = loadPage('pages/order/detail/detail.js');
  page.setData({ orderId: 123 });
  page.loadOrder();
  await wait(60);
  record('过期未取消时也禁用支付并提示', page.data.canPay === false && page.data.expiredText.length > 0, page.data.expiredText);
  page.stopCountdown();

  // ---------- 倒计时归零 -> 重新拉取订单 ----------
  routes = {
    'http://127.1:3000/api/orders/123': () => ({
      statusCode: 200,
      data: {
        code: 0,
        message: '成功',
        data: orderPayload({ status: calls.requests.length > 1 ? 'cancelled' : 'pending_payment', pay_remaining_seconds: calls.requests.length > 1 ? 0 : 1, cancel_reason: calls.requests.length > 1 ? 'payment_timeout' : null, cancel_reason_text: calls.requests.length > 1 ? '超时未支付，系统自动取消' : null })
      }
    })
  };
  calls.requests.length = 0;
  page = loadPage('pages/order/detail/detail.js');
  page.setData({ orderId: 123 });
  page.loadOrder();
  await wait(60);
  const before = calls.requests.length;
  await wait(1500); // 等倒计时归零
  record('倒计时归零后自动重新查询订单', calls.requests.length > before, 'requests=' + calls.requests.length);
  record('归零重查后按后端状态禁用支付并提示超时', page.data.canPay === false && page.data.expiredText === '订单已超时取消', 'canPay=' + page.data.canPay + ' text=' + page.data.expiredText);
  page.stopCountdown();

  // ---------- 确认页：显示支付时限提示 ----------
  routes = {
    'http://127.1:3000/api/shop-detail': () => ({
      statusCode: 200,
      data: {
        code: 0,
        message: '成功',
        data: {
          shop: { id: 1, name: '测试包子铺', address: 'a', phone: '1' },
          products: [{ id: 1, name: '测试鸡腿饭', price_cents: 2000, image_url: '', description: '' }],
          payment_timeout_seconds: 900
        }
      }
    })
  };
  const confirmPage = loadPage('pages/order/confirm/confirm.js');
  confirmPage.requestedItems = [{ product_id: 1, quantity: 1 }];
  confirmPage.setData({ shopId: 1 });
  confirmPage.loadDetail();
  await wait(60);
  record('确认页拿到支付时限并格式化为「15 分钟」', confirmPage.data.payTimeoutText === '15 分钟', String(confirmPage.data.payTimeoutText));

  const failed = results.filter((r) => !r.ok).length;
  require('fs').writeFileSync(
    path.join(__dirname, 'result-order-pages.json'),
    JSON.stringify({ total: results.length, failed, results }, null, 2),
    'utf8'
  );
  console.log('---- summary: total=' + results.length + ' failed=' + failed);
  process.exit(failed === 0 ? 0 : 1);
}

main().catch((error) => {
  console.error('SCRIPT ERROR', error);
  process.exit(1);
});
