// 第 24 轮：取消申请相关页面（mock wx，不连后端）
// 顾客端：申请取消（原因必填 + 二次确认）→ 审核中提示 → 拒绝理由 → 同意后取消 + 退款
// 商家端：待处理标识、同意（二次确认）、拒绝（必填理由）、待审核时不能点制作完成
// 关键：从 WXML 解析真实 bindtap/wx:if，再按事件结构调用页面方法。
const fs = require('fs');
const path = require('path');

const MINI =
  process.platform === 'win32'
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
const calls = { requests: [], toasts: [], nav: [], modals: [], modalErrors: [] };
let routes = {};
let modalInputText = '';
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
    calls.requests.push({ url: options.url, method: options.method, data: options.data, header: options.header || {} });
    const handler = routes[options.url] || routes[String(options.url).split('?')[0]];
    options.success &&
      options.success(handler ? handler(options) : { statusCode: 404, data: { code: 404, message: '未 mock', data: null } });
  },
  showToast: (options) => calls.toasts.push(options.title),
  showModal: (options) => {
    calls.modals.push({
      title: options.title,
      content: options.content,
      editable: Boolean(options.editable),
      confirmText: options.confirmText,
      cancelText: options.cancelText
    });

    const tooLong = [];

    if (typeof options.confirmText === 'string' && [...options.confirmText].length > MODAL_TEXT_MAX) {
      tooLong.push('confirmText="' + options.confirmText + '"(' + [...options.confirmText].length + '字)');
    }

    if (typeof options.cancelText === 'string' && [...options.cancelText].length > MODAL_TEXT_MAX) {
      tooLong.push('cancelText="' + options.cancelText + '"(' + [...options.cancelText].length + '字)');
    }

    if (tooLong.length > 0) {
      calls.modalErrors.push(tooLong.join(' ') + '，超过 showModal 的 ' + MODAL_TEXT_MAX + ' 字符限制');
      options.fail && options.fail({ errMsg: 'showModal:fail parameter error' });
      return;
    }

    options.success && options.success({ confirm: modalConfirm, content: modalInputText });
  },
  navigateTo: (options) => calls.nav.push('navigateTo:' + options.url),
  redirectTo: (options) => calls.nav.push('redirectTo:' + options.url),
  navigateBack: () => calls.nav.push('navigateBack'),
  setNavigationBarTitle: () => {},
  stopPullDownRefresh: () => {},
  showActionSheet: () => {}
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
        if (/[.[]/.test(key)) {
          const segs = key.replace(/\[(\d+)\]/g, '.$1').split('.');
          let cursor = this.data;

          for (let i = 0; i < segs.length - 1; i += 1) {
            if (cursor[segs[i]] === undefined) cursor[segs[i]] = {};
            cursor = cursor[segs[i]];
          }

          cursor[segs[segs.length - 1]] = patch[key];
          return;
        }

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
}

