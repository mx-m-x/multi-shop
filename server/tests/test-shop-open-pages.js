// 第 25 轮 页面侧测试（mock wx，不连后端）
//   B 包：入驻开关关闭时商家入口隐藏、申请页显示「暂未开放申请」
//   A 包：真实支付模式下点「去支付」→ 弹确认 → 下单 → 调起 wx.requestPayment；
//         用户取消支付不算失败、订单保持待支付；开发模拟模式仍然不调收银台
const fs = require('fs');
const path = require('path');

const MINI = process.platform === 'win32'
  ? path.join(__dirname, '..', '..', 'miniprogram')
  : '/mnt/d/code/multi-shop/miniprogram';
const API = 'http://127.1:3000';
const MODAL_TEXT_MAX = 4;
const results = [];

function record(name, ok, detail) {
  results.push({ name, ok: Boolean(ok), detail });
  console.log((ok ? 'PASS ' : 'FAIL ') + name + (ok ? '' : ' :: ' + detail));
}

const storage = {};
const calls = { requests: [], toasts: [], nav: [], modals: [], modalErrors: [], payments: [] };
let routes = {};
let modalConfirm = true;

global.wx = {
  getStorageSync: (key) => (key in storage ? storage[key] : ''),
  setStorageSync: (key, value) => {
    storage[key] = value;
  },
  removeStorageSync: (key) => {
    delete storage[key];
  },
  request: (options) => {
    calls.requests.push({ url: options.url, method: options.method, data: options.data });
    const handler = routes[options.url] || routes[String(options.url).split('?')[0]];
    options.success &&
      options.success(handler ? handler(options) : { statusCode: 404, data: { code: 404, message: '未 mock', data: null } });
  },
  requestPayment: (options) => {
    calls.payments.push({
      timeStamp: options.timeStamp,
      nonceStr: options.nonceStr,
      package: options.package,
      signType: options.signType,
      paySign: options.paySign
    });

    // 由用例通过 payOutcome 控制成功/取消/失败
    if (payOutcome === 'success') {
      options.success && options.success({ errMsg: 'requestPayment:ok' });
      return;
    }

    if (payOutcome === 'cancel') {
      options.fail && options.fail({ errMsg: 'requestPayment:fail cancel' });
      return;
    }

    options.fail && options.fail({ errMsg: 'requestPayment:fail system error' });
  },
  showToast: (options) => calls.toasts.push(options.title),
  showModal: (options) => {
    calls.modals.push({ title: options.title, content: options.content, confirmText: options.confirmText, cancelText: options.cancelText });

    const tooLong = [];

    if (typeof options.confirmText === 'string' && [...options.confirmText].length > MODAL_TEXT_MAX) {
      tooLong.push('confirmText="' + options.confirmText + '"');
    }

    if (typeof options.cancelText === 'string' && [...options.cancelText].length > MODAL_TEXT_MAX) {
      tooLong.push('cancelText="' + options.cancelText + '"');
    }

    if (tooLong.length > 0) {
      calls.modalErrors.push(tooLong.join(' '));
      options.fail && options.fail({ errMsg: 'showModal:fail parameter error' });
      return;
    }

    options.success && options.success({ confirm: modalConfirm, content: '' });
  },
  navigateTo: (options) => calls.nav.push('navigateTo:' + options.url),
  redirectTo: (options) => calls.nav.push('redirectTo:' + options.url),
  navigateBack: () => calls.nav.push('navigateBack'),
  setNavigationBarTitle: () => {},
  stopPullDownRefresh: () => {},
  showActionSheet: () => {},
  switchTab: (options) => calls.nav.push('switchTab:' + options.url)
};

global.getCurrentPages = () => [{}];

let pageConfig = null;
global.Page = (config) => {
  pageConfig = config;
};

function loadPage(relativePath) {
  pageConfig = null;
  const full = path.join(MINI, relativePath);
  delete require.cache[require.resolve(full)];
  require(full);
  const config = pageConfig;

  return Object.assign({}, config, {
    data: JSON.parse(JSON.stringify(config.data || {})),
    setData(patch) {
      Object.keys(patch).forEach((key) => {
        this.data[key] = patch[key];
      });
    }
  });
}

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function resetCalls() {
  calls.requests.length = 0;
  calls.toasts.length = 0;
  calls.nav.length = 0;
  calls.modals.length = 0;
  calls.modalErrors.length = 0;
  calls.payments.length = 0;
}

