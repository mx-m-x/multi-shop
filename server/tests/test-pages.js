// 小程序两个改动页面的逻辑测试（mock wx，不联网）。
// 目的：验证「微信登录 / 绑定微信」的请求形状与状态流转，补上无法靠点击验证的部分。

const path = require('path');

const MINI = process.platform === 'win32' ? path.join(__dirname, '..', '..', 'miniprogram') : '/mnt/d/code/multi-shop/miniprogram';
const results = [];

function record(name, ok, detail) {
  results.push({ name, ok, detail });
  console.log((ok ? 'PASS ' : 'FAIL ') + name + (ok ? '' : ' :: ' + detail));
}

// ---------- mock wx ----------
const storage = {};
const calls = { requests: [], toasts: [], navigations: [] };
let loginResult = { code: 'FAKE_CODE_001' };
let routes = {};

global.wx = {
  getStorageSync: (key) => (key in storage ? storage[key] : ''),
  setStorageSync: (key, value) => {
    storage[key] = value;
  },
  removeStorageSync: (key) => {
    delete storage[key];
  },
  login: (options) => {
    if (loginResult.error) {
      options.fail && options.fail({ errMsg: loginResult.error });
      return;
    }
    options.success && options.success({ code: loginResult.code });
  },
  request: (options) => {
    calls.requests.push({
      url: options.url,
      method: options.method,
      header: options.header || {},
      data: options.data
    });

    const handler = routes[options.url];

    if (!handler) {
      options.success && options.success({ statusCode: 404, data: { code: 404, message: '未 mock', data: null } });
      return;
    }

    options.success && options.success(handler(options));
  },
  showToast: (options) => {
    calls.toasts.push(options.title);
  },
  navigateBack: () => {
    calls.navigations.push('navigateBack');
  },
  redirectTo: (options) => {
    calls.navigations.push('redirectTo:' + options.url);
  },
  navigateTo: (options) => {
    calls.navigations.push('navigateTo:' + options.url);
  }
};

global.getCurrentPages = () => [];

// 捕获 Page({...}) 里的配置
let pageConfig = null;
global.Page = (config) => {
  pageConfig = config;
};

