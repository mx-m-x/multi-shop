// 第 26 轮：店铺管理页 + 个人资料页（mock wx，不连后端）
//
// 覆盖：
//   1. 角色页入口：店铺管理仅 super_admin 可见；个人资料登录后可见
//   2. 店铺管理页：列表渲染、元→分换算、必填/非负校验、404/409/403 文案
//   3. 个人资料页：手机号回显、11 位校验、提交只带 phone、409 冲突提示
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
    calls.requests.push({ url: options.url, method: options.method, data: options.data });
    const handler = routes[options.url] || routes[String(options.url).split('?')[0]];
    options.success &&
      options.success(handler ? handler(options) : { statusCode: 404, data: { code: 404, message: '未 mock', data: null } });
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

function findButton(relativePath, label) {
  const src = fs.readFileSync(path.join(MINI, relativePath), 'utf8').replace(/<!--[\s\S]*?-->/g, '');
  const found = [];

  for (let i = 0; i < src.length; i += 1) {
    if (src[i] !== '<') continue;

    const startTag = readTag(src, i);
    if (startTag.tag !== 'button') continue;

    const close = src.indexOf('</button>', startTag.end);
    const block = src.slice(i, close < 0 ? src.length : close + 9);
    if (block.indexOf(label) < 0) continue;

    found.push({ attrs: parseAttrs(startTag.attrsText), length: block.length });
  }

  if (found.length === 0) return null;
  found.sort((a, b) => a.length - b.length);
  return found[0];
}

function tap(page, element, extraData) {
  const handler = element.attrs.bindtap || element.attrs.catchtap;
  const dataset = Object.assign({}, extraData || {});

  if (typeof page[handler] !== 'function') {
    return { ok: false, handler };
  }

  page[handler]({ currentTarget: { dataset }, target: { dataset } });
  return { ok: true, handler };
}