function readTag(src, lt) {
  let i = lt + 1;
  const tagMatch = /^[a-zA-Z]+/.exec(src.slice(i));
  const tag = tagMatch ? tagMatch[0] : '';
  i += tag.length;

  let depth = 0;
  let inQuote = '';

  while (i < src.length) {
    const ch = src[i];

    if (inQuote) {
      if (ch === inQuote) inQuote = '';
      i += 1;
      continue;
    }

    if (ch === '"' || ch === "'") {
      inQuote = ch;
      i += 1;
      continue;
    }

    if (ch === '{' && src[i + 1] === '{') {
      depth += 1;
      i += 2;
      continue;
    }

    if (ch === '}' && src[i + 1] === '}' && depth > 0) {
      depth -= 1;
      i += 2;
      continue;
    }

    if (ch === '>' && depth === 0) {
      return { tag, attrsText: src.slice(lt + 1 + tag.length, i), end: i };
    }

    i += 1;
  }

  return { tag, attrsText: '', end: i };
}

function parseAttrs(attrsText) {
  const attrs = {};
  const re = /([A-Za-z_:][\w:.-]*)\s*=\s*"([^"]*)"/g;
  let m;

  while ((m = re.exec(attrsText)) !== null) {
    attrs[m[1]] = m[2];
  }

  return attrs;
}

function findElement(relativePath, label) {
  const src = fs.readFileSync(path.join(MINI, relativePath), 'utf8').replace(/<!--[\s\S]*?-->/g, '');
  const buttons = [];

  for (let i = 0; i < src.length; i += 1) {
    if (src[i] !== '<') continue;

    const startTag = readTag(src, i);
    if (startTag.tag !== 'button') continue;

    const close = src.indexOf('</button>', startTag.end);
    const block = src.slice(i, close < 0 ? src.length : close + 9);
    if (block.indexOf(label) < 0) continue;

    buttons.push({ tag: 'button', attrs: parseAttrs(startTag.attrsText), length: block.length });
  }

  if (buttons.length > 0) {
    buttons.sort((a, b) => a.length - b.length);
    return buttons[0];
  }

  const views = [];

  for (let i = 0; i < src.length; i += 1) {
    if (src[i] !== '<') continue;

    const startTag = readTag(src, i);
    const whole = src.slice(i, startTag.end + 1);
    const nextLt = src.indexOf('<', startTag.end + 1);
    const textAfter = nextLt < 0 ? '' : src.slice(startTag.end + 1, nextLt);

    if ((startTag.tag === 'view' || startTag.tag === 'text') && (whole.indexOf(label) >= 0 || textAfter.indexOf(label) >= 0)) {
      views.push({ tag: startTag.tag, attrs: parseAttrs(startTag.attrsText), length: whole.length });
    }
  }

  return views.length > 0 ? views[0] : null;
}

function tap(page, element, extraData) {
  const handler = element.attrs.bindtap || element.attrs.catchtap;
  const dataset = {};

  Object.keys(element.attrs).forEach((key) => {
    if (key.indexOf('data-') === 0) {
      dataset[key.slice(5).replace(/-([a-z])/g, (m, c) => c.toUpperCase())] = element.attrs[key];
    }
  });

  Object.assign(dataset, extraData || {});

  if (typeof page[handler] !== 'function') {
    return { ok: false, handler };
  }

  page[handler]({ currentTarget: { dataset }, target: { dataset } });

  return { ok: true, handler };
}

let payOutcome = 'success';

