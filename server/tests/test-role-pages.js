// 第 22 轮：角色页（pages/role/index）真实点击链路测试
// 重点不是「文案写对没有」，而是「点在 WXML 里那个按钮上，弹窗真的弹出来、确认真的跳转」。
// 从 WXML 解析按钮的真实 bindtap 与 data-role，再按事件结构调用页面方法，避免直接调方法造成的假绿。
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

// ---------- mock wx（showModal 复刻微信的 4 字校验） ----------
const storage = {};
const calls = { requests: [], toasts: [], nav: [], modals: [], modalErrors: [] };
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
    calls.requests.push({ url: options.url, method: options.method, header: options.header || {}, data: options.data });

    const handler = routes[options.url] || routes[String(options.url).split('?')[0]];

    if (!handler) {
      options.success && options.success({ statusCode: 404, data: { code: 404, message: '未 mock', data: null } });
      return;
    }

    options.success && options.success(handler(options));
  },
  showToast: (options) => calls.toasts.push(options.title),
  showModal: (options) => {
    calls.modals.push({
      title: options.title,
      content: options.content,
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

    // 真机行为：参数非法 → 弹窗不出现 → success 永不回调 → 点了等于没点
    if (tooLong.length > 0) {
      calls.modalErrors.push(tooLong.join(' ') + '，超过 showModal 的 ' + MODAL_TEXT_MAX + ' 字符限制');
      options.fail && options.fail({ errMsg: 'showModal:fail parameter error' });
      return;
    }

    options.success && options.success({ confirm: modalConfirm });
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
        // 支持 a.b 与 a[0].b 形式的路径键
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

// 从 WXML 里按 data-role 找按钮，拿到真实的 bindtap 与 data-role
function findRoleButton(relativePath, role) {
  const src = fs.readFileSync(path.join(MINI, relativePath), 'utf8');
  const re = /<button\b([\s\S]*?)>([\s\S]*?)<\/button>/g;
  let match;

  while ((match = re.exec(src)) !== null) {
    const attrsText = match[1];

    if (attrsText.indexOf('data-role="' + role + '"') < 0) continue;

    const attrs = {};
    const attrRe = /([A-Za-z_:][\w:.-]*)\s*=\s*"([^"]*)"/g;
    let attr;

    while ((attr = attrRe.exec(attrsText)) !== null) {
      attrs[attr[1]] = attr[2];
    }

    return { attrs, text: match[2].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim() };
  }

  return null;
}

// 按真实事件结构点击按钮
function tapRoleButton(page, button) {
  const handler = button.attrs.bindtap;
  const dataset = {};

  Object.keys(button.attrs).forEach((key) => {
    if (key.indexOf('data-') === 0) {
      const name = key.slice(5).replace(/-([a-z])/g, (m, c) => c.toUpperCase());
      dataset[name] = button.attrs[key];
    }
  });

  if (typeof page[handler] !== 'function') {
    return { handler, ok: false };
  }

  page[handler]({ currentTarget: { dataset }, target: { dataset } });

  return { handler, ok: true, dataset };
}

function riderMe(status, applied, extra) {
  return () => ({
    statusCode: 200,
    data: {
      code: 0,
      message: '成功',
      data: Object.assign({ applied, status, reject_reason: null }, extra || {})
    }
  });
}

async function main() {
  const WXML = 'pages/role/index.wxml';
  const riderButton = findRoleButton(WXML, 'rider');

  // ---------- 0. WXML 与页面方法的接线 ----------
  record(
    'R0 角色页「我是骑手」按钮在 WXML 里真实存在且绑定了 bindtap',
    Boolean(riderButton) && Boolean(riderButton.attrs.bindtap),
    riderButton ? JSON.stringify(riderButton.attrs) : 'WXML 里找不到 data-role="rider" 的按钮'
  );

  let rolePage = loadPage('pages/role/index.js');
  const tapInfo = tapRoleButton(rolePage, riderButton);

  record(
    'R1 该按钮的 bindtap 在页面对象上是真实方法（点了会进函数）',
    tapInfo.ok && tapInfo.handler === 'chooseRole' && typeof rolePage.chooseRole === 'function',
    'bindtap=' + tapInfo.handler
  );

  // ---------- 1. 已登录 + 骑手资格被暂停：弹窗文案必须合法，确认后仍能进配送页 ----------
  storage.auth_token = 'token-rider-suspended';
  storage.auth_user = { id: 7, role: 'rider', nickname: '骑手01' };
  routes = { [API + '/api/rider/me']: riderMe('suspended', true) };

  rolePage = loadPage('pages/role/index.js');
  resetCalls();
  modalConfirm = true;
  removeTempRole();

  tapRoleButton(rolePage, riderButton);
  await wait(60);

  record(
    'R2 点「我是骑手」会先查 /api/rider/me 再决定弹窗',
    calls.requests.some((r) => String(r.url).indexOf('/api/rider/me') >= 0),
    calls.requests.map((r) => r.method + ' ' + r.url).join(',') || '没有请求'
  );

  record(
    'R3 暂停状态下弹窗真的弹出来了（文案不超 4 字，否则弹窗根本不出现）',
    calls.modalErrors.length === 0 && calls.modals.length === 1,
    calls.modalErrors.join(' | ') || JSON.stringify(calls.modals)
  );

  const suspendedModal = calls.modals[0] || {};

  record(
    'R4 暂停状态弹窗标题与说明正确（仍可处理已有配送）',
    suspendedModal.title === '接单资格已暂停' &&
      String(suspendedModal.content || '').indexOf('手上已有的配送') >= 0,
    JSON.stringify({ title: suspendedModal.title, content: suspendedModal.content })
  );

  record(
    'R5 暂停状态确认按钮为「处理配送」且不超过 4 字',
    suspendedModal.confirmText === '处理配送' && [...(suspendedModal.confirmText || '')].length <= MODAL_TEXT_MAX,
    'confirmText="' + suspendedModal.confirmText + '"(' + [...(suspendedModal.confirmText || '')].length + '字)'
  );

  record(
    'R6 暂停状态点确认后真的跳到骑手配送页，并把角色标记为骑手',
    calls.nav.indexOf('navigateTo:/pages/rider/home/home') >= 0 && storage.role === 'rider',
    JSON.stringify({ nav: calls.nav, role: storage.role })
  );

  // 点「知道了」不跳转
  resetCalls();
  modalConfirm = false;
  rolePage = loadPage('pages/role/index.js');
  tapRoleButton(rolePage, riderButton);
  await wait(60);

  record(
    'R7 暂停状态点「知道了」不跳转（不误伤只处理已有配送的骑手）',
    calls.modals.length === 1 && calls.nav.length === 0,
    JSON.stringify({ modals: calls.modals.length, nav: calls.nav })
  );

  // ---------- 2. approved：不弹窗，直接进配送页 ----------
  routes = { [API + '/api/rider/me']: riderMe('approved', true) };
  resetCalls();
  rolePage = loadPage('pages/role/index.js');
  tapRoleButton(rolePage, riderButton);
  await wait(60);

  record(
    'R8 审核通过直接进骑手页（不弹窗）',
    calls.modals.length === 0 && calls.nav.indexOf('navigateTo:/pages/rider/home/home') >= 0,
    JSON.stringify({ modals: calls.modals.length, nav: calls.nav })
  );

  // ---------- 3. 其余四种状态：弹窗合法且分流正确 ----------
  const cases = [
    {
      name: 'R9 未申请：弹窗提示去申请',
      applied: false,
      status: '',
      title: '申请成为骑手',
      confirmText: '去申请',
      expectNav: 'navigateTo:/pages/rider/apply/apply'
    },
    {
      name: 'R10 审核中：只提示不跳转',
      applied: true,
      status: 'pending',
      title: '申请审核中',
      confirmText: '知道了',
      expectNav: null
    },
    {
      name: 'R11 被驳回：显示驳回原因并可重新申请',
      applied: true,
      status: 'rejected',
      title: '申请未通过',
      confirmText: '重新申请',
      expectNav: 'navigateTo:/pages/rider/apply/apply',
      extra: { reject_reason: '健康证照片不清晰' }
    }
  ];

  for (const item of cases) {
    routes = { [API + '/api/rider/me']: riderMe(item.status, item.applied, item.extra) };
    resetCalls();
    modalConfirm = true;
    rolePage = loadPage('pages/role/index.js');
    tapRoleButton(rolePage, riderButton);
    await wait(60);

    const modal = calls.modals[0] || {};
    const navOk = item.expectNav === null ? calls.nav.length === 0 : calls.nav.indexOf(item.expectNav) >= 0;

    record(
      item.name,
      calls.modalErrors.length === 0 &&
        calls.modals.length === 1 &&
        modal.title === item.title &&
        modal.confirmText === item.confirmText &&
        navOk,
      JSON.stringify({ modal, nav: calls.nav, modalErrors: calls.modalErrors })
    );
  }

  // 驳回原因要真的显示出来
  routes = { [API + '/api/rider/me']: riderMe('rejected', true, { reject_reason: '健康证照片不清晰' }) };
  resetCalls();
  modalConfirm = false;
  rolePage = loadPage('pages/role/index.js');
  tapRoleButton(rolePage, riderButton);
  await wait(60);

  record(
    'R12 驳回原因展示在弹窗内容里',
    String((calls.modals[0] || {}).content || '').indexOf('健康证照片不清晰') >= 0,
    JSON.stringify(calls.modals[0])
  );

  // ---------- 4. 未登录：不发 /api/rider/me，弹窗去登录 ----------
  storage.auth_token = '';
  resetCalls();
  modalConfirm = true;
  rolePage = loadPage('pages/role/index.js');
  tapRoleButton(rolePage, riderButton);
  await wait(60);

  record(
    'R13 未登录点骑手入口不查接口、只弹「去登录」，确认后去登录页',
    calls.requests.length === 0 &&
      calls.modals.length === 1 &&
      calls.modals[0].confirmText === '去登录' &&
      calls.nav.indexOf('navigateTo:/pages/auth/login/login') >= 0,
    JSON.stringify({ requests: calls.requests.length, modals: calls.modals, nav: calls.nav })
  );

  // ---------- 5. 顾客入口按钮也走真实点击（同一页面另一条分支） ----------
  const customerButton = findRoleButton(WXML, 'customer');
  storage.auth_token = 'token-cust';
  resetCalls();
  rolePage = loadPage('pages/role/index.js');
  tapRoleButton(rolePage, customerButton);
  await wait(40);

  record(
    'R14 「我是顾客」按钮点了能跳到店铺列表，且不弹窗',
    Boolean(customerButton) &&
      calls.modals.length === 0 &&
      calls.nav.indexOf('navigateTo:/pages/index/index') >= 0 &&
      storage.role === 'customer',
    JSON.stringify({ nav: calls.nav, role: storage.role })
  );

  // ---------- 6. 本页面所有弹窗文案合规（防止新加分支超长） ----------
  record(
    'R15 角色页所有弹窗按钮文案均不超过 4 字',
    calls.modalErrors.length === 0,
    calls.modalErrors.join(' | ') || '全部合规'
  );

  const failed = results.filter((item) => !item.ok).length;
  fs.writeFileSync(
    path.join(__dirname, 'result-role-pages.json'),
    JSON.stringify({ total: results.length, failed, results }, null, 2),
    'utf8'
  );
  console.log('---- summary: total=' + results.length + ' failed=' + failed);
  process.exit(failed === 0 ? 0 : 1);
}

function removeTempRole() {
  delete storage.role;
}

main().catch((error) => {
  console.error('SCRIPT ERROR', error && error.stack);
  fs.writeFileSync(
    path.join(__dirname, 'result-role-pages.json'),
    JSON.stringify({ error: String(error && error.message), results }, null, 2),
    'utf8'
  );
  process.exit(1);
});
