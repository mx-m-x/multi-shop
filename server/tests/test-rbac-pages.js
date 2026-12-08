// 小程序端页面逻辑测试（mock wx，不联网）
// 覆盖：角色页按 roles/permissions 显示入口、系统管理各页面的请求形状与状态流转。

const path = require('path');

const MINI = process.platform === 'win32' ? path.join(__dirname, '..', '..', 'miniprogram') : '/mnt/d/code/multi-shop/miniprogram';
const results = [];

function record(name, ok, detail) {
  results.push({ name, ok, detail });
  console.log((ok ? 'PASS ' : 'FAIL ') + name + (ok ? '' : ' :: ' + detail));
}

const storage = {};
const calls = { requests: [], toasts: [], navigations: [], modals: [] };
let routes = {};
let modalAnswer = { confirm: true, content: '测试原因' };

global.wx = {
  getStorageSync: (key) => (key in storage ? storage[key] : ''),
  setStorageSync: (key, value) => {
    storage[key] = value;
  },
  removeStorageSync: (key) => {
    delete storage[key];
  },
  request: (options) => {
    calls.requests.push({
      url: options.url,
      method: options.method,
      header: options.header || {},
      data: options.data
    });

    const handler = routes[options.url] || routes[String(options.url).split('?')[0]];

    if (!handler) {
      options.success && options.success({ statusCode: 404, data: { code: 404, message: '未 mock', data: null } });
      return;
    }

    options.success && options.success(handler(options));
  },
  showToast: (options) => {
    calls.toasts.push(options.title);
  },
  showModal: (options) => {
    calls.modals.push({ title: options.title, editable: options.editable });
    options.success && options.success(modalAnswer);
  },
  navigateTo: (options) => {
    calls.navigations.push('navigateTo:' + options.url);
  },
  redirectTo: (options) => {
    calls.navigations.push('redirectTo:' + options.url);
  },
  navigateBack: () => {
    calls.navigations.push('navigateBack');
  },
  stopPullDownRefresh: () => {}
};

global.getCurrentPages = () => [{}, {}];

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
      Object.assign(this.data, patch);
    }
  });
}

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function resetCalls() {
  calls.requests.length = 0;
  calls.toasts.length = 0;
  calls.navigations.length = 0;
  calls.modals.length = 0;
}