async function main() {
  // ================= B：入驻开关 =================
  const roleWxml = fs.readFileSync(path.join(MINI, 'pages/role/index.wxml'), 'utf8').replace(/<!--[\s\S]*?-->/g, '');
  const merchantButton = findElement('pages/role/index.wxml', '我是商家');

  record(
    'S1 角色页商家入口受后端开关控制（wx:if shopApplyEnabled）',
    Boolean(merchantButton) && String(merchantButton.attrs['wx:if'] || '').indexOf('shopApplyEnabled') >= 0,
    merchantButton ? JSON.stringify(merchantButton.attrs) : 'WXML 里找不到商家按钮'
  );

  storage.auth_token = '';
  routes = { [API + '/api/app/config']: () => ({ statusCode: 200, data: { code: 0, message: '成功', data: { shop_self_apply_enabled: false, payment_mode: 'dev_mock' } } }) };

  let rolePage = loadPage('pages/role/index.js');
  rolePage.loadAppConfig();
  await wait(60);

  record(
    'S2 开关关闭时前端拿到 shopApplyEnabled=false（入口不显示）',
    rolePage.data.shopApplyEnabled === false,
    String(rolePage.data.shopApplyEnabled)
  );

  resetCalls();
  tap(rolePage, merchantButton);
  await wait(40);

  record(
    'S3 旧页面缓存里点商家入口会提示暂未开放，且不发任何请求',
    calls.toasts.some((t) => t.indexOf('暂未开放') >= 0) && calls.requests.length === 0,
    JSON.stringify({ toasts: calls.toasts, reqs: calls.requests.length })
  );

  routes = { [API + '/api/app/config']: () => ({ statusCode: 200, data: { code: 0, message: '成功', data: { shop_self_apply_enabled: true, payment_mode: 'dev_mock' } } }) };
  rolePage = loadPage('pages/role/index.js');
  rolePage.loadAppConfig();
  await wait(60);

  record(
    'S4 开关打开时入口可见',
    rolePage.data.shopApplyEnabled === true,
    String(rolePage.data.shopApplyEnabled)
  );

  // 申请页：开关关闭 → 只显示提示，不查状态、不发申请
  storage.auth_token = 'token-cust';
  routes = { [API + '/api/app/config']: () => ({ statusCode: 200, data: { code: 0, message: '成功', data: { shop_self_apply_enabled: false } } }) };

  const applyPage = loadPage('pages/merchant/apply/apply.js');
  applyPage.loadConfig();
  await wait(60);

  record(
    // 第 27 轮修复项 1：开关关闭时申请页仍会查一次自己的申请状态，
    // 这样「已经是商家」的账号能看到「已通过」而不是被挡在「未开放申请」外面。
    'S5 开关关闭时申请页仍查自己的申请状态，但不显示申请表单',
    applyPage.data.shopApplyEnabled === false &&
      applyPage.data.configLoaded === true &&
      calls.requests.some((r) => String(r.url).indexOf('/api/merchant-applications/me') >= 0) &&
      applyPage.data.application === null,
    JSON.stringify({ reqs: calls.requests.map((r) => r.url), application: applyPage.data.application })
  );

  record(
    'S6 申请页有「暂未开放申请」的整页提示',
    Boolean(findElement('pages/merchant/apply/apply.wxml', '暂未开放申请')),
    'wxml'
  );

  routes = {
    [API + '/api/app/config']: () => ({ statusCode: 200, data: { code: 0, message: '成功', data: { shop_self_apply_enabled: true } } }),
    [API + '/api/merchant-applications/me']: () => ({ statusCode: 200, data: { code: 0, message: '成功', data: null } })
  };

  const applyPage2 = loadPage('pages/merchant/apply/apply.js');
  applyPage2.loadConfig();
  await wait(60);

  record(
    'S7 开关打开时申请页正常查询自己的申请状态',
    applyPage2.data.shopApplyEnabled === true &&
      calls.requests.some((r) => String(r.url).indexOf('/api/merchant-applications/me') >= 0),
    JSON.stringify(calls.requests.map((r) => r.url))
  );

  // ================= A：真实支付模式页面链路 =================
  storage.auth_token = 'token-cust';

  function orderResponse() {
    return () => ({
      statusCode: 200,
      data: {
        code: 0,
        message: '成功',
        data: {
          order: {
            id: 990,
            order_no: 'MO990',
            status: 'pending_payment',
            total_cents: 5500,
            goods_amount_cents: 5000,
            packaging_fee_cents: 200,
            delivery_fee_cents: 300,
            created_at: '2026-11-15 10:00:00',
            is_expired: false,
            pay_remaining_seconds: 600,
            cancel_reason_text: ''
          },
          items: [],
          status_timeline: [],
          refund: null,
          delivery_issue: null,
          after_sale: null
        }
      }
    });
  }

  resetCalls();
  routes = {
    [API + '/api/app/config']: () => ({ statusCode: 200, data: { code: 0, message: '成功', data: { shop_self_apply_enabled: false, payment_mode: 'wechat' } } }),
    [API + '/api/orders/990']: orderResponse()
  };

  const detailPage = loadPage('pages/order/detail/detail.js');
  detailPage.setData({ orderId: 990 });
  detailPage.loadAppConfig();
  detailPage.loadOrder();
  await wait(80);

  record(
    'S8 真实支付模式下订单详情拿到 paymentMode=wechat',
    detailPage.data.paymentMode === 'wechat',
    String(detailPage.data.paymentMode)
  );

  record(
    'S9 支付按钮文案在真实模式下是「去支付」（不再写模拟）',
    fs.readFileSync(path.join(MINI, 'pages/order/detail/detail.wxml'), 'utf8').indexOf("paymentMode === 'wechat' ? '去支付'") >= 0,
    'wxml'
  );

  // 下单 → 调起收银台（成功）
  resetCalls();
  modalConfirm = true;
  payOutcome = 'success';
  routes[API + '/api/orders/990/pay'] = () => ({
    statusCode: 200,
    data: {
      code: 0,
      message: '下单成功，请完成支付',
      data: {
        id: 990,
        mode: 'wechat',
        out_trade_no: 'MO990-1',
        amount_cents: 5500,
        pay_params: {
          timeStamp: '1700000000',
          nonceStr: 'abc123',
          package: 'prepay_id=wx123456',
          signType: 'RSA',
          paySign: 'FAKE_SIGN_FOR_TEST'
        }
      }
    }
  });

  tap(detailPage, findElement('pages/order/detail/detail.wxml', '去支付'));
  await wait(80);

  const payReq = calls.requests.find((r) => String(r.url).indexOf('/pay') >= 0) || {};

  record(
    'S10 点「去支付」→ 二次确认 → POST /api/orders/:id/pay（统一支付入口）',
    calls.modals.length === 1 &&
      calls.modals[0].title === '确认支付' &&
      payReq.method === 'POST' &&
      payReq.url === API + '/api/orders/990/pay' &&
      JSON.stringify(payReq.data) === JSON.stringify({}),
    JSON.stringify({ modal: calls.modals[0] && calls.modals[0].title, url: payReq.url })
  );

  record(
    'S11 微信返回后调用 wx.requestPayment，并原样透传 5 个参数',
    calls.payments.length === 1 &&
      calls.payments[0].package === 'prepay_id=wx123456' &&
      calls.payments[0].signType === 'RSA' &&
      calls.payments[0].nonceStr === 'abc123' &&
      calls.payments[0].paySign === 'FAKE_SIGN_FOR_TEST',
    JSON.stringify(calls.payments[0] || null)
  );

  // 用户取消支付：不报错、订单仍待支付
  resetCalls();
  modalConfirm = true;
  payOutcome = 'cancel';
  tap(detailPage, findElement('pages/order/detail/detail.wxml', '去支付'));
  await wait(80);

  record(
    'S12 用户取消支付时给出「已取消支付」提示，不当作失败',
    calls.toasts.some((t) => t.indexOf('已取消支付') >= 0) &&
      !calls.toasts.some((t) => t.indexOf('失败') >= 0),
    JSON.stringify(calls.toasts)
  );

  record(
    'S13 取消支付后会重新拉详情，订单仍是待支付（canPay=true）',
    calls.requests.some((r) => String(r.url) === API + '/api/orders/990') && detailPage.data.canPay === true,
    JSON.stringify({ canPay: detailPage.data.canPay })
  );

  record(
    'S14 页面没有打印任何支付响应内容（无 console 输出支付结果）',
    fs
      .readFileSync(path.join(MINI, 'pages/order/detail/detail.js'), 'utf8')
      .split('\n')
      .filter((line) => /console\.(log|info|warn|debug)/.test(line))
      .every((line) => line.indexOf('pay') < 0 && line.indexOf('requestPayment') < 0),
    'checked'
  );

  // 开发模拟模式：不调收银台
  resetCalls();
  modalConfirm = true;
  payOutcome = 'success';
  routes[API + '/api/app/config'] = () => ({ statusCode: 200, data: { code: 0, message: '成功', data: { payment_mode: 'dev_mock' } } });
  routes[API + '/api/orders/990/pay'] = () => ({
    statusCode: 200,
    data: { code: 0, message: '模拟支付成功', data: { id: 990, status: 'paid_pending_accept', mode: 'dev_mock', simulated: true } }
  });

  const devPage = loadPage('pages/order/detail/detail.js');
  devPage.setData({ orderId: 990 });
  devPage.loadAppConfig();
  devPage.loadOrder();
  await wait(80);

  tap(devPage, findElement('pages/order/detail/detail.wxml', '去支付'));
  await wait(80);

  record(
    'S15 开发模拟模式下不调起收银台，直接提示模拟支付成功',
    calls.payments.length === 0 && calls.toasts.some((t) => t.indexOf('模拟支付成功') >= 0),
    JSON.stringify({ payments: calls.payments.length, toasts: calls.toasts })
  );

  record('S16 本轮新增弹窗文案都不超过 4 个字符', calls.modalErrors.length === 0, calls.modalErrors.join(' | ') || '合规');

  const failed = results.filter((item) => !item.ok).length;
  fs.writeFileSync(
    path.join(__dirname, 'result-shop-open-pages.json'),
    JSON.stringify({ total: results.length, failed, results }, null, 2),
    'utf8'
  );
  console.log('---- summary: total=' + results.length + ' failed=' + failed);
  process.exit(failed === 0 ? 0 : 1);
}

main().catch((error) => {
  console.error('SCRIPT ERROR', error && error.stack);
  fs.writeFileSync(
    path.join(__dirname, 'result-shop-open-pages.json'),
    JSON.stringify({ error: String(error && error.message), results }, null, 2),
    'utf8'
  );
  process.exit(1);
});
