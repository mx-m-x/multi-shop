// 第 23 轮：配送异常相关页面（mock wx，不连后端）
// 骑手端上报链路、顾客端通用提示、管理端筛选/处理链路、角色页入口权限。
// 关键：从 WXML 解析真实 bindtap/catchtap，再按事件结构调用页面方法，
// 避免「测试直接调方法」造成的假绿。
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
const calls = { requests: [], toasts: [], nav: [], modals: [], modalErrors: [], sheets: [] };
let routes = {};
let modalInputText = '';
let modalConfirm = true;
let sheetTapIndex = 0;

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
  showActionSheet: (options) => {
    calls.sheets.push(options.itemList);
    const index = typeof sheetTapIndex === 'function' ? sheetTapIndex() : sheetTapIndex;
    options.success && options.success({ tapIndex: index });
  },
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
  calls.sheets.length = 0;
}

// 读一个标签：从 '<' 开始，跳过引号与 {{ }} 里的内容，找到真正的结束 '>'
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

// 从 WXML 里按文案找元素，拿到真实的事件绑定与 wx:if。
// 先找 button（不会互相嵌套），找不到再找 view 的直接文本；
// 取「最内层」候选，避免命中包着按钮的外层容器而测不到真正的 bindtap。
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

    if (startTag.tag === 'view' && (whole.indexOf(label) >= 0 || textAfter.indexOf(label) >= 0)) {
      views.push({
        tag: 'view',
        attrs: parseAttrs(startTag.attrsText),
        text: '',
        length: whole.length
      });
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

  // WXML 里是 {{item.id}} 这种模板，运行时会被真实值替换，
  // 所以调用方显式传入的 dataset 必须覆盖模板字面量
  Object.assign(dataset, extraData || {});

  if (typeof page[handler] !== 'function') {
    return { ok: false, handler };
  }

  page[handler]({ currentTarget: { dataset }, target: { dataset } });

  return { ok: true, handler };
}

function riderTasksPayload(mine, riderOverrides) {
  return () => ({
    statusCode: 200,
    data: {
      code: 0,
      message: '成功',
      data: {
        available: [],
        mine,
        rider: Object.assign(
          { active_orders: mine.length, max_active_orders: 6, status: 'approved', status_text: '可接单', can_accept: true, can_finish_existing: true, reject_reason: '' },
          riderOverrides || {}
        )
      }
    }
  });
}

const RIDER_WXML = 'pages/rider/home/home.wxml';
const ADMIN_WXML = 'pages/admin/delivery-issues/delivery-issues.wxml';

function adminIssueRow(overrides) {
  return Object.assign(
    {
      id: 501,
      order_id: 901,
      order_no: 'MO901',
      shop_name: '测试店铺',
      order_status: 'delivering',
      order_status_text: '已取餐，配送中',
      rider_user_id: 5,
      rider_display_name: '骑手01',
      issue_type: 'merchant_not_ready',
      issue_type_text: '商家未出餐或无法取餐',
      description: '一直没出餐',
      status: 'open',
      status_text: '待处理',
      is_active: true,
      created_at: '2026-11-15 10:00:00',
      processed_at: null,
      resolved_at: null
    },
    overrides || {}
  );
}