// 读标签：跳过引号与 {{ }}，属性里可能有 '>'（例如 wx:if="{{list.length > 0}}"）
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
  const src = fs
    .readFileSync(path.join(MINI, relativePath), 'utf8')
    .replace(/<!--[\s\S]*?-->/g, '');

  const buttons = [];

  for (let i = 0; i < src.length; i += 1) {
    if (src[i] !== '<') continue;

    const startTag = readTag(src, i);

    if (startTag.tag !== 'button') continue;

    const close = src.indexOf('</button>', startTag.end);
    const block = src.slice(i, close < 0 ? src.length : close + 9);

    if (block.indexOf(label) < 0) continue;

    buttons.push({
      tag: 'button',
      attrs: parseAttrs(startTag.attrsText),
      text: block.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim(),
      length: block.length
    });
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
      views.push({ tag: 'view', attrs: parseAttrs(startTag.attrsText), text: textAfter, length: whole.length });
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

const CUSTOMER_DETAIL = 'pages/order/detail/detail.js';
const CUSTOMER_WXML = 'pages/order/detail/detail.wxml';
const MERCHANT_DETAIL = 'pages/merchant/order-detail/order-detail.js';
const MERCHANT_WXML = 'pages/merchant/order-detail/order-detail.wxml';

function customerOrderPayload(overrides) {
  return Object.assign(
    {
      id: 950,
      order_no: 'MO950',
      status: 'preparing',
      total_cents: 5500,
      goods_amount_cents: 5000,
      packaging_fee_cents: 200,
      delivery_fee_cents: 300,
      created_at: '2026-11-15 10:00:00',
      is_expired: false,
      pay_remaining_seconds: 0,
      receiver_name: '张三',
      receiver_phone: '13000003333',
      delivery_address: '测试路 1 号'
    },
    overrides || {}
  );
}

function customerOrderResponse(orderOverrides, afterSale, refund) {
  return () => ({
    statusCode: 200,
    data: {
      code: 0,
      message: '成功',
      data: {
        order: customerOrderPayload(orderOverrides),
        items: [],
        status_timeline: [],
        refund: refund || null,
        delivery_issue: null,
        after_sale: afterSale || null
      }
    }
  });
}

async function main() {
  // ================= 一、顾客端 =================
  storage.auth_token = 'token-cust';

  const applyButton = findElement(CUSTOMER_WXML, '申请取消');

  record(
    'C1 顾客订单详情有「申请取消」按钮，且绑定真实方法',
    Boolean(applyButton) && applyButton.attrs.bindtap === 'applyCancel',
    applyButton ? JSON.stringify(applyButton.attrs) : 'WXML 里找不到该按钮'
  );

  record(
    'C2 按钮显示条件由 canApplyCancel 控制（后端决定能否申请）',
    Boolean(applyButton) && String(applyButton.attrs['wx:if'] || '').indexOf('canApplyCancel') >= 0,
    applyButton ? String(applyButton.attrs['wx:if']) : 'n/a'
  );

  // preparing：可以申请
  routes = { [API + '/api/orders/950']: customerOrderResponse() };
  let page = loadPage(CUSTOMER_DETAIL);
  page.setData({ orderId: 950 });
  page.loadOrder();
  await wait(80);

  record(
    'C3 preparing 订单显示申请入口（canApplyCancel=true，未显示审核中）',
    page.data.canApplyCancel === true && page.data.cancelApplyPending === false,
    JSON.stringify({ canApplyCancel: page.data.canApplyCancel, pending: page.data.cancelApplyPending })
  );

  // 原因空 → 不发请求
  resetCalls();
  modalConfirm = true;
  modalInputText = '   ';
  tap(page, applyButton);
  await wait(60);

  record(
    'C4 不填原因被前端拦住（不打请求）',
    calls.modals.length === 1 &&
      calls.toasts.some((t) => t.indexOf('请填写取消原因') >= 0) &&
      calls.requests.filter((r) => String(r.url).indexOf('/after-sales') >= 0).length === 0,
    JSON.stringify({ modals: calls.modals.length, toasts: calls.toasts })
  );

  // 正常申请：填原因 → 二次确认 → POST
  resetCalls();
  modalConfirm = true;
  modalInputText = '家里有事，做不了了';
  routes[API + '/api/orders/950/after-sales'] = () => ({
    statusCode: 200,
    data: {
      code: 0,
      message: '取消申请已提交，等待商家审核',
      data: {
        after_sale: {
          id: 701,
          order_id: 950,
          type: 'cancel_full',
          status: 'pending',
          status_text: '待商家审核',
          is_pending: true,
          reason: '家里有事，做不了了',
          merchant_note: '',
          refund_id: null
        }
      }
    }
  });
  routes[API + '/api/orders/950'] = customerOrderResponse({}, {
    id: 701,
    order_id: 950,
    type: 'cancel_full',
    status: 'pending',
    status_text: '待商家审核',
    is_pending: true,
    reason: '家里有事，做不了了',
    merchant_note: '',
    refund_id: null
  });

  tap(page, applyButton);
  await wait(80);

  const applyReq = calls.requests.find((r) => String(r.url).indexOf('/after-sales') >= 0) || {};

  record(
    'C5 申请需要二次确认（先填原因、再确认）且请求打到 POST /api/orders/:id/after-sales',
    calls.modals.length === 2 &&
      calls.modals[0].editable === true &&
      calls.modals[1].content.indexOf('家里有事') >= 0 &&
      applyReq.method === 'POST' &&
      applyReq.url === API + '/api/orders/950/after-sales',
    JSON.stringify({ modals: calls.modals.map((m) => m.title), url: applyReq.url })
  );

  record(
    'C6 请求体只有 type 与 reason（不带 merchant_id / reviewed_by / 金额）',
    JSON.stringify(applyReq.data) === JSON.stringify({ type: 'cancel_full', reason: '家里有事，做不了了' }),
    JSON.stringify(applyReq.data)
  );

  record(
    'C7 提交后显示「取消申请审核中」，且不再显示申请入口',
    page.data.cancelApplyPending === true &&
      page.data.canApplyCancel === false &&
      Boolean(findElement(CUSTOMER_WXML, '取消申请审核中')),
    JSON.stringify({ pending: page.data.cancelApplyPending, can: page.data.canApplyCancel })
  );

  // ready_for_pickup 也可以申请
  routes = { [API + '/api/orders/951']: customerOrderResponse({ id: 951, status: 'ready_for_pickup' }) };
  let page2 = loadPage(CUSTOMER_DETAIL);
  page2.setData({ orderId: 951 });
  page2.loadOrder();
  await wait(80);

  record(
    'C8 ready_for_pickup 订单也显示申请入口',
    page2.data.canApplyCancel === true && page2.data.order.status === 'ready_for_pickup',
    JSON.stringify({ can: page2.data.canApplyCancel, status: page2.data.order && page2.data.order.status })
  );

  // rider_accepted 及以后：入口消失
  routes = { [API + '/api/orders/952']: customerOrderResponse({ id: 952, status: 'rider_accepted' }) };
  const page3 = loadPage(CUSTOMER_DETAIL);
  page3.setData({ orderId: 952 });
  page3.loadOrder();
  await wait(80);

  record(
    'C9 骑手接单后申请入口消失（canApplyCancel=false）',
    page3.data.canApplyCancel === false && page3.data.cancelApplyPending === false,
    JSON.stringify({ can: page3.data.canApplyCancel })
  );

  // 商家拒绝后：显示理由，入口重新出现
  routes = {
    [API + '/api/orders/953']: customerOrderResponse({ id: 953, status: 'preparing' }, {
      id: 702,
      order_id: 953,
      type: 'cancel_full',
      status: 'rejected',
      status_text: '商家已拒绝取消',
      is_pending: false,
      reason: '不想要了',
      merchant_note: '已经下锅，无法取消',
      refund_id: null
    })
  };
  const page4 = loadPage(CUSTOMER_DETAIL);
  page4.setData({ orderId: 953 });
  page4.loadOrder();
  await wait(80);

  record(
    'C10 商家拒绝后显示拒绝理由，订单继续（仍可再次申请）',
    page4.data.cancelApplyRejected === true &&
      page4.data.cancelApplyNote.indexOf('已经下锅') >= 0 &&
      page4.data.canApplyCancel === true &&
      page4.data.order.status === 'preparing',
    JSON.stringify({ note: page4.data.cancelApplyNote, can: page4.data.canApplyCancel })
  );

  // 商家同意后：订单已取消 + 退款卡片
  routes = {
    [API + '/api/orders/954']: customerOrderResponse(
      { id: 954, status: 'cancelled', cancel_reason: 'customer_cancel_approved', cancel_reason_text: '顾客申请取消，商家同意并全额退款' },
      {
        id: 703,
        order_id: 954,
        type: 'cancel_full',
        status: 'approved',
        status_text: '商家已同意取消',
        is_pending: false,
        reason: '不想要了',
        merchant_note: '',
        refund_id: 88
      },
      {
        refund_no: 'RF954',
        order_id: 954,
        refund_type: 'full',
        amount_cents: 5500,
        reason: '不想要了',
        initiator_type: 'merchant',
        channel: 'dev_mock',
        channel_text: '开发环境模拟退款',
        status: 'pending',
        status_text: '退款处理中',
        is_simulated: true,
        reversal: { customer_cents: 5500, merchant_income_cents: 5000, platform_fee_cents: 0, delivery_fee_cents: 0, rider_fee_cents: 0 },
        rider_fee_incurred: false,
        created_at: '2026-11-15 10:05:00',
        finished_at: null
      }
    )
  };
  const page5 = loadPage(CUSTOMER_DETAIL);
  page5.setData({ orderId: 954 });
  page5.loadOrder();
  await wait(80);

  record(
    'C11 商家同意后显示订单已取消与退款状态（不宣称已到账）',
    page5.data.order.status === 'cancelled' &&
      page5.data.refundStatusText === '退款处理中' &&
      page5.data.refundAmountYuan === '55.00' &&
      page5.data.canApplyCancel === false &&
      page5.data.cancelApplyPending === false,
    JSON.stringify({ status: page5.data.order.status, refund: page5.data.refundStatusText })
  );

  if (typeof page5.onUnload === 'function') page5.onUnload();
  if (typeof page4.onUnload === 'function') page4.onUnload();
  if (typeof page3.onUnload === 'function') page3.onUnload();
  if (typeof page2.onUnload === 'function') page2.onUnload();
  if (typeof page.onUnload === 'function') page.onUnload();

  // ================= 二、商家端 =================
  storage.auth_token = 'token-merchant';

  const approveButton = findElement(MERCHANT_WXML, '同意取消并退款');
  const rejectButton = findElement(MERCHANT_WXML, '拒绝申请');

  record(
    'M1 商家详情有「同意取消并退款」「拒绝申请」按钮，且绑定真实方法',
    Boolean(approveButton) &&
      approveButton.attrs.bindtap === 'approveAfterSale' &&
      Boolean(rejectButton) &&
      rejectButton.attrs.bindtap === 'rejectAfterSale',
    JSON.stringify({ approve: approveButton && approveButton.attrs, reject: rejectButton && rejectButton.attrs })
  );

  const pendingAfterSale = {
    id: 801,
    order_id: 960,
    type: 'cancel_full',
    status: 'pending',
    status_text: '待商家审核',
    is_pending: true,
    reason: '家里有事',
    merchant_note: '',
    refund_id: null
  };

  function merchantResponse(afterSale, overrides) {
    return () => ({
      statusCode: 200,
      data: {
        code: 0,
        message: '成功',
        data: {
          order: Object.assign(
            { id: 960, order_no: 'MO960', status: 'preparing', total_cents: 5500, goods_amount_cents: 5000, packaging_fee_cents: 200, delivery_fee_cents: 300, created_at: '2026-11-15 10:00:00' },
            overrides || {}
          ),
          items: [],
          accounting: { goods_amount_cents: 5000, packaging_fee_cents: 200, platform_fee_cents: 0, merchant_income_cents: 5200, commission_rate_bp: 0, payable_cents: 5500 },
          refund: null,
          after_sale: afterSale || null
        }
      }
    });
  }

  routes = { [API + '/api/merchant/orders/960']: merchantResponse(pendingAfterSale) };
  let mPage = loadPage(MERCHANT_DETAIL);
  mPage.setData({ orderId: 960 });
  mPage.loadOrder();
  await wait(80);

  record(
    'M2 待处理的取消申请有明确标识，并显示顾客原因',
    mPage.data.hasPendingAfterSale === true &&
      mPage.data.afterSaleStatusText === '待商家审核' &&
      mPage.data.afterSaleReason === '家里有事' &&
      Boolean(findElement(MERCHANT_WXML, '待处理')),
    JSON.stringify({ pending: mPage.data.hasPendingAfterSale, reason: mPage.data.afterSaleReason })
  );

  record(
    'M3 待审核期间不能点「制作完成」（canReady=false）',
    mPage.data.canReady === false,
    String(mPage.data.canReady)
  );

  // 同意：二次确认
  resetCalls();
  modalConfirm = true;
  routes[API + '/api/merchant/after-sales/801/approve'] = () => ({
    statusCode: 200,
    data: {
      code: 0,
      message: '已同意取消，已生成全额退款记录',
      data: {
        order_id: 960,
        status: 'cancelled',
        cancel_reason: 'customer_cancel_approved',
        after_sale: Object.assign({}, pendingAfterSale, { status: 'approved', status_text: '商家已同意取消', is_pending: false, refund_id: 99 }),
        refund: { refund_no: 'RF960', amount_cents: 5500, status: 'pending', status_text: '退款处理中', channel: 'dev_mock', is_simulated: true, reversal: {} },
        refund_created: true
      }
    }
  });

  tap(mPage, approveButton);
  await wait(60);

  const approveReq = calls.requests.find((r) => String(r.url).indexOf('/approve') >= 0) || {};

  record(
    'M4 同意需要二次确认，请求打到 POST /api/merchant/after-sales/:id/approve',
    calls.modals.length === 1 &&
      approveReq.method === 'POST' &&
      approveReq.url === API + '/api/merchant/after-sales/801/approve',
    JSON.stringify({ modals: calls.modals.map((m) => m.title), url: approveReq.url })
  );

  // 拒绝：必须填理由
  resetCalls();
  modalConfirm = true;
  modalInputText = '   ';
  tap(mPage, rejectButton);
  await wait(60);

  record(
    'M5 拒绝不填理由被前端拦住（不打请求）',
    calls.modals.length === 1 &&
      calls.toasts.some((t) => t.indexOf('必须填写理由') >= 0) &&
      calls.requests.filter((r) => String(r.url).indexOf('/reject') >= 0).length === 0,
    JSON.stringify({ modals: calls.modals.length, toasts: calls.toasts })
  );

  resetCalls();
  modalConfirm = true;
  modalInputText = '已经下锅，无法取消';
  routes[API + '/api/merchant/after-sales/801/reject'] = () => ({
    statusCode: 200,
    data: {
      code: 0,
      message: '已拒绝取消申请，订单继续原流程',
      data: {
        order_id: 960,
        order_status: 'preparing',
        after_sale: Object.assign({}, pendingAfterSale, { status: 'rejected', status_text: '商家已拒绝取消', is_pending: false, merchant_note: '已经下锅，无法取消' })
      }
    }
  });

  tap(mPage, rejectButton);
  await wait(60);

  const rejectReq = calls.requests.find((r) => String(r.url).indexOf('/reject') >= 0) || {};

  record(
    'M6 拒绝带理由提交到 POST /api/merchant/after-sales/:id/reject',
    rejectReq.method === 'POST' &&
      rejectReq.url === API + '/api/merchant/after-sales/801/reject' &&
      JSON.stringify(rejectReq.data) === JSON.stringify({ merchant_note: '已经下锅，无法取消' }),
    JSON.stringify({ url: rejectReq.url, data: rejectReq.data })
  );

  // 拒绝之后：制作完成恢复可用
  routes[API + '/api/merchant/orders/960'] = merchantResponse(
    Object.assign({}, pendingAfterSale, { status: 'rejected', status_text: '商家已拒绝取消', is_pending: false, merchant_note: '已经下锅，无法取消' })
  );
  mPage = loadPage(MERCHANT_DETAIL);
  mPage.setData({ orderId: 960 });
  mPage.loadOrder();
  await wait(80);

  record(
    'M7 拒绝后恢复「制作完成」按钮，并显示拒绝理由',
    mPage.data.canReady === true &&
      mPage.data.hasPendingAfterSale === false &&
      mPage.data.afterSaleNote.indexOf('已经下锅') >= 0,
    JSON.stringify({ canReady: mPage.data.canReady, note: mPage.data.afterSaleNote })
  );

  // 同意后：显示退款单号
  routes = {
    [API + '/api/merchant/orders/961']: () => ({
      statusCode: 200,
      data: {
        code: 0,
        message: '成功',
        data: {
          order: { id: 961, order_no: 'MO961', status: 'cancelled', cancel_reason: 'customer_cancel_approved', total_cents: 5500, goods_amount_cents: 5000, packaging_fee_cents: 200, delivery_fee_cents: 300, created_at: '2026-11-15 10:00:00' },
          items: [],
          accounting: null,
          refund: { refund_no: 'RF961', amount_cents: 5500, status: 'pending', status_text: '退款处理中', channel: 'dev_mock', is_simulated: true, reversal: {} },
          after_sale: { id: 802, order_id: 961, type: 'cancel_full', status: 'approved', status_text: '商家已同意取消', is_pending: false, reason: '不想要了', merchant_note: '', refund_id: 100 }
        }
      }
    })
  };
  const mPage2 = loadPage(MERCHANT_DETAIL);
  mPage2.setData({ orderId: 961 });
  mPage2.loadOrder();
  await wait(80);

  record(
    'M8 同意后商家详情展示申请状态、审核结果与退款单号',
    mPage2.data.afterSaleStatusText === '商家已同意取消' &&
      mPage2.data.refund &&
      mPage2.data.refund.refund_no === 'RF961' &&
      mPage2.data.refundStatusText === '退款处理中' &&
      mPage2.data.canReady === false,
    JSON.stringify({ status: mPage2.data.afterSaleStatusText, refundNo: mPage2.data.refund && mPage2.data.refund.refund_no })
  );

  // ================= 三、商家列表标识 =================
  storage.auth_token = 'token-merchant';
  routes = {
    [API + '/api/merchant/orders?scope=processing&page=1&page_size=10']: () => ({
      statusCode: 200,
      data: {
        code: 0,
        message: '成功',
        data: {
          list: [
            { id: 970, order_no: 'MO970', shop_name: '测试店铺', total_cents: 5500, status: 'preparing', created_at: '2026-11-15 10:00:00', item_count: 1, after_sales_pending_id: 803, after_sales_status: 'pending' },
            { id: 971, order_no: 'MO971', shop_name: '测试店铺', total_cents: 2000, status: 'preparing', created_at: '2026-11-15 09:00:00', item_count: 1, after_sales_pending_id: null, after_sales_status: null }
          ],
          page: 1,
          page_size: 10,
          total: 2,
          has_more: false
        }
      }
    })
  };

  const listPage = loadPage('pages/merchant/order-list/order-list.js');
  listPage.setData({ scope: 'processing' });
  listPage.loadOrders();
  await wait(80);

  record(
    'M9 商家订单列表对「待审核取消申请」有明确标识',
    (listPage.data.orders || []).length === 2 &&
      listPage.data.orders[0].hasPendingAfterSale === true &&
      listPage.data.orders[1].hasPendingAfterSale === false &&
      Boolean(findElement('pages/merchant/order-list/order-list.wxml', '顾客申请取消，待你审核')),
    JSON.stringify((listPage.data.orders || []).map((o) => o.hasPendingAfterSale))
  );

  // ================= 四、管理端只读展示 =================
  storage.auth_token = 'token-owner';
  routes = {
    [API + '/api/super-admin/orders/980?reason=test24']: () => ({
      statusCode: 200,
      data: {
        code: 0,
        message: '成功',
        data: {
          id: 980,
          order_no: 'MO980',
          status: 'preparing',
          total_cents: 5500,
          fees: null,
          refund: null,
          after_sales: [
            { id: 804, status: 'rejected', status_text: '商家已拒绝取消', reason: '不想要了', merchant_note: '已下锅', requested_by_name: '顾客01', reviewed_by_name: '商家01', created_at: '2026-11-15 10:00:00', read_only: true }
          ],
          items: [],
          customer: { id: 4, nickname: '顾客01' },
          rider: null
        }
      }
    })
  };

  const adminPage = loadPage('pages/admin/system-order/system-order.js');
  adminPage.setData({ orderId: '980', reason: 'test24' });
  adminPage.search();
  await wait(80);

  record(
    'A1 管理端订单排查能看到申请记录（只读）',
    (adminPage.data.afterSales || []).length === 1 &&
      adminPage.data.afterSales[0].statusText === '商家已拒绝取消' &&
      adminPage.data.afterSales[0].note === '已下锅',
    JSON.stringify(adminPage.data.afterSales)
  );

  record(
    'A2 管理端页面没有「强制同意 / 强制退款」按钮',
    (() => {
      const wxml = fs
        .readFileSync(path.join(MINI, 'pages/admin/system-order/system-order.wxml'), 'utf8')
        .replace(/<!--[\s\S]*?-->/g, '');
      const buttons = wxml.match(/<button[\s\S]*?<\/button>/g) || [];
      const forbidden = ['强制同意', '强制退款', '强制取消'];
      return buttons.every((block) => forbidden.every((word) => block.indexOf(word) < 0)) && wxml.indexOf('没有管理员强制同意或强制退款') >= 0;
    })(),
    'checked'
  );

  // ================= 五、本轮页面弹窗文案合规 =================
  record(
    'A3 本轮新增弹窗的按钮文案都不超过 4 个字符',
    calls.modalErrors.length === 0,
    calls.modalErrors.join(' | ') || '全部合规'
  );

  const failed = results.filter((item) => !item.ok).length;
  fs.writeFileSync(
    path.join(__dirname, 'result-after-sales-pages.json'),
    JSON.stringify({ total: results.length, failed, results }, null, 2),
    'utf8'
  );
  console.log('---- summary: total=' + results.length + ' failed=' + failed);
  process.exit(failed === 0 ? 0 : 1);
}

main().catch((error) => {
  console.error('SCRIPT ERROR', error && error.stack);
  fs.writeFileSync(
    path.join(__dirname, 'result-after-sales-pages.json'),
    JSON.stringify({ error: String(error && error.message), results }, null, 2),
    'utf8'
  );
  process.exit(1);
});