async function main() {
  // ---------- 角色页：普通顾客没有任何管理入口 ----------
  storage.auth_token = 'CUST_TOKEN';
  storage.auth_user = { id: 23, username: 'cust01', nickname: '测试顾客', role: 'customer', is_admin: 0, wechat_bound: false };

  routes = {
    'http://127.1:3000/api/auth/me': () => ({
      statusCode: 200,
      data: {
        code: 0,
        message: '成功',
        data: { id: 23, username: 'cust01', nickname: '测试顾客', role: 'customer', is_admin: 0, wechat_bound: false, roles: [], permissions: [] }
      }
    })
  };

  resetCalls();
  let page = loadPage('pages/role/index.js');
  page.onShow();
  await wait(50);
  record('普通顾客：不显示商家审核入口', page.data.canReviewMerchant === false, String(page.data.canReviewMerchant));
  record('普通顾客：不显示系统管理入口', page.data.isSuperAdmin === false, String(page.data.isSuperAdmin));

  // ---------- 角色页：普通管理员只有商家审核 ----------
  storage.auth_user = { id: 7, username: 'admin01', role: 'admin', is_admin: 1, roles: ['admin'], permissions: ['merchant:review'] };
  routes = {
    'http://127.1:3000/api/auth/me': () => ({
      statusCode: 200,
      data: {
        code: 0,
        message: '成功',
        data: { id: 7, username: 'admin01', nickname: 'admin01', role: 'admin', is_admin: 1, wechat_bound: false, roles: ['admin'], permissions: ['merchant:review'] }
      }
    })
  };

  resetCalls();
  page = loadPage('pages/role/index.js');
  page.onShow();
  await wait(50);
  record('普通管理员：显示商家审核入口', page.data.canReviewMerchant === true, String(page.data.canReviewMerchant));
  record('普通管理员：不显示系统管理入口', page.data.isSuperAdmin === false, String(page.data.isSuperAdmin));

  // ---------- 角色页：系统所有者显示系统管理 ----------
  storage.auth_user = { id: 33, username: 'owner01', role: 'admin', is_admin: 0, roles: ['super_admin'], permissions: ['merchant:review', 'system:overview'] };
  routes = {
    'http://127.1:3000/api/auth/me': () => ({
      statusCode: 200,
      data: {
        code: 0,
        message: '成功',
        data: { id: 33, username: 'owner01', nickname: 'owner01', role: 'admin', is_admin: 0, wechat_bound: false, roles: ['super_admin'], permissions: ['merchant:review', 'system:overview'] }
      }
    })
  };

  resetCalls();
  page = loadPage('pages/role/index.js');
  page.onShow();
  await wait(50);
  record('系统所有者：显示系统管理入口', page.data.isSuperAdmin === true, String(page.data.isSuperAdmin));
  record('权限来自 me 接口而不是用户名写死', page.data.user.username === 'owner01' && page.data.isSuperAdmin === true, 'ok');

  page.goToSystem();
  record('点系统管理跳到 /pages/admin/system/system', calls.navigations.indexOf('navigateTo:/pages/admin/system/system') >= 0, calls.navigations.join(','));

  // ---------- 角色页：权限被回收后入口立即消失 ----------
  routes = {
    'http://127.1:3000/api/auth/me': () => ({
      statusCode: 200,
      data: {
        code: 0,
        message: '成功',
        data: { id: 33, username: 'owner01', nickname: 'owner01', role: 'admin', is_admin: 0, wechat_bound: false, roles: [], permissions: [] }
      }
    })
  };

  page = loadPage('pages/role/index.js');
  page.onShow();
  await wait(50);
  record('权限被回收后系统管理入口立即隐藏', page.data.isSuperAdmin === false, String(page.data.isSuperAdmin));

  // ---------- 系统管理首页：概览 ----------
  storage.auth_token = 'OWNER_TOKEN';
  routes = {
    'http://127.1:3000/api/super-admin/overview': () => ({
      statusCode: 200,
      data: { code: 0, message: '成功', data: { users: 16, merchants: 4, shops: 4, orders: 11, completed_orders: 5, riders: 5 } }
    })
  };

  resetCalls();
  let sysPage = loadPage('pages/admin/system/system.js');
  sysPage.onShow();
  await wait(50);
  record('系统管理首页请求 /api/super-admin/overview', String(calls.requests[0].url).endsWith('/api/super-admin/overview'), String(calls.requests[0].url));
  record('系统管理首页渲染概览数字', sysPage.data.overview && sysPage.data.overview.users === 16, JSON.stringify(sysPage.data.overview));

  // 403 时给出后端提示
  routes['http://127.1:3000/api/super-admin/overview'] = () => ({
    statusCode: 403,
    data: { code: 403, message: '权限不足', data: null }
  });
  sysPage = loadPage('pages/admin/system/system.js');
  sysPage.onShow();
  await wait(50);
  record('无权限时显示「权限不足」而不是白屏', sysPage.data.errorMessage === '权限不足', sysPage.data.errorMessage);

  // ---------- 用户管理页 ----------
  routes = {
    'http://127.1:3000/api/super-admin/users?page=1&page_size=10': () => ({
      statusCode: 200,
      data: {
        code: 0,
        message: '成功',
        data: {
          list: [
            { id: 7, username: 'admin01', nickname: 'admin01', status: 'active', created_at: '2026-11-01 10:00:00', merchant_status: null, rider_status: null, roles: ['admin'] },
            { id: 23, username: 'cust01', nickname: '测试顾客', status: 'active', created_at: '2026-11-02 10:00:00', merchant_status: null, rider_status: null, roles: [] }
          ],
          page: 1,
          page_size: 10,
          total: 2,
          has_more: false
        }
      }
    }),
    'http://127.1:3000/api/super-admin/users/23/status': () => ({
      statusCode: 200,
      data: { code: 0, message: '已禁用该账号', data: { id: 23, status: 'disabled' } }
    }),
    'http://127.1:3000/api/super-admin/users/23/roles/admin': () => ({
      statusCode: 200,
      data: { code: 0, message: '已授予管理员', data: { id: 23, role_code: 'admin' } }
    })
  };

  resetCalls();
  let usersPage = loadPage('pages/admin/system-users/system-users.js');
  usersPage.onShow();
  await wait(50);
  record('用户管理页请求带分页参数', String(calls.requests[0].url).indexOf('/api/super-admin/users?page=1&page_size=') > 0, String(calls.requests[0].url));
  record('用户列表渲染管理角色与能力字段', usersPage.data.list[0].roles_text === 'admin' && 'merchant_status' in usersPage.data.list[0], JSON.stringify(usersPage.data.list[0]));
  record('普通用户显示「授予管理员」按钮状态字段', usersPage.data.list[1].is_admin_role === false, String(usersPage.data.list[1].is_admin_role));

  resetCalls();
  modalAnswer = { confirm: true, content: '' };
  usersPage.toggleStatus({ currentTarget: { dataset: { id: 23, status: 'active' } } });
  await wait(30);
  record('禁用时不填原因会被前端拦下', calls.requests.length === 0 && calls.toasts.indexOf('必须填写操作原因') >= 0, calls.toasts.join(','));

  resetCalls();
  modalAnswer = { confirm: true, content: '用户反馈无法登录' };
  usersPage.toggleStatus({ currentTarget: { dataset: { id: 23, status: 'active' } } });
  await wait(50);
  const statusReq = calls.requests[0] || {};
  record('禁用请求是 PATCH 且带 status + reason', statusReq.method === 'PATCH' && statusReq.data.status === 'disabled' && statusReq.data.reason === '用户反馈无法登录', JSON.stringify(statusReq));
  record('禁用请求带 Bearer token', /^Bearer\s+OWNER_TOKEN$/.test((statusReq.header || {}).authorization || ''), JSON.stringify(statusReq.header));

  resetCalls();
  modalAnswer = { confirm: true, content: '临时帮忙审核' };
  usersPage.toggleAdmin({ currentTarget: { dataset: { id: 23, roles: '' } } });
  await wait(50);
  const grantReq = calls.requests[0] || {};
  record('授予管理员用 POST /roles/admin', grantReq.method === 'POST' && String(grantReq.url).endsWith('/api/super-admin/users/23/roles/admin'), grantReq.method + ' ' + grantReq.url);

  resetCalls();
  modalAnswer = { confirm: true, content: '收回权限' };
  usersPage.toggleAdmin({ currentTarget: { dataset: { id: 23, roles: 'admin' } } });
  await wait(50);
  const revokeReq = calls.requests[0] || {};
  record('回收管理员用 DELETE /roles/admin', revokeReq.method === 'DELETE', revokeReq.method + ' ' + revokeReq.url);

  // 权限不足提示
  routes['http://127.1:3000/api/super-admin/users?page=1&page_size=10'] = () => ({
    statusCode: 403,
    data: { code: 403, message: '权限不足', data: null }
  });
  usersPage = loadPage('pages/admin/system-users/system-users.js');
  usersPage.onShow();
  await wait(50);
  record('用户管理无权限时显示后端提示', usersPage.data.errorMessage === '权限不足', usersPage.data.errorMessage);

  // ---------- 审计日志页 ----------
  routes = {
    'http://127.1:3000/api/super-admin/audit-logs?page=1&page_size=10': () => ({
      statusCode: 200,
      data: {
        code: 0,
        message: '成功',
        data: {
          list: [
            { id: 9, actor_user_id: 33, action: 'user:status', target_type: 'user', target_id: '23', reason: '用户反馈无法登录', ip: '127.0.0.1', created_at: '2026-11-10 22:30:00' }
          ],
          page: 1,
          page_size: 10,
          total: 1,
          has_more: false
        }
      }
    })
  };

  resetCalls();
  let auditPage = loadPage('pages/admin/system-audit/system-audit.js');
  auditPage.onShow();
  await wait(50);
  record('审计日志页请求 /api/super-admin/audit-logs', String(calls.requests[0].url).indexOf('/api/super-admin/audit-logs') > 0, String(calls.requests[0].url));
  record('审计列表渲染目标与原因', auditPage.data.list[0].target_text === 'user#23' && auditPage.data.list[0].reason_text === '用户反馈无法登录', JSON.stringify(auditPage.data.list[0]));

  // 按动作过滤
  resetCalls();
  routes['http://127.1:3000/api/super-admin/audit-logs?page=1&page_size=10&action=order%3Aread'] = () => ({
    statusCode: 200,
    data: { code: 0, message: '成功', data: { list: [], page: 1, page_size: 10, total: 0, has_more: false } }
  });
  auditPage.onActionChange({ detail: { value: 4 } });
  await wait(50);
  record('切换动作过滤会带上 action 参数', String(calls.requests[0].url).indexOf('action=order%3Aread') > 0, String(calls.requests[0].url));

  // ---------- 订单排查页 ----------
  routes = {
    'http://127.1:3000/api/super-admin/orders/123?reason=%E6%8E%92%E6%9F%A5': () => ({
      statusCode: 200,
      data: {
        code: 0,
        message: '成功',
        data: {
          id: 123,
          order_no: 'MO1794312816573132860',
          status: 'ready_for_pickup',
          total_cents: 2990,
          shop_id: 1,
          shop_name: '测试包子铺',
          merchant_id: 1,
          merchant_name: '测试商家',
          customer: { id: 1, username: 'customer01', nickname: '测试顾客' },
          rider: null,
          remark: '',
          created_at: '2026-11-10 20:13:36',
          paid_at: '2026-11-10 20:13:38',
          items: [{ product_id: 1, product_name: '测试鸡腿饭', unit_price_cents: 2000, quantity: 1, subtotal_cents: 2000 }]
        }
      }
    })
  };

  resetCalls();
  const orderPage = loadPage('pages/admin/system-order/system-order.js');
  orderPage.setData({ orderId: '123', reason: '排查' });
  orderPage.search();
  await wait(50);
  record('订单排查页请求带订单 id 与原因', String(calls.requests[0].url).indexOf('/api/super-admin/orders/123?reason=') > 0, String(calls.requests[0].url));
  record('订单金额按分转元展示', orderPage.data.order.total_yuan === '29.90', String(orderPage.data.order && orderPage.data.order.total_yuan));
  record('订单明细单价转元', orderPage.data.items[0].unit_yuan === '20.00', JSON.stringify(orderPage.data.items[0]));

  resetCalls();
  orderPage.setData({ orderId: 'abc' });
  orderPage.search();
  await wait(20);
  record('非法订单 id 不发请求', calls.requests.length === 0 && calls.toasts.length === 1, calls.toasts.join(','));

  const failed = results.filter((item) => !item.ok).length;
  require('fs').writeFileSync(
    path.join(__dirname, 'result-rbac-pages.json'),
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