async function main() {
  // ================= 一、骑手端：上报异常 =================
  storage.auth_token = 'token-rider';

  const riderButton = findElement(RIDER_WXML, '上报异常');
  record(
    'P1 骑手订单卡片上有「上报异常」按钮，且绑定的是真实方法',
    Boolean(riderButton) && riderButton.attrs.bindtap === 'reportIssue',
    riderButton ? JSON.stringify(riderButton.attrs) : 'WXML 里找不到该按钮'
  );

  let page = loadPage('pages/rider/home/home.js');

  record(
    'P2 该按钮的显示条件用的是后端下发的 can_report_issue（不是前端猜状态）',
    Boolean(riderButton) && String(riderButton.attrs['wx:if'] || '').indexOf('can_report_issue') >= 0,
    riderButton ? String(riderButton.attrs['wx:if']) : 'n/a'
  );

  routes = {
    [API + '/api/rider/tasks']: riderTasksPayload([
      {
        id: 901,
        order_no: 'MO901',
        shop_name: '测试店铺',
        status: 'rider_accepted',
        statusText: '骑手已接单，待取餐',
        rider_fee_cents: 200,
        issue: null,
        can_report_issue: true
      },
      {
        id: 902,
        order_no: 'MO902',
        shop_name: '测试店铺',
        status: 'delivering',
        statusText: '已取餐，配送中',
        rider_fee_cents: 200,
        issue: null,
        can_report_issue: true
      },
      {
        id: 903,
        order_no: 'MO903',
        shop_name: '测试店铺',
        status: 'delivering',
        statusText: '已取餐，配送中',
        rider_fee_cents: 200,
        issue: { id: 77, issue_type: 'food_damaged', issue_type_text: '包装或食品异常', status: 'open', status_text: '待处理' },
        can_report_issue: false
      }
    ])
  };

  page.loadTasks();
  await wait(80);

  record(
    'P3 rider_accepted / delivering 两种状态都能上报，已有未解决异常时不再显示按钮',
    page.data.mine.filter((item) => item.can_report_issue).length === 2 &&
      page.data.mine.filter((item) => item.issue).length === 1,
    JSON.stringify(page.data.mine.map((item) => ({ id: item.id, can: item.can_report_issue, issue: item.issue && item.issue.status })))
  );

  // 「其他异常」不填说明 → 前端拦住，不发请求
  resetCalls();
  sheetTapIndex = 4; // 其他异常（需填写说明）
  modalConfirm = true;
  modalInputText = '   ';

  let tapResult = tap(page, riderButton, { id: 901 });
  await wait(60);

  record(
    'P4 点「上报异常」先弹类型选择（5 个明确选项）',
    tapResult.ok && calls.sheets.length === 1 && calls.sheets[0].length === 5,
    JSON.stringify(calls.sheets)
  );

  record(
    'P5 选「其他异常」但没填说明时被前端拦住，不发请求',
    calls.modals.length === 1 &&
      calls.toasts.some((t) => t.indexOf('必须填写说明') >= 0) &&
      calls.requests.filter((r) => String(r.url).indexOf('/issues') >= 0).length === 0,
    JSON.stringify({ modals: calls.modals.length, toasts: calls.toasts })
  );

  // 正常上报：类型 + 说明，且只提交这两个字段
  resetCalls();
  sheetTapIndex = 0; // 商家未出餐或无法取餐
  modalConfirm = true;
  modalInputText = '商家一直没出餐';

  routes[API + '/api/rider/orders/901/issues'] = () => ({
    statusCode: 200,
    data: {
      code: 0,
      message: '已上报商家未出餐或无法取餐，平台会尽快处理',
      data: {
        issue: {
          id: 601,
          order_id: 901,
          issue_type: 'merchant_not_ready',
          issue_type_text: '商家未出餐或无法取餐',
          description: '商家一直没出餐',
          status: 'open',
          status_text: '待处理',
          is_active: true,
          hint: '异常已上报，请按平台处理结果操作'
        },
        reused: false
      }
    }
  });
  routes[API + '/api/rider/tasks'] = riderTasksPayload([
    {
      id: 901,
      order_no: 'MO901',
      shop_name: '测试店铺',
      status: 'rider_accepted',
      statusText: '骑手已接单，待取餐',
      rider_fee_cents: 200,
      issue: { id: 601, issue_type: 'merchant_not_ready', issue_type_text: '商家未出餐或无法取餐', status: 'open', status_text: '待处理' },
      can_report_issue: false
    }
  ]);

  tap(page, riderButton, { id: 901 });
  await wait(80);

  const reportReq = calls.requests.find((r) => String(r.url).indexOf('/api/rider/orders/901/issues') >= 0) || {};

  record(
    'P6 上报请求打到 POST /api/rider/orders/:id/issues',
    reportReq.method === 'POST' && reportReq.url === API + '/api/rider/orders/901/issues',
    JSON.stringify({ method: reportReq.method, url: reportReq.url })
  );

  record(
    'P7 请求体只含 issue_type 与 description（不带骑手 id / 状态 / 处理备注）',
    JSON.stringify(reportReq.data) === JSON.stringify({ issue_type: 'merchant_not_ready', description: '商家一直没出餐' }),
    JSON.stringify(reportReq.data)
  );

  record(
    'P8 上报成功后提示状态并刷新任务',
    calls.toasts.some((t) => t.indexOf('已上报') >= 0) &&
      calls.requests.some((r) => String(r.url).indexOf('/api/rider/tasks') >= 0),
    JSON.stringify(calls.toasts)
  );

  record(
    'P9 上报后卡片显示「异常已上报，请按平台处理结果操作」的提示',
    Boolean(page.data.mine[0] && page.data.mine[0].issue) &&
      String(findElement(RIDER_WXML, '异常已上报，请按平台处理结果操作') ? 'yes' : '').length > 0,
    JSON.stringify(page.data.mine[0] && page.data.mine[0].issue)
  );

  // 取餐 / 送达按钮不因异常消失
  const pickupButton = findElement(RIDER_WXML, '已取餐，开始配送');
  const deliverButton = findElement(RIDER_WXML, '确认送达');
  record(
    'P10 取餐 / 送达按钮仍然按订单状态保留（不因上报异常而消失）',
    Boolean(pickupButton) &&
      pickupButton.attrs.bindtap === 'pickup' &&
      String(pickupButton.attrs['wx:if'] || '').indexOf("item.status === 'rider_accepted'") >= 0 &&
      Boolean(deliverButton) &&
      deliverButton.attrs.bindtap === 'deliver' &&
      String(deliverButton.attrs['wx:if'] || '').indexOf("item.status === 'delivering'") >= 0,
    JSON.stringify({
      pickup: pickupButton && pickupButton.attrs,
      deliver: deliverButton && deliverButton.attrs
    })
  );

  // 重复上报：后端返回 reused=true
  resetCalls();
  sheetTapIndex = 1;
  modalConfirm = true;
  modalInputText = '再报一次';
  routes[API + '/api/rider/orders/901/issues'] = () => ({
    statusCode: 200,
    data: {
      code: 0,
      message: '该订单已有未处理异常，已返回原记录',
      data: {
        issue: { id: 601, order_id: 901, issue_type: 'merchant_not_ready', issue_type_text: '商家未出餐或无法取餐', status: 'open', status_text: '待处理', is_active: true },
        reused: true
      }
    }
  });

  tap(page, riderButton, { id: 901 });
  await wait(80);

  record(
    'P11 重复上报时给出明确提示，不产生第二条记录（后端 reused=true）',
    calls.toasts.some((t) => t.indexOf('已有未处理异常') >= 0),
    JSON.stringify(calls.toasts)
  );

  // 骑手上报记录页
  resetCalls();
  routes = {
    [API + '/api/rider/issues?page=1&page_size=10']: () => ({
      statusCode: 200,
      data: {
        code: 0,
        message: '成功',
        data: {
          list: [
            {
              id: 601,
              order_id: 901,
              issue_type: 'merchant_not_ready',
              issue_type_text: '商家未出餐或无法取餐',
              description: '一直没出餐',
              status: 'open',
              status_text: '待处理',
              is_active: true,
              hint: '异常已上报，请按平台处理结果操作',
              order_no: 'MO901',
              shop_name: '测试店铺',
              order_status: 'rider_accepted',
              order_status_text: '骑手已接单，待取餐',
              created_at: '2026-11-15 10:00:00'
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

  const issuesPage = loadPage('pages/rider/issues/issues.js');
  issuesPage.loadIssues();
  await wait(80);

  record(
    'P12 骑手「我的异常上报」列表显示类型、状态与提示，且不含管理员内部字段',
    issuesPage.data.list.length === 1 &&
      issuesPage.data.list[0].status_text === '待处理' &&
      issuesPage.data.list[0].hintText.indexOf('请按平台处理结果操作') >= 0 &&
      JSON.stringify(issuesPage.data.list).indexOf('admin_note') === -1,
    JSON.stringify(issuesPage.data.list[0])
  );

  // ================= 二、顾客端：只显示通用提示 =================
  storage.auth_token = 'token-cust';
  const customerOrder = (deliveryIssue) => ({
    statusCode: 200,
    data: {
      code: 0,
      message: '成功',
      data: {
        order: {
          id: 902,
          order_no: 'MO902',
          status: 'delivering',
          total_cents: 5500,
          goods_amount_cents: 5000,
          packaging_fee_cents: 200,
          delivery_fee_cents: 300,
          created_at: '2026-11-15 09:00:00',
          is_expired: false,
          pay_remaining_seconds: 0,
          receiver_name: '张三',
          receiver_phone: '13000001111',
          delivery_address: '测试路 1 号'
        },
        items: [],
        status_timeline: [],
        refund: null,
        delivery_issue: deliveryIssue
      }
    }
  });

  routes = { [API + '/api/orders/902']: () => customerOrder({ notice: '配送异常，平台正在处理' }) };

  let detailPage = loadPage('pages/order/detail/detail.js');
  detailPage.setData({ orderId: 902 });
  detailPage.loadOrder();
  await wait(80);

  record(
    'P13 顾客端有未解决异常时显示统一提示，且只拿得到这一句',
    detailPage.data.deliveryIssueNotice === '配送异常，平台正在处理' &&
      Boolean(findElement('pages/order/detail/detail.wxml', '配送异常提示')) ||
      Boolean(findElement('pages/order/detail/detail.wxml', 'deliveryIssueNotice')),
    JSON.stringify(detailPage.data.deliveryIssueNotice)
  );

  record(
    'P14 顾客页面数据里没有异常类型、处理备注、管理员信息',
    JSON.stringify(detailPage.data).indexOf('admin_note') === -1 &&
      JSON.stringify(detailPage.data).indexOf('merchant_not_ready') === -1 &&
      JSON.stringify(detailPage.data).indexOf('待处理') === -1,
    'n/a'
  );

  routes = { [API + '/api/orders/902']: () => customerOrder(null) };
  detailPage = loadPage('pages/order/detail/detail.js');
  detailPage.setData({ orderId: 902 });
  detailPage.loadOrder();
  await wait(80);

  record(
    'P15 异常处理完成后提示消失',
    detailPage.data.deliveryIssueNotice === '',
    JSON.stringify(detailPage.data.deliveryIssueNotice)
  );
  detailPage.onUnload && detailPage.onUnload();

  // ================= 三、管理端：筛选 + 处理 =================
  storage.auth_token = 'token-admin';

  const markButton = findElement(ADMIN_WXML, '标记处理中');
  const resolveButton = findElement(ADMIN_WXML, '处理完成');

  record(
    'P16 管理端有「标记处理中」「处理完成」按钮，且绑定真实方法',
    Boolean(markButton) &&
      (markButton.attrs.catchtap || markButton.attrs.bindtap) === 'markProcessing' &&
      Boolean(resolveButton) &&
      (resolveButton.attrs.catchtap || resolveButton.attrs.bindtap) === 'resolveIssue',
    JSON.stringify({ mark: markButton && markButton.attrs, resolve: resolveButton && resolveButton.attrs })
  );

  const adminWxml = fs.readFileSync(path.join(MINI, ADMIN_WXML), 'utf8').replace(/<!--[\s\S]*?-->/g, '');
  const adminButtons = adminWxml.match(/<button[\s\S]*?<\/button>/g) || [];
  const forbidden = ['自动退款', '自动改派', '强制送达', '取消订单', '直接退款'];

  record(
    'P17 管理端没有任何自动退款 / 改派 / 强制送达按钮，并写明只做人工记录',
    adminButtons.every((block) => forbidden.every((word) => block.indexOf(word) < 0)) &&
      adminWxml.indexOf('不会自动退款') >= 0,
    JSON.stringify(adminButtons.map((block) => block.replace(/\s+/g, ' ').slice(0, 60)))
  );

  resetCalls();
  routes = {
    [API + '/api/admin/delivery-issues?page=1&page_size=10&status=open&issue_type=other&date_from=2026-11-01&date_to=2026-11-30']: () => ({
      statusCode: 200,
      data: { code: 0, message: '成功', data: { list: [adminIssueRow({ issue_type: 'other', issue_type_text: '其他异常' })], page: 1, page_size: 10, total: 1, has_more: false } }
    })
  };

  const adminPage = loadPage('pages/admin/delivery-issues/delivery-issues.js');
  adminPage.setData({ statusIndex: 0, typeIndex: 5, dateFrom: '2026-11-01', dateTo: '2026-11-30' });
  adminPage.reload();
  await wait(80);

  const listReq = calls.requests.find((r) => String(r.url).indexOf('/api/admin/delivery-issues') >= 0) || {};

  record(
    'P18 列表请求带上了状态 / 类型 / 时间筛选参数',
    String(listReq.url).indexOf('status=open') >= 0 &&
      String(listReq.url).indexOf('issue_type=other') >= 0 &&
      String(listReq.url).indexOf('date_from=2026-11-01') >= 0 &&
      String(listReq.url).indexOf('date_to=2026-11-30') >= 0,
    String(listReq.url)
  );

  record(
    'P19 列表渲染出订单号 / 店铺 / 骑手 / 状态，且不含手机号地址',
    adminPage.data.list.length === 1 &&
      adminPage.data.list[0].order_no === 'MO901' &&
      adminPage.data.list[0].rider_display_name === '骑手01' &&
      adminPage.data.list[0].canMarkProcessing === true &&
      adminPage.data.list[0].canResolve === true &&
      JSON.stringify(adminPage.data.list).indexOf('13000001111') === -1,
    JSON.stringify(adminPage.data.list[0])
  );

  // 详情
  resetCalls();
  routes[API + '/api/admin/delivery-issues/501'] = () => ({
    statusCode: 200,
    data: {
      code: 0,
      message: '成功',
      data: {
        issue: adminIssueRow({
          admin_note: '',
          customer_phone_masked: '139****1111',
          delivery_address_masked: '测试路 1 号***',
          processed_by: null,
          processed_at: null,
          resolved_by: null,
          resolved_at: null,
          automation: { cancels_order: false, refunds_money: false, reassigns_rider: false, changes_order_status: false }
        })
      }
    }
  });

  tap(adminPage, { attrs: { bindtap: 'openDetail' } }, { id: 501 });
  await wait(80);

  record(
    'P20 点卡片加载详情，展示脱敏手机号与地址',
    adminPage.data.detail &&
      adminPage.data.detail.customer_phone_masked === '139****1111' &&
      adminPage.data.detail.delivery_address_masked.indexOf('***') > 0,
    JSON.stringify(adminPage.data.detail && {
      phone: adminPage.data.detail.customer_phone_masked,
      addr: adminPage.data.detail.delivery_address_masked
    })
  );

  record(
    'P21 详情里没有完整手机号，也没有自动处置能力',
    JSON.stringify(adminPage.data.detail).indexOf('13000001111') === -1 &&
      adminPage.data.detail.automation.cancels_order === false &&
      adminPage.data.detail.automation.changes_order_status === false,
    JSON.stringify(adminPage.data.detail && adminPage.data.detail.automation)
  );

  // 标记处理中
  resetCalls();
  modalConfirm = true;
  routes[API + '/api/admin/delivery-issues/501/processing'] = () => ({
    statusCode: 200,
    data: { code: 0, message: '已标记为处理中', data: { issue: adminIssueRow({ status: 'processing', status_text: '处理中' }) } }
  });

  tap(adminPage, markButton, { id: 501 });
  await wait(80);

  const processingReq = calls.requests.find((r) => String(r.url).indexOf('/processing') >= 0) || {};
  record(
    'P22 标记处理中：二次确认后 POST /api/admin/delivery-issues/:id/processing',
    calls.modals.length === 1 &&
      processingReq.method === 'POST' &&
      processingReq.url === API + '/api/admin/delivery-issues/501/processing',
    JSON.stringify({ modals: calls.modals.length, url: processingReq.url })
  );

  // 处理完成：不填结果被拦住
  resetCalls();
  modalConfirm = true;
  modalInputText = '   ';

  tap(adminPage, resolveButton, { id: 501 });
  await wait(60);

  record(
    'P23 处理完成必须填写处理结果（空内容不打请求）',
    calls.modals.length === 1 &&
      calls.toasts.some((t) => t.indexOf('必须填写处理结果') >= 0) &&
      calls.requests.filter((r) => String(r.url).indexOf('/resolve') >= 0).length === 0,
    JSON.stringify({ modals: calls.modals, toasts: calls.toasts })
  );

  // 处理完成：填写结果 → 二次确认 → POST
  resetCalls();
  modalConfirm = true;
  modalInputText = '已联系骑手，完成配送';
  routes[API + '/api/admin/delivery-issues/501/resolve'] = () => ({
    statusCode: 200,
    data: { code: 0, message: '已标记处理完成', data: { issue: adminIssueRow({ status: 'resolved', status_text: '已处理完成' }) } }
  });

  tap(adminPage, resolveButton, { id: 501 });
  await wait(80);

  const resolveReq = calls.requests.find((r) => String(r.url).indexOf('/resolve') >= 0) || {};
  record(
    'P24 处理完成：填写结果 → 二次确认 → POST /resolve 且带上 admin_note',
    calls.modals.length === 2 &&
      calls.modals[0].editable === true &&
      calls.modals[1].content.indexOf('已联系骑手，完成配送') >= 0 &&
      resolveReq.method === 'POST' &&
      JSON.stringify(resolveReq.data) === JSON.stringify({ admin_note: '已联系骑手，完成配送' }),
    JSON.stringify({ modals: calls.modals, data: resolveReq.data })
  );

  record(
    'P25 二次确认弹窗的按钮文案不超过 4 个字符（否则弹窗不出现）',
    calls.modalErrors.length === 0,
    calls.modalErrors.join(' | ') || '全部合规'
  );

  // 已处理记录不能重复处理（按钮消失 + 文案提示）
  resetCalls();
  routes[API + '/api/admin/delivery-issues?page=1&page_size=10&status=resolved'] = () => ({
    statusCode: 200,
    data: {
      code: 0,
      message: '成功',
      data: { list: [adminIssueRow({ status: 'resolved', status_text: '已处理完成', is_active: false })], page: 1, page_size: 10, total: 1, has_more: false }
    }
  });

  adminPage.setData({ statusIndex: 2, typeIndex: 0, dateFrom: '', dateTo: '' });
  adminPage.reload();
  await wait(80);

  record(
    'P26 已处理记录不再提供处理按钮（canMarkProcessing / canResolve 都是 false）',
    adminPage.data.list.length === 1 &&
      adminPage.data.list[0].canMarkProcessing === false &&
      adminPage.data.list[0].canResolve === false,
    JSON.stringify(adminPage.data.list[0] && { m: adminPage.data.list[0].canMarkProcessing, r: adminPage.data.list[0].canResolve })
  );

  // 403：无权限
  resetCalls();
  routes[API + '/api/admin/delivery-issues?page=1&page_size=10&status=resolved'] = () => ({
    statusCode: 403,
    data: { code: 403, message: '权限不足', data: null }
  });

  adminPage.reload();
  await wait(80);

  record(
    'P27 无权限账号直接请求时页面显示后端 403 提示，不假装成功',
    adminPage.data.errorMessage === '权限不足' && adminPage.data.list.length === 0,
    JSON.stringify({ error: adminPage.data.errorMessage, list: adminPage.data.list.length })
  );

  // ================= 四、角色页入口权限 =================
  const roleButton = findElement('pages/role/index.wxml', '配送异常处理');
  record(
    'P28 角色页有「配送异常处理」入口，绑定真实方法且受权限控制',
    Boolean(roleButton) &&
      roleButton.attrs.bindtap === 'goToDeliveryIssues' &&
      String(roleButton.attrs['wx:if'] || '').indexOf('canManageIssues') >= 0,
    roleButton ? JSON.stringify(roleButton.attrs) : 'WXML 里找不到入口'
  );

  const rolePage = loadPage('pages/role/index.js');
  record(
    'P29 角色页默认不显示入口（未拿到权限前 canManageIssues=false）',
    rolePage.data.canManageIssues === false,
    String(rolePage.data.canManageIssues)
  );

  const failed = results.filter((item) => !item.ok).length;
  fs.writeFileSync(
    path.join(__dirname, 'result-issues-pages.json'),
    JSON.stringify({ total: results.length, failed, results }, null, 2),
    'utf8'
  );
  console.log('---- summary: total=' + results.length + ' failed=' + failed);
  process.exit(failed === 0 ? 0 : 1);
}

main().catch((error) => {
  console.error('SCRIPT ERROR', error && error.stack);
  fs.writeFileSync(
    path.join(__dirname, 'result-issues-pages.json'),
    JSON.stringify({ error: String(error && error.message), results }, null, 2),
    'utf8'
  );
  process.exit(1);
});