function loadPage(relativePath) {
  pageConfig = null;
  delete require.cache[require.resolve(path.join(MINI, relativePath))];
  require(path.join(MINI, relativePath));
  const config = pageConfig;

  const instance = Object.assign({}, config, {
    data: JSON.parse(JSON.stringify(config.data || {})),
    setData(patch) {
      Object.assign(this.data, patch);
    }
  });

  return instance;
}

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function main() {
  // ================= 登录页：微信登录成功 =================
  storage.auth_token = '';
  storage.auth_user = '';
  calls.requests.length = 0;
  calls.toasts.length = 0;
  calls.navigations.length = 0;

  routes = {
    'http://127.1:3000/api/auth/wechat/login': () => ({
      statusCode: 200,
      data: {
        code: 0,
        message: '微信登录成功，已为你创建顾客账号',
        data: {
          token: 'TOKEN_FROM_MOCK',
          expires_at: '2026-11-17T00:00:00.000Z',
          user: { id: 99, username: null, nickname: '微信用户0001', role: 'customer', is_admin: 0, wechat_bound: true }
        }
      }
    })
  };

  let loginPage = loadPage('pages/auth/login/login.js');
  loginPage.wechatLogin();
  await wait(50);

  const loginReq = calls.requests[0] || {};
  record('登录页调用的是 /api/auth/wechat/login', String(loginReq.url || '').endsWith('/api/auth/wechat/login'), String(loginReq.url));
  record('登录页只提交 code 字段', JSON.stringify(loginReq.data) === JSON.stringify({ code: 'FAKE_CODE_001' }), JSON.stringify(loginReq.data));
  record('登录页没有提交 openid / user_id', !('openid' in (loginReq.data || {})) && !('user_id' in (loginReq.data || {})), JSON.stringify(loginReq.data));
  record('登录成功后保存了 token', storage.auth_token === 'TOKEN_FROM_MOCK', String(storage.auth_token));
  record('登录成功后保存了用户信息', storage.auth_user && storage.auth_user.id === 99, JSON.stringify(storage.auth_user));
  record('登录成功提示正确', calls.toasts.indexOf('登录成功') >= 0, calls.toasts.join(','));
  await wait(700); // 等内部 600ms 的延迟跳转

  record('登录成功后跳回上一页/角色页', calls.navigations.length === 1, calls.navigations.join(','));

  // ================= 登录页：后端返回 503 / 400 时显示中文提示 =================
  storage.auth_token = '';
  calls.requests.length = 0;
  calls.toasts.length = 0;

  routes = {
    'http://127.1:3000/api/auth/wechat/login': () => ({
      statusCode: 503,
      data: { code: 503, message: '微信登录暂未开通，请使用账号密码登录', data: null }
    })
  };

  loginPage = loadPage('pages/auth/login/login.js');
  loginPage.wechatLogin();
  await wait(50);

  record(
    '微信登录失败时展示后端中文提示',
    calls.toasts.indexOf('微信登录暂未开通，请使用账号密码登录') >= 0,
    calls.toasts.join(',')
  );
  record('微信登录失败后按钮恢复可用', loginPage.data.wechatLogging === false, String(loginPage.data.wechatLogging));
  record('微信登录失败时没有保存 token', storage.auth_token === '', String(storage.auth_token));

  // ================= 登录页：wx.login 失败 =================
  calls.requests.length = 0;
  calls.toasts.length = 0;
  loginResult = { error: 'login:fail mock' };

  loginPage = loadPage('pages/auth/login/login.js');
  loginPage.wechatLogin();
  await wait(50);

  record('wx.login 失败时不发请求并提示', calls.requests.length === 0 && calls.toasts.length === 1, calls.toasts.join(','));
  loginResult = { code: 'FAKE_CODE_002' };

  // ================= 角色页：绑定成功并刷新状态 =================
  storage.auth_token = 'MERCHANT_TOKEN';
  storage.auth_user = { id: 2, username: 'merchant01', nickname: '测试商家', role: 'merchant', is_admin: 0, wechat_bound: false };
  calls.requests.length = 0;
  calls.toasts.length = 0;

  routes = {
    'http://127.1:3000/api/auth/wechat/bind': () => ({
      statusCode: 200,
      data: { code: 0, message: '微信绑定成功', data: { wechat_bound: true } }
    }),
    'http://127.1:3000/api/auth/me': () => ({
      statusCode: 200,
      data: {
        code: 0,
        message: '成功',
        data: { id: 2, username: 'merchant01', nickname: '测试商家', role: 'merchant', is_admin: 0, wechat_bound: true }
      }
    })
  };

  const rolePage = loadPage('pages/role/index.js');
  rolePage.setData({ user: storage.auth_user, wechatBound: false });
  rolePage.bindWechat();
  await wait(80);

  const bindReq = calls.requests.find((item) => String(item.url).endsWith('/api/auth/wechat/bind'));
  record('角色页调用的是 /api/auth/wechat/bind', Boolean(bindReq), JSON.stringify(calls.requests.map((r) => r.url)));
  record('绑定请求带 Bearer token', Boolean(bindReq && bindReq.header && /^Bearer\s+MERCHANT_TOKEN$/.test(bindReq.header.authorization || '')), JSON.stringify(bindReq && bindReq.header));
  record('绑定请求只提交 code', Boolean(bindReq) && JSON.stringify(bindReq.data) === JSON.stringify({ code: 'FAKE_CODE_002' }), JSON.stringify(bindReq && bindReq.data));
  record('绑定成功后 toast 提示', calls.toasts.indexOf('绑定成功') >= 0, calls.toasts.join(','));
  record('绑定成功后重新拉取 /api/auth/me', calls.requests.some((item) => String(item.url).endsWith('/api/auth/me')), JSON.stringify(calls.requests.map((r) => r.url)));
  record('绑定成功后 wechatBound 变为 true', rolePage.data.wechatBound === true, String(rolePage.data.wechatBound));
  record('绑定成功后微信按钮会隐藏（模板条件 !wechatBound）', rolePage.data.wechatBound === true, 'wechatBound=' + rolePage.data.wechatBound);

  // ================= 角色页：openid 已被别人绑定（409） =================
  calls.requests.length = 0;
  calls.toasts.length = 0;

  routes = {
    'http://127.1:3000/api/auth/wechat/bind': () => ({
      statusCode: 409,
      data: { code: 409, message: '该微信已绑定其他账号，请改用该账号登录', data: null }
    })
  };

  const rolePage2 = loadPage('pages/role/index.js');
  rolePage2.setData({ user: storage.auth_user, wechatBound: false });
  rolePage2.bindWechat();
  await wait(80);

  record(
    '绑定冲突时展示后端中文提示',
    calls.toasts.indexOf('该微信已绑定其他账号，请改用该账号登录') >= 0,
    calls.toasts.join(',')
  );
  record('绑定冲突后按钮恢复可用', rolePage2.data.bindingWechat === false, String(rolePage2.data.bindingWechat));
  record('绑定冲突后不会把状态改成已绑定', rolePage2.data.wechatBound === false, String(rolePage2.data.wechatBound));

  // ================= 角色页：未登录不能绑定 =================
  calls.requests.length = 0;
  calls.toasts.length = 0;
  storage.auth_token = '';

  const rolePage3 = loadPage('pages/role/index.js');
  rolePage3.setData({ user: null, wechatBound: false });
  rolePage3.bindWechat();
  await wait(30);

  record('未登录点绑定不会发请求', calls.requests.length === 0, JSON.stringify(calls.requests.map((r) => r.url)));
  record('未登录点绑定给出提示', calls.toasts.indexOf('请先登录账号') >= 0, calls.toasts.join(','));

  const failed = results.filter((item) => !item.ok).length;
  require('fs').writeFileSync(
    path.join(__dirname, 'result-pages.json'),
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