async function main() {
  // ================= 一、角色页入口 =================
  const shopEntry = findButton('pages/role/index.wxml', '店铺管理');
  const profileEntry = findButton('pages/role/index.wxml', '个人资料');

  record(
    'P1 角色页有「店铺管理」入口，仅 super_admin 可见',
    Boolean(shopEntry) &&
      shopEntry.attrs.bindtap === 'goToShopManage' &&
      String(shopEntry.attrs['wx:if'] || '').indexOf('isSuperAdmin') >= 0,
    shopEntry ? JSON.stringify(shopEntry.attrs) : '找不到入口'
  );

  record(
    'P2 角色页有「个人资料」入口，登录后可见（不限角色）',
    Boolean(profileEntry) &&
      profileEntry.attrs.bindtap === 'goToProfile' &&
      String(profileEntry.attrs['wx:if'] || '').indexOf('user') >= 0,
    profileEntry ? JSON.stringify(profileEntry.attrs) : '找不到入口'
  );

  storage.auth_token = 'token-owner';
  routes = {};
  const rolePage = loadPage('pages/role/index.js');

  resetCalls();
  rolePage.goToShopManage();
  record(
    'P3 点「店铺管理」跳到 admin/shop-manage 页面',
    calls.nav.indexOf('navigateTo:/pages/admin/shop-manage/shop-manage') >= 0,
    JSON.stringify(calls.nav)
  );

  resetCalls();
  rolePage.goToProfile();
  record(
    'P4 点「个人资料」跳到 profile 页面',
    calls.nav.indexOf('navigateTo:/pages/profile/profile') >= 0,
    JSON.stringify(calls.nav)
  );

  // 未登录时两个入口都先去登录
  storage.auth_token = '';
  const guestPage = loadPage('pages/role/index.js');
  resetCalls();
  guestPage.goToShopManage();
  record(
    'P5 未登录点店铺管理先去登录（不直接进页面）',
    calls.nav.indexOf('navigateTo:/pages/auth/login/login') >= 0,
    JSON.stringify(calls.nav)
  );

  // ================= 二、店铺管理页 =================
  storage.auth_token = 'token-owner';

  routes = {
    [API + '/api/super-admin/shops']: () => ({
      statusCode: 200,
      data: {
        code: 0,
        message: '成功',
        data: {
          total: 1,
          list: [
            {
              id: 11,
              name: '清单小馆',
              address: '测试路 1 号',
              status: 'online',
              status_text: '营业中',
              open_time: '09:00:00',
              close_time: '22:00:00',
              packaging_fee_cents: 200,
              delivery_fee_cents: 500,
              commission_rate_bp: 1200,
              rider_fee_cents: 300,
              merchant_id: 7,
              merchant_name: '清单商家',
              merchant_account: 'cust01',
              merchant_phone_masked: '136****1234'
            }
          ]
        }
      }
    })
  };

  const shopPage = loadPage('pages/admin/shop-manage/shop-manage.js');
  shopPage.loadShops();
  await wait(80);

  record(
    'P6 店铺列表渲染名称 / 地址 / 营业状态 / 绑定商家 / 费用',
    shopPage.data.shops.length === 1 &&
      shopPage.data.shops[0].name === '清单小馆' &&
      shopPage.data.shops[0].address === '测试路 1 号' &&
      shopPage.data.shops[0].status_text === '营业中' &&
      shopPage.data.shops[0].merchantText.indexOf('清单商家') >= 0 &&
      shopPage.data.shops[0].packagingFeeText === '2.00' &&
      shopPage.data.shops[0].commissionText === '12.00' &&
      shopPage.data.shops[0].hoursText === '09:00-22:00',
    JSON.stringify(shopPage.data.shops[0] || null).slice(0, 240)
  );

  // ---- 元 → 分换算 & 必填校验 ----
  async function submitWith(form, overrides) {
    resetCalls();
    modalConfirm = true;
    // 每次都用「干净表单」再覆盖，避免上一条用例的非法输入串味
    shopPage.setData({
      form: Object.assign(
        {
          name: '',
          address: '',
          contactPhone: '',
          openTime: '',
          closeTime: '',
          packagingFeeYuan: '',
          deliveryFeeYuan: '',
          commissionPercent: '',
          riderFeeYuan: '',
          phone: '',
          merchantName: ''
        },
        form
      )
    });

    if (overrides && overrides.route) {
      routes[API + '/api/super-admin/shops'] = overrides.route;
    } else {
      routes[API + '/api/super-admin/shops'] = () => ({
        statusCode: 200,
        data: { code: 0, message: '店铺已创建', data: { shop_id: 99, merchant_id: 7 } }
      });
    }

    shopPage.submitCreate();
    await wait(60);

    const req = calls.requests.find((r) => r.method === 'POST' && String(r.url).indexOf('/api/super-admin/shops') >= 0);
    return { req, toasts: calls.toasts.slice() };
  }

  let out = await submitWith({
    name: '换算测试店',
    address: '地址',
    phone: '13100001234',
    packagingFeeYuan: '2.5',
    deliveryFeeYuan: '5',
    riderFeeYuan: '3.05',
    commissionPercent: '12.5',
    openTime: '09:00',
    closeTime: '22:00'
  });

  record(
    'P7 元换算成分正确（2.5→250 / 5→500 / 3.05→305），抽佣百分比换算成基点（12.5%→1250）',
    Boolean(out.req) &&
      out.req.data.packaging_fee_cents === 250 &&
      out.req.data.delivery_fee_cents === 500 &&
      out.req.data.rider_fee_cents === 305 &&
      out.req.data.commission_rate_bp === 1250,
    JSON.stringify(out.req && out.req.data)
  );

  record(
    'P8 提交内容包含店铺名/地址/手机号/营业时间，且一次请求完成开店+绑定',
    Boolean(out.req) &&
      out.req.data.name === '换算测试店' &&
      out.req.data.phone === '13100001234' &&
      out.req.data.open_time === '09:00' &&
      out.req.data.close_time === '22:00' &&
      calls.requests.filter((r) => r.method === 'POST').length === 1,
    JSON.stringify(out.req && Object.keys(out.req.data))
  );

  out = await submitWith({
    name: '零值测试店',
    phone: '13100001234',
    packagingFeeYuan: '',
    deliveryFeeYuan: '0',
    riderFeeYuan: '0.00',
    commissionPercent: ''
  });

  record(
    'P9 金额留空或填 0 都按 0 分提交',
    Boolean(out.req) &&
      out.req.data.packaging_fee_cents === 0 &&
      out.req.data.delivery_fee_cents === 0 &&
      out.req.data.rider_fee_cents === 0 &&
      out.req.data.commission_rate_bp === 0,
    JSON.stringify(out.req && out.req.data)
  );

  // 非法金额（超过两位小数 / 负数 / 非数字）
  for (const [value, label] of [['1.234', '超过两位小数'], ['-1', '负数'], ['abc', '非数字']]) {
    out = await submitWith({
      name: '非法金额店',
      phone: '13100001234',
      packagingFeeYuan: value
    });

    record(
      'P10 包装费填「' + value + '」（' + label + '）时不发请求并提示',
      !out.req && out.toasts.some((t) => t.indexOf('包装费') >= 0),
      JSON.stringify(out.toasts)
    );
  }

  // 必填校验
  out = await submitWith({ name: '', phone: '13100001234' });
  record('P11 店铺名称为空时不发请求', !out.req && out.toasts.some((t) => t.indexOf('店铺名称') >= 0), JSON.stringify(out.toasts));

  out = await submitWith({ name: '某店', phone: '' });
  record('P12 商家手机号为空时不发请求', !out.req && out.toasts.some((t) => t.indexOf('手机号') >= 0), JSON.stringify(out.toasts));

  out = await submitWith({ name: '某店', phone: '1310000' });
  record('P13 商家手机号格式错误时不发请求', !out.req && out.toasts.some((t) => t.indexOf('格式') >= 0), JSON.stringify(out.toasts));

  // 后端 404：手机号未登记
  out = await submitWith(
    { name: '未登记店', phone: '13100001234' },
    { route: () => ({ statusCode: 404, data: { code: 404, message: '未找到该手机号对应的账号', data: { error_code: 'USER_NOT_FOUND' } } }) }
  );
  record(
    'P14 后端返回 404 时提示「该用户未在个人资料登记手机号」',
    out.toasts.some((t) => t.indexOf('未在个人资料登记手机号') >= 0),
    JSON.stringify(out.toasts)
  );

  // 后端 403：无权限
  out = await submitWith(
    { name: '越权店', phone: '13100001234' },
    { route: () => ({ statusCode: 403, data: { code: 403, message: '权限不足', data: null } }) }
  );
  record('P15 越权时原样展示后端「权限不足」', out.toasts.some((t) => t.indexOf('权限不足') >= 0), JSON.stringify(out.toasts));

  // ---- 绑定商家 ----
  resetCalls();
  modalConfirm = true;
  shopPage.startBind({ currentTarget: { dataset: { id: 11 } } });
  shopPage.onBindPhoneInput({ detail: { value: '13100001234' } });

  routes[API + '/api/super-admin/shops/11/bind-merchant'] = () => ({
    statusCode: 409,
    data: { code: 409, message: '该商家已经绑定过其他店铺，不能重复绑定', data: { error_code: 'MERCHANT_ALREADY_BOUND' } }
  });

  shopPage.submitBind({ currentTarget: { dataset: { id: 11 } } });
  await wait(60);

  record(
    'P16 绑定 409（已绑定其他店）时原样展示后端文案',
    calls.toasts.some((t) => t.indexOf('已经绑定过其他店铺') >= 0),
    JSON.stringify(calls.toasts)
  );

  resetCalls();
  routes[API + '/api/super-admin/shops/11/bind-merchant'] = () => ({
    statusCode: 404,
    data: { code: 404, message: '未找到该手机号对应的账号', data: null }
  });
  shopPage.setData({ bindPhone: '13100001234' });
  shopPage.submitBind({ currentTarget: { dataset: { id: 11 } } });
  await wait(60);

  record(
    'P17 绑定 404（手机号未登记）时给出明确提示',
    calls.toasts.some((t) => t.indexOf('未在个人资料登记手机号') >= 0),
    JSON.stringify(calls.toasts)
  );

  resetCalls();
  routes[API + '/api/super-admin/shops/11/bind-merchant'] = () => ({
    statusCode: 200,
    data: { code: 0, message: '已绑定商家到该店铺', data: { shop_id: 11, merchant_created: false } }
  });
  shopPage.setData({ bindPhone: '13100001234' });
  shopPage.submitBind({ currentTarget: { dataset: { id: 11 } } });
  await wait(60);

  const bindReq = calls.requests.find((r) => String(r.url).indexOf('/bind-merchant') >= 0) || {};
  record(
    'P18 绑定成功：请求只带 phone，成功后刷新列表',
    bindReq.method === 'POST' &&
      JSON.stringify(bindReq.data) === JSON.stringify({ phone: '13100001234' }) &&
      calls.requests.some((r) => r.method === 'GET' && String(r.url).indexOf('/api/super-admin/shops') >= 0),
    JSON.stringify({ data: bindReq.data })
  );

  // ================= 三、个人资料页 =================
  storage.auth_token = 'token-cust';

  routes = {
    [API + '/api/auth/me']: () => ({
      statusCode: 200,
      data: {
        code: 0,
        message: '成功',
        data: { id: 4, nickname: '顾客01', username: 'cust01', role: 'customer', phone: '13100001234', wechat_bound: false, status: 'active' }
      }
    })
  };

  const profilePage = loadPage('pages/profile/profile.js');
  profilePage.loadProfile();
  await wait(80);

  record(
    'P19 个人资料页显示账号信息并回填已有手机号',
    profilePage.data.account &&
      profilePage.data.account.nickname === '顾客01' &&
      profilePage.data.account.phone === '13100001234' &&
      profilePage.data.phoneInput === '13100001234',
    JSON.stringify(profilePage.data.account)
  );

  // 格式校验：不发请求
  resetCalls();
  profilePage.setData({ phoneInput: '123' });
  profilePage.savePhone();
  await wait(40);

  record(
    'P20 手机号位数不足时不发请求并提示',
    calls.toasts.some((t) => t.indexOf('11 位') >= 0) &&
      calls.requests.filter((r) => r.method === 'PATCH').length === 0,
    JSON.stringify(calls.toasts)
  );

  resetCalls();
  routes[API + '/api/users/me/phone'] = () => ({ statusCode: 200, data: { code: 0, message: '手机号已更新', data: { phone: '13000008888' } } });
  profilePage.setData({ phoneInput: '13000008888' });
  profilePage.savePhone();
  await wait(60);

  const patchReq = calls.requests.find((r) => r.method === 'PATCH') || {};
  record(
    'P21 保存手机号：PATCH /api/users/me/phone，body 只有 phone（不传 user_id）',
    patchReq.url === API + '/api/users/me/phone' && JSON.stringify(patchReq.data) === JSON.stringify({ phone: '13000008888' }),
    JSON.stringify({ url: patchReq.url, data: patchReq.data })
  );

  record(
    'P22 保存成功后页面回显新号码',
    profilePage.data.account.phone === '13000008888' && calls.toasts.some((t) => t.indexOf('已保存') >= 0),
    JSON.stringify({ phone: profilePage.data.account.phone, toasts: calls.toasts })
  );

  // 409 冲突
  resetCalls();
  routes[API + '/api/users/me/phone'] = () => ({
    statusCode: 409,
    data: { code: 409, message: '该手机号已被其他账号绑定，请更换或联系平台', data: { error_code: 'PHONE_ALREADY_USED' } }
  });
  profilePage.setData({ phoneInput: '13000009999' });
  profilePage.savePhone();
  await wait(60);

  record(
    'P23 手机号冲突时原样展示后端 409 文案',
    calls.toasts.some((t) => t.indexOf('已被其他账号绑定') >= 0),
    JSON.stringify(calls.toasts)
  );

  // 未登录
  storage.auth_token = '';
  const guestProfile = loadPage('pages/profile/profile.js');
  resetCalls();
  guestProfile.loadProfile();
  await wait(40);

  record(
    'P24 未登录打开个人资料页不发请求，提示先登录',
    guestProfile.data.errorMessage.indexOf('请先登录') >= 0 && calls.requests.length === 0,
    JSON.stringify({ error: guestProfile.data.errorMessage, reqs: calls.requests.length })
  );

  // 页面完整性：每个新页面必须有 js / wxml / wxss / json 四件套，
  // 否则小程序编译能过但打开是白屏
  const pageFiles = [
    ['admin/shop-manage/shop-manage', '店铺管理页'],
    ['profile/profile', '个人资料页']
  ];

  pageFiles.forEach(([rel, label]) => {
    const missing = ['js', 'wxml', 'wxss', 'json'].filter(
      (ext) => !fs.existsSync(path.join(MINI, 'pages/' + rel + '.' + ext))
    );

    record('P25 ' + label + '四件套齐全（js/wxml/wxss/json）', missing.length === 0, 'missing=' + missing.join(','));
  });

  // 页面里不允许出现「模拟支付/退款」之外的敏感输出（手机号完整值不能进 console）
  const shopManageSrc = fs.readFileSync(path.join(MINI, 'pages/admin/shop-manage/shop-manage.js'), 'utf8');
  const profileSrc = fs.readFileSync(path.join(MINI, 'pages/profile/profile.js'), 'utf8');
  const consoleLines = (shopManageSrc + '\n' + profileSrc)
    .split('\n')
    .filter((line) => /console\.(log|info|warn|debug|error)/.test(line));

  record(
    'P26 两个新页面的日志里不含手机号/密钥等敏感内容',
    consoleLines.every((line) => !/phone|token|secret|password/i.test(line)),
    JSON.stringify(consoleLines)
  );

  record('P27 本轮弹窗文案都不超过 4 个字符', calls.modalErrors.length === 0, calls.modalErrors.join(' | ') || '合规');

  const failed = results.filter((item) => !item.ok).length;
  fs.writeFileSync(
    path.join(__dirname, 'result-shop-manage-pages.json'),
    JSON.stringify({ total: results.length, failed, results }, null, 2),
    'utf8'
  );
  console.log('---- summary: total=' + results.length + ' failed=' + failed);
  process.exit(failed === 0 ? 0 : 1);
}

main().catch((error) => {
  console.error('SCRIPT ERROR', error && error.stack);
  fs.writeFileSync(
    path.join(__dirname, 'result-shop-manage-pages.json'),
    JSON.stringify({ error: String(error && error.message), results }, null, 2),
    'utf8'
  );
  process.exit(1);
});
