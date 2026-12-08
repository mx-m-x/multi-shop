// 第 20 轮：退款相关页面逻辑测试（mock wx，不连后端）
const fs = require('fs');
const path = require('path');

const MINI =
  process.platform === 'win32'
    ? path.join(__dirname, '..', '..', 'miniprogram')
    : '/mnt/d/code/multi-shop/miniprogram';
const API = 'http://127.1:3000';
const results = [];

function record(name, ok, detail) {
  results.push({ name, ok: Boolean(ok), detail });
  console.log((ok ? 'PASS ' : 'FAIL ') + name + (ok ? '' : ' :: ' + detail));
}

const storage = {};
const calls = { requests: [], toasts: [], nav: [], modals: [], modalErrors: [] };
let routes = {};
let modalConfirm = true;

// 微信 wx.showModal 官方约定：confirmText / cancelText 最多 4 个字符。
// 超长时开发者工具表现为「弹窗不出现、也无任何报错」，用户看到的就是
// 「点了『取消订单并申请退款』，Network 里一个请求都没有」。
const MODAL_TEXT_MAX = 4;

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
    const handler = routes[o.url] || routes[String(o.url).split('?')[0]];
    o.success &&
      o.success(handler ? handler(o) : { statusCode: 404, data: { code: 404, message: '未 mock', data: null } });
  },
  showToast: (o) => calls.toasts.push(o.title),
  showModal: (o) => {
    calls.modals.push({ title: o.title, content: o.content, confirmText: o.confirmText, cancelText: o.cancelText });

    const tooLong = [];

    if (typeof o.confirmText === 'string' && [...o.confirmText].length > MODAL_TEXT_MAX) {
      tooLong.push('confirmText="' + o.confirmText + '"(' + [...o.confirmText].length + '字)');
    }

    if (typeof o.cancelText === 'string' && [...o.cancelText].length > MODAL_TEXT_MAX) {
      tooLong.push('cancelText="' + o.cancelText + '"(' + [...o.cancelText].length + '字)');
    }

    // 与真机一致：参数非法则弹窗不出现，success 永不回调，后续请求根本发不出去
    if (tooLong.length > 0) {
      calls.modalErrors.push(tooLong.join(' ') + '，超过 showModal 的 ' + MODAL_TEXT_MAX + ' 字符限制');
      o.fail && o.fail({ errMsg: 'showModal:fail parameter error' });
      return;
    }

    o.success && o.success({ confirm: modalConfirm });
  },
  navigateTo: (o) => calls.nav.push('navigateTo:' + o.url),
  redirectTo: (o) => calls.nav.push('redirectTo:' + o.url),
  navigateBack: () => calls.nav.push('back'),
  setNavigationBarTitle: () => {},
  stopPullDownRefresh: () => {}
};

global.getCurrentPages = () => [{}];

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

  return Object.assign({}, conf, {
    data: JSON.parse(JSON.stringify(conf.data || {})),
    setData(p) {
      Object.keys(p).forEach((key) => {
        this.data[key] = p[key];
      });
    }
  });
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
function resetCalls() {
  calls.requests.length = 0;
  calls.toasts.length = 0;
  calls.nav.length = 0;
  calls.modals.length = 0;
  calls.modalErrors.length = 0;
}

// 从 WXML 里按按钮文案找出这个按钮，拿到它真实的 bindtap 名与 wx:if 条件。
// 目的是证明「用户点的那个按钮」和「页面上的方法」确实对得上，而不是只在测试里直接调方法。
function findWxmlButton(rel, label) {
  const src = fs.readFileSync(path.join(MINI, rel), 'utf8');
  const re = /<button\b([\s\S]*?)>([\s\S]*?)<\/button>/g;
  let match;

  while ((match = re.exec(src)) !== null) {
    if (match[0].indexOf(label) < 0) {
      continue;
    }

    const attrs = {};
    const attrRe = /([A-Za-z_:][\w:.-]*)\s*=\s*"([^"]*)"/g;
    let attr;

    while ((attr = attrRe.exec(match[1])) !== null) {
      attrs[attr[1]] = attr[2];
    }

    return { attrs, text: match[2].replace(/\s+/g, ' ').trim(), raw: match[0] };
  }

  return null;
}

