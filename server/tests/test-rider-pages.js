// 第 17 轮：骑手申请审核与资格管理的页面逻辑测试（mock wx，不连后端）
// 覆盖：角色页五种骑手状态分流、管理入口按 rider:manage 显示、
//       骑手申请页表单与状态提示、骑手工作页暂停提示、管理页审核/驳回/暂停/恢复。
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
    const handler = routes[o.url] || routes[String(o.url).split('?')[0]];
    o.success &&
      o.success(
        handler ? handler(o) : { statusCode: 404, data: { code: 404, message: '未 mock', data: null } }
      );
  },
  showToast: (o) => {
    calls.toasts.push(o.title);
  },
  showModal: (o) => {
    calls.modals.push({ title: o.title, content: o.content });
    o.success && o.success(modalAnswer);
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
}

async function main() {
  // ================= 1. 角色页：未登录 =================
  Object.keys(storage).forEach((k) => delete storage[k]);
  let page = loadPage('pages/role/index.js');
  page.refreshAuth();
  record('1 未登录时角色页不显示任何管理入口', page.data.hasToken === false && page.data.canManageRider === false, JSON.stringify(page.data.hasToken));

  // ================= 2. 角色页：普通顾客看不到骑手管理 =================
  storage.auth_token = 'token-cust';
  storage.auth_user = { id: 9, username: 'cust01', roles: [], permissions: [] };
  routes = {
    [API + '/api/auth/me']: () => ({
      statusCode: 200,
      data: { code: 0, message: 'ok', data: { id: 9, username: 'cust01', roles: [], permissions: [] } }
    })
  };
  page = loadPage('pages/role/index.js');
  page.refreshAuth();
  await wait(40);
  record(
    '2 普通顾客没有骑手管理权限（按钮隐藏）',
    page.data.canManageRider === false,
    JSON.stringify({ canManageRider: page.data.canManageRider })
  );

  // ================= 3. 角色页：有 rider:manage 的管理员能看到入口 =================
  storage.auth_user = { id: 7, username: 'admin01', roles: ['admin'], permissions: ['merchant:review', 'rider:manage'] };
  routes = {
    [API + '/api/auth/me']: () => ({
      statusCode: 200,
      data: {
        code: 0,
        message: 'ok',
        data: { id: 7, username: 'admin01', roles: ['admin'], permissions: ['merchant:review', 'rider:manage'] }
      }
    })
  };
  page = loadPage('pages/role/index.js');
  page.refreshAuth();
  await wait(40);
  record('3 admin 有 rider:manage 时显示骑手管理入口', page.data.canManageRider === true, JSON.stringify({ canManageRider: page.data.canManageRider }));

  resetCalls();
  page.goToRiderManage();
  record(
    '4 点击骑手管理跳到骑手管理页',
    calls.nav.indexOf('navigateTo:/pages/admin/rider-manage/rider-manage') >= 0,
    calls.nav.join(',')
  );

  // ================= 5-9. 角色页：骑手入口按状态分流 =================
  storage.auth_token = 'token-rider';
  storage.auth_user = { id: 16, username: 'rider01', roles: [], permissions: [] };

  async function enterRiderWith(meData) {
    routes = {
      [API + '/api/auth/me']: () => ({
        statusCode: 200,
        data: { code: 0, message: 'ok', data: { id: 16, username: 'rider01', roles: [], permissions: [] } }
      }),
      [API + '/api/rider/me']: () => ({ statusCode: 200, data: { code: 0, message: '成功', data: meData } })
    };

    const p = loadPage('pages/role/index.js');
    p.refreshAuth();
    await wait(30);
    resetCalls();
    modalAnswer = { confirm: true };
    p.enterRider();
    await wait(40);
    return p;
  }

  let p = await enterRiderWith({ applied: false, status: null, status_text: '未申请', can_accept: false, profile: null });
  record(
    '5 未申请 → 弹「申请成为骑手」并跳申请页',
    calls.modals.length === 1 && calls.modals[0].title === '申请成为骑手' && calls.nav.indexOf('navigateTo:/pages/rider/apply/apply') >= 0,
    JSON.stringify({ modals: calls.modals, nav: calls.nav })
  );

  p = await enterRiderWith({ applied: true, status: 'pending', status_text: '审核中', can_accept: false, profile: { status: 'pending' } });
  record(
    '6 pending → 提示审核中，不跳转',
    calls.modals.length === 1 && calls.modals[0].title === '申请审核中' && calls.nav.length === 0,
    JSON.stringify({ modals: calls.modals, nav: calls.nav })
  );

  p = await enterRiderWith({
    applied: true,
    status: 'rejected',
    status_text: '已驳回',
    can_accept: false,
    reject_reason: '资料不完整',
    profile: { status: 'rejected' }
  });
  record(
    '7 rejected → 显示驳回理由并可重新申请',
    calls.modals.length === 1 &&
      calls.modals[0].content.indexOf('资料不完整') >= 0 &&
      calls.nav.indexOf('navigateTo:/pages/rider/apply/apply') >= 0,
    JSON.stringify({ modals: calls.modals, nav: calls.nav })
  );

  p = await enterRiderWith({ applied: true, status: 'approved', status_text: '可接单', can_accept: true, profile: { status: 'approved' } });
  record(
    '8 approved → 直接进骑手工作页',
    calls.nav.indexOf('navigateTo:/pages/rider/home/home') >= 0 && calls.modals.length === 0,
    JSON.stringify({ nav: calls.nav, modals: calls.modals })
  );

  p = await enterRiderWith({ applied: true, status: 'suspended', status_text: '已暂停接单', can_accept: false, can_finish_existing: true, profile: { status: 'suspended' } });
  record(
    '9 suspended → 提示已暂停接单，确认后可进工作页处理已有配送',
    calls.modals.length === 1 &&
      calls.modals[0].title === '接单资格已暂停' &&
      calls.modals[0].content.indexOf('已有的配送') >= 0 &&
      calls.nav.indexOf('navigateTo:/pages/rider/home/home') >= 0,
    JSON.stringify({ modals: calls.modals, nav: calls.nav })
  );

  // ================= 10-13. 申请页 =================
  storage.auth_token = 'token-new';
  routes = {
    [API + '/api/rider/me']: () => ({
      statusCode: 200,
      data: { code: 0, message: '成功', data: { applied: false, status: null, status_text: '未申请', can_accept: false, profile: null } }
    })
  };
  let applyPage = loadPage('pages/rider/apply/apply.js');
  applyPage.onShow();
  await wait(40);
  record('10 未申请时申请页显示表单（无 status）', applyPage.data.status === '' && applyPage.data.application === null, JSON.stringify({ status: applyPage.data.status }));

  resetCalls();
  applyPage.setData({ phone: '123' });
  applyPage.submit();
  record('11 手机号格式不对时本地直接拦住（不发请求）', calls.toasts.indexOf('手机号格式不正确') >= 0 && calls.requests.length === 0, calls.toasts.join(','));

  resetCalls();
  routes = Object.assign({}, routes, {
    [API + '/api/rider/applications']: () => ({
      statusCode: 200,
      data: { code: 0, message: '申请已提交，请等待审核', data: { user_id: 40, status: 'pending', status_text: '审核中' } }
    })
  });
  applyPage.setData({ phone: '13800007777', displayName: '小陈' });
  applyPage.submit();
  await wait(40);
  const submitReq = calls.requests.find((r) => r.url.indexOf('/api/rider/applications') >= 0);
  record(
    '12 提交只发送 phone 与 display_name（不带 status / 角色字段）',
    Boolean(submitReq) && Object.keys(submitReq.data).sort().join(',') === 'display_name,phone',
    submitReq ? JSON.stringify(submitReq.data) : 'no request'
  );
  record('13 提交成功后提示等待审核', calls.toasts.indexOf('已提交，等待审核') >= 0, calls.toasts.join(','));

  // rejected 状态：显示驳回原因，可以重提
  routes = {
    [API + '/api/rider/me']: () => ({
      statusCode: 200,
      data: {
        code: 0,
        message: '成功',
        data: {
          applied: true,
          status: 'rejected',
          status_text: '已驳回',
          can_accept: false,
          reject_reason: '手机号填错了',
          profile: { status: 'rejected', phone: '13800008888', display_name: '老王' }
        }
      }
    })
  };
  applyPage = loadPage('pages/rider/apply/apply.js');
  applyPage.onShow();
  await wait(40);
  record(
    '14 rejected 时申请页显示驳回原因并回填上次信息',
    applyPage.data.rejectReason === '手机号填错了' && applyPage.data.phone === '13800008888' && applyPage.data.status === 'rejected',
    JSON.stringify({ reason: applyPage.data.rejectReason, phone: applyPage.data.phone })
  );

  // suspended 状态：不显示表单
  routes = {
    [API + '/api/rider/me']: () => ({
      statusCode: 200,
      data: {
        code: 0,
        message: '成功',
        data: { applied: true, status: 'suspended', status_text: '已暂停接单', can_accept: false, can_finish_existing: true, profile: { status: 'suspended' } }
      }
    })
  };
  applyPage = loadPage('pages/rider/apply/apply.js');
  applyPage.onShow();
  await wait(40);
  record('15 suspended 时申请页只显示暂停说明，不给提交表单', applyPage.data.status === 'suspended', applyPage.data.status);

  // ================= 16-18. 骑手工作页 =================
  routes = {
    [API + '/api/rider/tasks']: () => ({
      statusCode: 200,
      data: {
        code: 0,
        message: '成功',
        data: {
          available: [],
          mine: [{ id: 501, shop_name: '测试店铺', item_count: 1, status: 'rider_accepted', order_no: 'MO501', delivery_address: 'x', shop_address: 'y' }],
          rider: { active_orders: 1, max_active_orders: 6, status: 'suspended', status_text: '已暂停接单', can_accept: false, can_finish_existing: true }
        }
      }
    })
  };
  let homePage = loadPage('pages/rider/home/home.js');
  homePage.loadTasks();
  await wait(40);
  record(
    '16 suspended 时工作页 canAccept=false 且提示暂停',
    homePage.data.canAccept === false && homePage.data.riderStatus === 'suspended' && homePage.data.riderStatusText === '已暂停接单',
    JSON.stringify({ canAccept: homePage.data.canAccept, status: homePage.data.riderStatus })
  );
  record(
    '17 suspended 时仍能看到自己已有的配送任务',
    homePage.data.mine.length === 1 && homePage.data.mine[0].id === 501 && homePage.data.available.length === 0,
    JSON.stringify({ mine: homePage.data.mine.length, available: homePage.data.available.length })
  );

  resetCalls();
  homePage.accept({ currentTarget: { dataset: { id: 999 } } });
  record(
    '18 suspended 时点击接单被本地拦住（提示当前状态）',
    calls.requests.length === 0 && calls.toasts.join(',').indexOf('不能接新订单') >= 0,
    calls.toasts.join(',')
  );

  // approved 时正常加载订单池
  routes = {
    [API + '/api/rider/tasks']: () => ({
      statusCode: 200,
      data: {
        code: 0,
        message: '成功',
        data: {
          available: [{ id: 601, shop_name: '测试店铺', item_count: 2, status: 'ready_for_pickup', order_no: 'MO601' }],
          mine: [],
          rider: { active_orders: 0, max_active_orders: 6, status: 'approved', status_text: '可接单', can_accept: true, can_finish_existing: true }
        }
      }
    })
  };
  homePage = loadPage('pages/rider/home/home.js');
  homePage.loadTasks();
  await wait(40);
  record(
    '19 approved 时正常显示可接订单',
    homePage.data.canAccept === true && homePage.data.available.length === 1 && homePage.data.limitReached === false,
    JSON.stringify({ canAccept: homePage.data.canAccept, available: homePage.data.available.length })
  );

  // 403（pending / rejected）时显示后端原因，不白屏
  routes = {
    [API + '/api/rider/tasks']: () => ({
      statusCode: 403,
      data: { code: 403, message: '骑手申请正在审核中，暂时不能接单', data: { error_code: 'RIDER_PENDING', rider_status: 'pending' } }
    })
  };
  homePage = loadPage('pages/rider/home/home.js');
  homePage.loadTasks();
  await wait(40);
  record(
    '20 无资格时工作页显示后端提示而不是白屏',
    homePage.data.errorMessage.indexOf('审核中') >= 0 && homePage.data.canAccept === false,
    homePage.data.errorMessage
  );

  // ================= 21-26. 管理页 =================
  routes = {
    [API + '/api/admin/riders?status=pending&page=1&page_size=10']: () => ({
      statusCode: 200,
      data: {
        code: 0,
        message: '成功',
        data: {
          list: [
            {
              user_id: 40,
              username: 'newrider',
              nickname: '新骑手',
              phone: '138****7777',
              display_name: '小陈',
              status: 'pending',
              status_text: '审核中',
              reject_reason: '',
              max_active_orders: 6,
              active_orders: 0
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
  let managePage = loadPage('pages/admin/rider-manage/rider-manage.js');
  managePage.onShow();
  await wait(40);
  record(
    '21 管理页默认加载待审核列表',
    managePage.data.status === 'pending' && managePage.data.list.length === 1 && managePage.data.loading === false,
    JSON.stringify({ status: managePage.data.status, n: managePage.data.list.length })
  );
  record(
    '22 管理页显示脱敏手机号',
    managePage.data.list[0].phone === '138****7777',
    managePage.data.list[0].phone
  );

  resetCalls();
  modalAnswer = { confirm: true };
  managePage.approve({ currentTarget: { dataset: { id: 40 } } });
  await wait(20);
  record('23 通过操作需要二次确认', calls.modals.length === 1 && calls.modals[0].title === '通过申请', JSON.stringify(calls.modals));

  // 驳回：必须先填理由
  resetCalls();
  managePage.openRejectPanel({ currentTarget: { dataset: { id: 40 } } });
  record('24 驳回面板打开且理由为空', managePage.data.showRejectPanel === true && managePage.data.rejectReason === '', JSON.stringify(managePage.data.showRejectPanel));

  resetCalls();
  managePage.submitReject();
  record('25 驳回理由为空时本地拦住（不发请求）', calls.toasts.indexOf('请填写驳回理由') >= 0 && calls.requests.length === 0, calls.toasts.join(','));

  resetCalls();
  routes[API + '/api/admin/riders/40/reject'] = () => ({
    statusCode: 200,
    data: { code: 0, message: '已驳回骑手申请', data: { user_id: 40, status: 'rejected', status_text: '已驳回', reject_reason: '资料不完整' } }
  });
  managePage.onRejectReasonInput({ detail: { value: '资料不完整' } });
  managePage.submitReject();
  await wait(40);
  const rejectReq = calls.requests.find((r) => r.url.indexOf('/40/reject') >= 0);
  record(
    '26 驳回请求带理由且成功后刷新列表',
    Boolean(rejectReq) && rejectReq.data.reason === '资料不完整' && managePage.data.showRejectPanel === false,
    rejectReq ? JSON.stringify(rejectReq.data) : 'no request'
  );

  // 暂停 / 恢复：二次确认
  resetCalls();
  managePage.suspend({ currentTarget: { dataset: { id: 16, active: 2 } } });
  record(
    '27 暂停需要二次确认并提示已有配送不会被取消',
    calls.modals.length === 1 && calls.modals[0].title === '暂停接单' && calls.modals[0].content.indexOf('2 单') >= 0 && calls.modals[0].content.indexOf('不会被取消') >= 0,
    JSON.stringify(calls.modals)
  );

  resetCalls();
  routes[API + '/api/admin/riders/16/suspend'] = () => ({
    statusCode: 200,
    data: { code: 0, message: '已暂停该骑手接单', data: { user_id: 16, status: 'suspended', status_text: '已暂停接单' } }
  });
  managePage.suspend({ currentTarget: { dataset: { id: 16, active: 2 } } });
  await wait(40);
  record(
    '28 暂停请求发到正确接口',
    calls.requests.some((r) => r.url.indexOf('/api/admin/riders/16/suspend') >= 0),
    calls.requests.map((r) => r.url).join(',')
  );

  resetCalls();
  managePage.resume({ currentTarget: { dataset: { id: 16 } } });
  record('29 恢复需要二次确认', calls.modals.length === 1 && calls.modals[0].title === '恢复接单', JSON.stringify(calls.modals));

  // 切换 tab 会重新按状态拉取
  resetCalls();
  routes[API + '/api/admin/riders?status=suspended&page=1&page_size=10'] = () => ({
    statusCode: 200,
    data: {
      code: 0,
      message: '成功',
      data: { list: [], page: 1, page_size: 10, total: 0, has_more: false }
    }
  });
  managePage.switchTab({ currentTarget: { dataset: { status: 'suspended' } } });
  await wait(40);
  record(
    '30 切换状态 tab 会按新状态重新请求',
    managePage.data.status === 'suspended' && calls.requests.some((r) => r.url.indexOf('status=suspended') >= 0),
    calls.requests.map((r) => r.url).join(',')
  );

  const failed = results.filter((item) => !item.ok).length;
  fs.writeFileSync(
    path.join(__dirname, 'result-rider-pages.json'),
    JSON.stringify({ total: results.length, failed, results }, null, 2),
    'utf8'
  );
  console.log('---- summary: total=' + results.length + ' failed=' + failed);
}

main().catch((error) => {
  console.error('SCRIPT ERROR', error && error.stack);
  fs.writeFileSync(
    path.join(__dirname, 'result-rider-pages.json'),
    JSON.stringify({ error: String(error && error.message), results }, null, 2),
    'utf8'
  );
  process.exit(1);
});