// 极简 wx:if 求值：只支持本页出现的 {{a}} / {{!a}} / {{a && b}} 形式
function evalWxmlCondition(expr, data) {
  const inner = String(expr || '')
    .replace(/^\{\{/, '')
    .replace(/\}\}$/, '')
    .trim();

  if (inner === '') {
    return true;
  }

  const readPath = (token) => {
    const path = token.trim();
    const value = path.split('.').reduce((acc, key) => (acc === null || acc === undefined ? undefined : acc[key]), data);

    return Boolean(value);
  };

  return inner.split('&&').every((term) => {
    const raw = term.trim();

    if (raw.indexOf('!') === 0) {
      return !readPath(raw.slice(1));
    }

    return readPath(raw);
  });
}

function orderPayload(overrides) {
  return Object.assign(
    {
      id: 801,
      order_no: 'MO801',
      status: 'paid_pending_accept',
      total_cents: 5500,
      goods_amount_cents: 5000,
      packaging_fee_cents: 200,
      delivery_fee_cents: 300,
      created_at: '2026-11-13 10:00:00',
      is_expired: false,
      pay_remaining_seconds: 0
    },
    overrides || {}
  );
}

async function main() {
  storage.auth_token = 'token-cust';

  // ================= 顾客订单详情：已支付未接单 =================
  routes = {
    [API + '/api/orders/801']: () => ({
      statusCode: 200,
      data: {
        code: 0,
        message: '成功',
        data: {
          order: orderPayload(),
          items: [{ id: 1, product_name: '招牌包子', product_image_url: '', unit_price_cents: 5000, quantity: 1, subtotal_cents: 5000 }],
          status_timeline: [],
          fees: { goods_amount_cents: 5000, packaging_fee_cents: 200, delivery_fee_cents: 300, payable_cents: 5500 },
          refund: null
        }
      }
    })
  };

  let page = loadPage('pages/order/detail/detail.js');
  page.setData({ orderId: 801 });
  page.loadOrder();
  await wait(120);

  record(
    'P1 已支付未接单订单显示「取消并退款」入口',
    page.data.canCancelPaid === true && page.data.canCancel === false,
    JSON.stringify({ canCancelPaid: page.data.canCancelPaid, canCancel: page.data.canCancel })
  );

  // 二次确认里要明确写出退款金额
  resetCalls();
  modalConfirm = true;
  routes[API + '/api/orders/801/cancel'] = () => ({
    statusCode: 200,
    data: {
      code: 0,
      message: '订单已取消，已生成全额退款记录',
      data: {
        id: 801,
        status: 'cancelled',
        cancel_reason: 'customer_paid_cancel',
        refund_created: true,
        refund: {
          refund_no: 'RF801',
          amount_cents: 5500,
          status: 'pending',
          status_text: '退款处理中',
          channel: 'dev_mock',
          channel_text: '开发环境模拟退款',
          is_simulated: true,
          reversal: { customer_cents: 5500, merchant_income_cents: 4700, platform_fee_cents: 500, delivery_fee_cents: 300, rider_fee_cents: 0 },
          rider_fee_incurred: false,
          created_at: '2026-11-13 10:05:00',
          finished_at: null
        }
      }
    }
  });
  page.cancelOrder();
  await wait(80);

  record(
    'P2 二次确认里写明退款金额为订单实付',
    calls.modals.length === 1 &&
      calls.modals[0].title === '取消订单并申请退款' &&
      calls.modals[0].content.indexOf('55.00') >= 0 &&
      calls.modals[0].content.indexOf('模拟退款') >= 0,
    JSON.stringify(calls.modals)
  );
  record(
    'P3 取消请求打到 /api/orders/:id/cancel',
    calls.requests.some((r) => r.url.indexOf('/api/orders/801/cancel') >= 0),
    calls.requests.map((r) => r.url).join(',')
  );
  record(
    'P4 未成功的退款提示「退款处理中」，不写成微信已退款',
    calls.toasts.indexOf('已取消，退款处理中') >= 0,
    calls.toasts.join(',')
  );

  // ========== 真实点击链路：WXML 按钮 → bindtap → showModal → wx.request ==========
  // 前面 P2/P3 是直接调 page.cancelOrder()，绕过了「微信到底有没有弹出确认框」这一步，
  // 所以 21 轮那次「点了按钮但弹窗根本没出现」的故障没被测出来。这里改成：
  // 从 WXML 里取出按钮真实的 bindtap 名与 wx:if 条件，再按用户点击的方式调用。
  page = loadPage('pages/order/detail/detail.js');
  page.setData({ orderId: 801 });
  page.loadOrder();
  await wait(120);
  resetCalls();

  const paidCancelBtn = findWxmlButton('pages/order/detail/detail.wxml', '取消订单并申请退款');

  record(
    'P10 「取消订单并申请退款」按钮的 bindtap 指向页面上真实存在的方法',
    Boolean(paidCancelBtn) &&
      paidCancelBtn.attrs.bindtap === 'cancelOrder' &&
      typeof page.cancelOrder === 'function',
    paidCancelBtn ? paidCancelBtn.attrs.bindtap : 'WXML 里找不到该按钮'
  );

  record(
    'P11 该按钮的 wx:if 在「已支付未接单」下成立（按钮真的会渲染出来）',
    Boolean(paidCancelBtn) && evalWxmlCondition(paidCancelBtn.attrs['wx:if'], page.data) === true,
    paidCancelBtn
      ? paidCancelBtn.attrs['wx:if'] + ' / canCancelPaid=' + page.data.canCancelPaid
      : 'n/a'
  );

  // 等价于用户点一次按钮
  modalConfirm = true;
  page[paidCancelBtn.attrs.bindtap]();
  await wait(80);

  record(
    'P12 二次确认的确认/取消文案不超过 4 个字符（超了弹窗不出现，点了完全没反应）',
    calls.modalErrors.length === 0,
    calls.modalErrors.join(' | ') || '无超长文案'
  );

  record(
    'P13 点击按钮 → 二次确认 → 真正发出 POST /api/orders/801/cancel',
    calls.requests.some((r) => r.method === 'POST' && r.url === API + '/api/orders/801/cancel'),
    calls.requests.map((r) => r.method + ' ' + r.url).join(',') || '没有任何请求'
  );

  // 点「再想想」不发请求
  resetCalls();
  modalConfirm = false;
  page.cancelOrder();
  await wait(60);

  record(
    'P14 二次确认里点「再想想」不发取消请求',
    calls.modals.length === 1 && calls.requests.filter((r) => String(r.url).indexOf('/cancel') >= 0).length === 0,
    JSON.stringify({ modals: calls.modals.length, requests: calls.requests.map((r) => r.url) })
  );

  // 提交中（cancelling）再点一次不会重复发起退款
  resetCalls();
  modalConfirm = true;
  page.setData({ cancelling: true });
  page.cancelOrder();
  await wait(60);

  record(
    'P15 提交中重复点击不会重复发起退款',
    calls.modals.length === 0 && calls.requests.length === 0,
    JSON.stringify({ modals: calls.modals.length, requests: calls.requests.length })
  );
  page.setData({ cancelling: false });

  // 已支付 + 退款已完成：详情展示退款信息
  routes = {
    [API + '/api/orders/802']: () => ({
      statusCode: 200,
      data: {
        code: 0,
        message: '成功',
        data: {
          order: Object.assign(
            orderPayload({ id: 802, status: 'cancelled', cancel_reason: 'customer_paid_cancel' }),
            { cancel_reason_text: '已支付，顾客取消并全额退款' }
          ),
          items: [],
          status_timeline: [],
          refund: {
            refund_no: 'RF802',
            amount_cents: 5500,
            status: 'success',
            status_text: '模拟退款成功',
            channel: 'dev_mock',
            channel_text: '开发环境模拟退款',
            is_simulated: true,
            reversal: { customer_cents: 5500, merchant_income_cents: 4700, platform_fee_cents: 500, delivery_fee_cents: 300, rider_fee_cents: 0 },
            rider_fee_incurred: false,
            created_at: '2026-11-13 10:05:00',
            finished_at: '2026-11-13 10:05:30'
          }
        }
      }
    })
  };
  page = loadPage('pages/order/detail/detail.js');
  page.setData({ orderId: 802 });
  page.loadOrder();
  await wait(120);
  record(
    'P5 订单详情展示取消原因、退款金额、状态与退款单号',
    page.data.refund &&
      page.data.refundAmountYuan === '55.00' &&
      page.data.refundStatusText === '模拟退款成功' &&
      page.data.refund.refund_no === 'RF802' &&
      page.data.order.cancelReasonText === '已支付，顾客取消并全额退款',
    JSON.stringify({ amount: page.data.refundAmountYuan, status: page.data.refundStatusText })
  );
  record(
    'P6 模拟退款会显示「不代表真实资金到账」提示',
    page.data.refundIsSimulated === true,
    String(page.data.refundIsSimulated)
  );
  record(
    'P7 已取消订单不再显示取消入口',
    page.data.canCancel === false && page.data.canCancelPaid === false,
    JSON.stringify({ canCancel: page.data.canCancel, canCancelPaid: page.data.canCancelPaid })
  );

  // 商家已接单：取消入口消失
  routes = {
    [API + '/api/orders/803']: () => ({
      statusCode: 200,
      data: {
        code: 0,
        message: '成功',
        data: { order: orderPayload({ id: 803, status: 'preparing' }), items: [], status_timeline: [], refund: null }
      }
    })
  };
  page = loadPage('pages/order/detail/detail.js');
  page.setData({ orderId: 803 });
  page.loadOrder();
  await wait(120);
  record(
    'P8 商家接单后取消入口消失',
    page.data.canCancel === false && page.data.canCancelPaid === false && page.data.refund === null,
    JSON.stringify({ canCancelPaid: page.data.canCancelPaid })
  );

  // 未支付订单：只显示普通取消，不显示退款
  routes = {
    [API + '/api/orders/804']: () => ({
      statusCode: 200,
      data: {
        code: 0,
        message: '成功',
        data: { order: orderPayload({ id: 804, status: 'pending_payment', pay_remaining_seconds: 600 }), items: [], status_timeline: [], refund: null }
      }
    })
  };
  page = loadPage('pages/order/detail/detail.js');
  page.setData({ orderId: 804 });
  page.loadOrder();
  await wait(120);
  resetCalls();
  modalConfirm = true;
  page.cancelOrder();
  await wait(60);
  record(
    'P9 未支付订单只用普通取消文案（不提退款）',
    page.data.canCancel === true &&
      page.data.canCancelPaid === false &&
      calls.modals.length === 1 &&
      calls.modals[0].content.indexOf('退款') < 0,
    JSON.stringify(calls.modals)
  );

  if (typeof page.onUnload === 'function') {
    page.onUnload();
  }

  // ================= 商家订单详情：拒单 =================
  storage.auth_token = 'token-merchant';
  routes = {
    [API + '/api/merchant/orders/801']: () => ({
      statusCode: 200,
      data: {
        code: 0,
        message: '成功',
        data: {
          order: Object.assign(orderPayload(), { cancel_reason: '' }),
          items: [],
          accounting: { goods_amount_cents: 5000, packaging_fee_cents: 200, platform_fee_cents: 500, merchant_income_cents: 4700, commission_rate_bp: 1000, payable_cents: 5500 },
          refund: null
        }
      }
    })
  };
  let mPage = loadPage('pages/merchant/order-detail/order-detail.js');
  mPage.setData({ orderId: 801 });
  mPage.loadOrder();
  await wait(120);
  record(
    'M1 待接单订单显示拒单入口',
    mPage.data.canReject === true && mPage.data.canAccept === true,
    JSON.stringify({ canReject: mPage.data.canReject })
  );

  resetCalls();
  mPage.openRejectPanel();
  record('M2 拒单面板打开且理由为空', mPage.data.showRejectPanel === true && mPage.data.rejectReason === '', String(mPage.data.showRejectPanel));

  resetCalls();
  mPage.submitReject();
  record(
    'M3 理由为空时本地拦住（不发请求）',
    calls.toasts.indexOf('请填写拒单理由') >= 0 && calls.requests.length === 0,
    calls.toasts.join(',')
  );

  resetCalls();
  modalConfirm = true;
  routes[API + '/api/merchant/orders/801/reject'] = () => ({
    statusCode: 200,
    data: {
      code: 0,
      message: '已拒单，已生成全额退款记录',
      data: {
        id: 801,
        status: 'cancelled',
        cancel_reason: 'merchant_rejected',
        refund: {
          refund_no: 'RF801B',
          amount_cents: 5500,
          status: 'pending',
          status_text: '退款处理中',
          channel: 'dev_mock',
          channel_text: '开发环境模拟退款',
          is_simulated: true,
          reversal: { customer_cents: 5500, merchant_income_cents: 4700, platform_fee_cents: 500, delivery_fee_cents: 300, rider_fee_cents: 0 },
          rider_fee_incurred: false,
          created_at: '2026-11-13 10:05:00',
          finished_at: null
        }
      }
    }
  });
  mPage.onRejectReasonInput({ detail: { value: '今天备料不够' } });
  mPage.submitReject();
  await wait(80);
  const rejectReq = calls.requests.find((r) => r.url.indexOf('/801/reject') >= 0);
  record(
    'M4 拒单请求带理由，且二次确认后才发',
    Boolean(rejectReq) &&
      rejectReq.data.reason === '今天备料不够' &&
      calls.modals.length === 1 &&
      calls.modals[0].title === '确认拒单' &&
      calls.modals[0].content.indexOf('全额退款') >= 0,
    rejectReq ? JSON.stringify(rejectReq.data) : 'no request'
  );

  // 已接单：拒单入口消失
  routes = {
    [API + '/api/merchant/orders/805']: () => ({
      statusCode: 200,
      data: {
        code: 0,
        message: '成功',
        data: { order: orderPayload({ id: 805, status: 'preparing' }), items: [], accounting: null, refund: null }
      }
    })
  };
  mPage = loadPage('pages/merchant/order-detail/order-detail.js');
  mPage.setData({ orderId: 805 });
  mPage.loadOrder();
  await wait(120);
  record(
    'M5 已接单（制作中）不再显示拒单入口',
    mPage.data.canReject === false && mPage.data.canAccept === false,
    JSON.stringify({ canReject: mPage.data.canReject })
  );

  // 已取消订单：详情展示退款与原因
  routes = {
    [API + '/api/merchant/orders/806']: () => ({
      statusCode: 200,
      data: {
        code: 0,
        message: '成功',
        data: {
          order: orderPayload({ id: 806, status: 'cancelled', cancel_reason: 'merchant_rejected' }),
          items: [],
          accounting: null,
          refund: {
            refund_no: 'RF806',
            amount_cents: 5500,
            status: 'success',
            status_text: '模拟退款成功',
            channel: 'dev_mock',
            is_simulated: true,
            reason: '今天备料不够',
            reversal: { customer_cents: 5500, merchant_income_cents: 4700, platform_fee_cents: 500, delivery_fee_cents: 300, rider_fee_cents: 0 },
            rider_fee_incurred: false
          }
        }
      }
    })
  };
  mPage = loadPage('pages/merchant/order-detail/order-detail.js');
  mPage.setData({ orderId: 806 });
  mPage.loadOrder();
  await wait(120);
  record(
    'M6 商家能看到已取消订单的退款金额与状态',
    mPage.data.refund && mPage.data.refundAmountYuan === '55.00' && mPage.data.refundStatusText === '模拟退款成功',
    JSON.stringify({ amount: mPage.data.refundAmountYuan, status: mPage.data.refundStatusText })
  );

  // ================= 商家订单列表：已取消页签 =================
  routes = {
    [API + '/api/merchant/orders?scope=cancelled&page=1&page_size=10']: () => ({
      statusCode: 200,
      data: {
        code: 0,
        message: '成功',
        data: {
          list: [
            {
              id: 806,
              order_no: 'MO806',
              shop_name: '测试店铺',
              total_cents: 5500,
              status: 'cancelled',
              cancel_reason: 'merchant_rejected',
              created_at: '2026-11-13 10:00:00',
              item_count: 1,
              refund_status: 'success',
              refund_no: 'RF806',
              refund_amount_cents: 5500
            }
          ],
          page: 1,
          page_size: 10,
          total: 1,
          has_more: false
        }
      }
    })
  };
  const listPage = loadPage('pages/merchant/order-list/order-list.js');
  listPage.setData({ scope: 'cancelled', scopeLabel: '已取消' });
  listPage.loadOrders();
  await wait(120);
  const listOrders = listPage.data.orders || [];
  record(
    'M7 商家「已取消」列表展示退款金额与退款状态',
    listOrders.length === 1 &&
      listOrders[0].refundAmountYuan === '55.00' &&
      listOrders[0].refundText.indexOf('退款') >= 0,
    JSON.stringify(listOrders.map((o) => ({ amount: o.refundAmountYuan, text: o.refundText })))
  );

  // ================= 管理端订单排查：退款记录 =================
  storage.auth_token = 'token-owner';
  routes = {
    [API + '/api/super-admin/orders/801?reason=test20']: () => ({
      statusCode: 200,
      data: {
        code: 0,
        message: '成功',
        data: {
          id: 801,
          order_no: 'MO801',
          status: 'cancelled',
          total_cents: 5500,
          fees: { goods_amount_cents: 5000, packaging_fee_cents: 200, delivery_fee_cents: 300, discount_cents: 0, commission_rate_bp: 1000, platform_fee_cents: 500, merchant_income_cents: 4700, rider_fee_cents: 200, fee_rule_version: 'v1' },
          refund: {
            refund_no: 'RF801',
            amount_cents: 5500,
            status: 'success',
            status_text: '模拟退款成功',
            channel: 'dev_mock',
            channel_text: '开发环境模拟退款',
            reason: '不想要了',
            initiator_type: 'customer',
            reversal: { customer_cents: 5500, merchant_income_cents: 4700, platform_fee_cents: 500, delivery_fee_cents: 300, rider_fee_cents: 0 },
            rider_fee_incurred: false
          },
          items: []
        }
      }
    })
  };
  const adminPage = loadPage('pages/admin/system-order/system-order.js');
  adminPage.setData({ orderId: '801', reason: 'test20' });
  adminPage.search();
  await wait(120);
  record(
    'A1 管理端订单排查展示退款单号/金额/渠道/状态',
    adminPage.data.refund &&
      adminPage.data.refund.refund_no === 'RF801' &&
      adminPage.data.refund.amountYuan === '55.00' &&
      adminPage.data.refund.channelText.indexOf('模拟') >= 0,
    JSON.stringify(adminPage.data.refund)
  );
  record(
    'A2 管理端展示反向账务与骑手费是否发生',
    adminPage.data.refund &&
      adminPage.data.refund.reversalCustomerYuan === '55.00' &&
      adminPage.data.refund.reversalMerchantYuan === '47.00' &&
      adminPage.data.refund.reversalPlatformYuan === '5.00' &&
      adminPage.data.refund.reversalRiderYuan === '0.00' &&
      adminPage.data.refund.riderFeeIncurred === false,
    JSON.stringify(adminPage.data.refund)
  );

  const failed = results.filter((item) => !item.ok).length;
  fs.writeFileSync(
    path.join(__dirname, 'result-refund-pages.json'),
    JSON.stringify({ total: results.length, failed, results }, null, 2),
    'utf8'
  );
  console.log('---- summary: total=' + results.length + ' failed=' + failed);
  process.exit(failed === 0 ? 0 : 1);
}

main().catch((error) => {
  console.error('SCRIPT ERROR', error && error.stack);
  fs.writeFileSync(
    path.join(__dirname, 'result-refund-pages.json'),
    JSON.stringify({ error: String(error && error.message), results }, null, 2),
    'utf8'
  );
  process.exit(1);
});
