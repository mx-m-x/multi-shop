// 第 27 轮（上线前修复批次）回归：把「只改代码不写测试」的修复钉住
//
// 覆盖：
//   项 1 商家入口锁死：/api/auth/me 的 is_approved_merchant + 角色页/申请页显示逻辑
//   项 4 退款文案：两个页面按渠道区分的文案
//   项 5 trust proxy：真实客户端 IP 能进入审计日志
//   项 8 骑手抢单池地址脱敏
//   项 10 仓库卫生：app.json 标题、logs 页已删、sourcemap 关闭、private config 未入库
//   项 13 登录限流三层桶（独立实例 + 短窗口，避免污染其它套件）
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const MINI = path.join(__dirname, '..', '..', 'miniprogram');
const REPO = path.join(__dirname, '..', '..');
const BASE = 'http://127.0.0.1:3000';
const LIMIT_BASE = 'http://127.0.0.1:3022';
const PROXY_BASE = 'http://127.0.0.1:3023';
const TAG = '[TEST27]';
// 小程序里的 API_BASE 是 http://127.1:3000（utils/util.js 写死），页面 mock 必须用同一个前缀
const PAGE_API = 'http://127.1:3000';
const results = [];

function record(name, ok, detail) {
  results.push({ name, ok: Boolean(ok), detail });
  console.log((ok ? 'PASS ' : 'FAIL ') + name + (ok ? '' : ' :: ' + detail));
}

async function request(base, method, urlPath, body, token, extraHeaders) {
  const headers = Object.assign({ 'content-type': 'application/json' }, extraHeaders || {});
  if (token) headers.authorization = 'Bearer ' + token;
  const sendBody = body !== undefined && method !== 'GET' && method !== 'HEAD';

  const response = await fetch(base + urlPath, {
    method,
    headers,
    body: sendBody ? JSON.stringify(body) : undefined
  });

  let json = null;
  try {
    json = await response.json();
  } catch (error) {
    json = null;
  }

  return { status: response.status, body: json };
}

async function login(base, username, password, extraHeaders) {
  const res = await request(base, 'POST', '/api/auth/login', { username, password }, undefined, extraHeaders);
  return res.body && res.body.data ? res.body.data.token : '';
}

async function waitForHealth(base, timeoutMs) {
  const deadline = Date.now() + (timeoutMs || 25000);

  while (Date.now() < deadline) {
    try {
      const res = await request(base, 'GET', '/api/health');
      if (res.status === 200 || res.status === 503) return true;
    } catch (error) {
      // 等启动
    }

    await new Promise((r) => setTimeout(r, 350));
  }

  return false;
}

// ---------- 页面测试用的极简 wx / Page 模拟 ----------
const storage = {};
const calls = { requests: [], toasts: [], nav: [] };
let routes = {};

function installPageMock() {
  global.wx = {
    getStorageSync: (key) => (key in storage ? storage[key] : ''),
    setStorageSync: (key, value) => {
      storage[key] = value;
    },
    removeStorageSync: (key) => {
      delete storage[key];
    },
    request: (options) => {
      calls.requests.push({ url: options.url, method: options.method });
      const handler = routes[options.url] || routes[String(options.url).split('?')[0]];
      options.success &&
        options.success(handler ? handler() : { statusCode: 404, data: { code: 404, message: '未 mock', data: null } });
    },
    showToast: (options) => calls.toasts.push(options.title),
    showModal: (options) => options.success && options.success({ confirm: true, content: '' }),
    navigateTo: (options) => calls.nav.push('navigateTo:' + options.url),
    redirectTo: (options) => calls.nav.push('redirectTo:' + options.url),
    navigateBack: () => calls.nav.push('navigateBack'),
    setNavigationBarTitle: () => {},
    stopPullDownRefresh: () => {},
    showActionSheet: () => {}
  };

  global.getCurrentPages = () => [{}];
}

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
}

function readJson(relPath) {
  return JSON.parse(fs.readFileSync(path.join(MINI, relPath), 'utf8'));
}

async function main() {
  require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
  const mysql = require('mysql2/promise');
  const conn = await mysql.createConnection({
    host: process.env.DB_HOST || '127.0.0.1',
    user: process.env.DB_USER,
    password: process.env.DB_PASSWORD,
    database: process.env.DB_NAME
  });

  const createdOrderIds = [];

  try {
    // ================= 项 1：/api/auth/me 的 is_approved_merchant =================
    const custToken = await login(BASE, 'cust01', 'cust123456');
    const merchantToken = await login(BASE, 'merchant01', 'merchant123456');
    const ownerToken = await login(BASE, 'owner01', 'OwnerRbac2026!');

    record('R1 测试账号登录成功', Boolean(custToken && merchantToken && ownerToken), 'login');

    let res = await request(BASE, 'GET', '/api/auth/me', undefined, custToken);
    record(
      'R2 普通顾客 me 里 is_approved_merchant=false',
      res.status === 200 && res.body.data.is_approved_merchant === false,
      JSON.stringify(res.body.data && res.body.data.is_approved_merchant)
    );

    res = await request(BASE, 'GET', '/api/auth/me', undefined, merchantToken);
    record(
      'R3 已审核通过商家 me 里 is_approved_merchant=true',
      res.status === 200 && res.body.data.is_approved_merchant === true,
      JSON.stringify(res.body.data && res.body.data.is_approved_merchant)
    );

    // 登录响应里也带（少一次往返）
    res = await request(BASE, 'POST', '/api/auth/login', { username: 'merchant01', password: 'merchant123456' });
    record(
      'R4 登录响应同样带 is_approved_merchant（前端立刻能决定入口）',
      res.status === 200 && res.body.data.user.is_approved_merchant === true,
      JSON.stringify(res.body.data && res.body.data.user && res.body.data.user.is_approved_merchant)
    );

    // ================= 项 1：角色页入口逻辑（页面层） =================
    installPageMock();

    const roleWxml = fs.readFileSync(path.join(MINI, 'pages/role/index.wxml'), 'utf8').replace(/<!--[\s\S]*?-->/g, '');
    const merchantEntryCondition = /wx:if="\{\{shopApplyEnabled \|\| isApprovedMerchant\}\}"/.test(roleWxml);

    record(
      'R5 商家入口显示条件为 shopApplyEnabled || isApprovedMerchant',
      merchantEntryCondition,
      'wxml'
    );

    record(
      'R6 已是商家时入口文案为「进入商家中心」',
      roleWxml.indexOf('进入商家中心') >= 0 && roleWxml.indexOf('isApprovedMerchant ?') >= 0,
      'wxml'
    );

    // 开关关闭 + 已绑定商家 → 入口可见且能进商家中心
    storage.auth_token = 'token-merchant';
    routes = {
      [PAGE_API + '/api/app/config']: () => ({
        statusCode: 200,
        data: { code: 0, message: '成功', data: { shop_self_apply_enabled: false, payment_mode: 'dev_mock' } }
      }),
      [PAGE_API + '/api/auth/me']: () => ({
        statusCode: 200,
        data: {
          code: 0,
          message: '成功',
          data: {
            id: 2,
            nickname: '测试商家',
            username: 'merchant01',
            role: 'merchant',
            is_admin: 0,
            is_approved_merchant: true,
            merchant_status: 'approved',
            roles: [],
            permissions: [],
            wechat_bound: false,
            phone: ''
          }
        }
      })
    };

    let rolePage = loadPage('pages/role/index.js');
    rolePage.onLoad();
    await wait(120);

    record(
      'R7 开关关闭 + 已是商家：前端拿到 shopApplyEnabled=false 且 isApprovedMerchant=true',
      rolePage.data.shopApplyEnabled === false && rolePage.data.isApprovedMerchant === true,
      JSON.stringify({ apply: rolePage.data.shopApplyEnabled, merchant: rolePage.data.isApprovedMerchant })
    );

    resetCalls();
    rolePage.chooseRole({ currentTarget: { dataset: { role: 'merchant' } } });
    await wait(40);

    record(
      'R8 开关关闭时点商家入口，仍能进「商家中心」（不再被挡）',
      calls.nav.indexOf('navigateTo:/pages/merchant/home/home') >= 0,
      JSON.stringify(calls.nav)
    );

    // 开关关闭 + 非商家 → 入口隐藏（点也只会提示未开放）
    routes[PAGE_API + '/api/auth/me'] = () => ({
      statusCode: 200,
      data: {
        code: 0,
        message: '成功',
        data: {
          id: 4,
          nickname: '顾客01',
          username: 'cust01',
          role: 'customer',
          is_admin: 0,
          is_approved_merchant: false,
          merchant_status: null,
          roles: [],
          permissions: [],
          wechat_bound: false,
          phone: ''
        }
      }
    });

    storage.auth_token = 'token-cust';
    rolePage = loadPage('pages/role/index.js');
    rolePage.onLoad();
    await wait(120);

    record(
      'R9 开关关闭 + 非商家：isApprovedMerchant=false（入口不满足显示条件）',
      rolePage.data.shopApplyEnabled === false && rolePage.data.isApprovedMerchant === false,
      JSON.stringify({ apply: rolePage.data.shopApplyEnabled, merchant: rolePage.data.isApprovedMerchant })
    );

    resetCalls();
    rolePage.chooseRole({ currentTarget: { dataset: { role: 'merchant' } } });
    await wait(40);

    record(
      'R10 开关关闭 + 非商家：强行点入口只提示「暂未开放」，不进申请页',
      calls.toasts.some((t) => t.indexOf('暂未开放') >= 0) &&
        calls.nav.every((n) => n.indexOf('merchant/apply') < 0),
      JSON.stringify({ toasts: calls.toasts, nav: calls.nav })
    );

    // ================= 项 1：申请页「已通过」分支优先 =================
    const applyWxml = fs.readFileSync(path.join(MINI, 'pages/merchant/apply/apply.wxml'), 'utf8').replace(/<!--[\s\S]*?-->/g, '');
    const approvedIndex = applyWxml.indexOf("application.status === 'approved'");
    const closedIndex = applyWxml.indexOf("configLoaded && !shopApplyEnabled");

    record(
      'R11 申请页把「已通过」分支排在「未开放申请」之前',
      approvedIndex > 0 && closedIndex > 0 && approvedIndex < closedIndex,
      JSON.stringify({ approved: approvedIndex, closed: closedIndex })
    );

    routes = {
      [PAGE_API + '/api/app/config']: () => ({ statusCode: 200, data: { code: 0, message: '成功', data: { shop_self_apply_enabled: false } } }),
      [PAGE_API + '/api/merchant-applications/me']: () => ({
        statusCode: 200,
        data: { code: 0, message: '成功', data: { id: 7, name: TAG + '老商家', status: 'approved' } }
      })
    };

    const applyPage = loadPage('pages/merchant/apply/apply.js');
    applyPage.loadConfig();
    await wait(100);

    record(
      'R12 开关关闭时申请页仍会查询自己的申请状态（否则看不到已通过）',
      calls.requests.some((r) => String(r.url).indexOf('/api/merchant-applications/me') >= 0) &&
        applyPage.data.application &&
        applyPage.data.application.status === 'approved',
      JSON.stringify(applyPage.data.application)
    );

    // ================= 项 8：骑手抢单池地址脱敏 =================
    // 造一笔 ready_for_pickup 订单：下单 → 模拟支付 → 商家接单 → 制作完成
    const created = await request(
      BASE,
      'POST',
      '/api/orders',
      {
        shop_id: 1,
        receiver_name: TAG + '收货人',
        receiver_phone: '13000001111',
        delivery_address: '校园东路2号院3号楼5单元901',
        remark: TAG,
        items: [{ product_id: 1, quantity: 1 }]
      },
      custToken
    );
    const orderId = created.body && created.body.data ? created.body.data.id : 0;
    if (orderId) createdOrderIds.push(orderId);

    await request(BASE, 'POST', '/api/dev/orders/' + orderId + '/pay', {}, custToken);
    await request(BASE, 'POST', '/api/merchant/orders/' + orderId + '/accept', {}, merchantToken);
    await request(BASE, 'POST', '/api/merchant/orders/' + orderId + '/ready', {}, merchantToken);

    const riderToken = await login(BASE, 'rider01', 'rider123456');
    res = await request(BASE, 'GET', '/api/rider/tasks', undefined, riderToken);
    const available = (res.body && res.body.data && res.body.data.available) || [];
    const poolOrder = available.find((item) => Number(item.id) === Number(orderId));

    record(
      'R13 抢单池里的地址已脱敏到楼栋级（看不到门牌号）',
      Boolean(poolOrder) &&
        poolOrder.delivery_address.indexOf('901') < 0 &&
        poolOrder.delivery_address.indexOf('***') > 0,
      JSON.stringify(poolOrder && poolOrder.delivery_address)
    );

    // 接单后「我的任务」里才是完整门牌
    res = await request(BASE, 'POST', '/api/rider/orders/' + orderId + '/accept', {}, riderToken);
    const mineAdded = res.status === 200;

    res = await request(BASE, 'GET', '/api/rider/tasks', undefined, riderToken);
    const mine = (res.body && res.body.data && res.body.data.mine) || [];
    const mineOrder = mine.find((item) => Number(item.id) === Number(orderId));

    record(
      'R14 接单成功后「我的任务」返回完整门牌（骑手才需要）',
      mineAdded &&
        Boolean(mineOrder) &&
        mineOrder.delivery_address === '校园东路2号院3号楼5单元901',
      JSON.stringify(mineOrder && mineOrder.delivery_address)
    );

    // ================= 项 5：trust proxy → 审计日志记真实 IP =================
    const proxyChild = spawn('node', ['index.js'], {
      cwd: path.join(__dirname, '..'),
      env: Object.assign({}, process.env, {
        PORT: '3023',
        NODE_ENV: 'development',
        ENABLE_DEV_PAYMENT: 'false',
        TRUST_PROXY: '1'
      }),
      stdio: ['ignore', 'pipe', 'pipe']
    });

    let proxyOut = '';
    proxyChild.stdout.on('data', (c) => {
      proxyOut += c;
    });
    proxyChild.stderr.on('data', (c) => {
      proxyOut += c;
    });

    try {
      const booted = await waitForHealth(PROXY_BASE, 20000);
      record('R15 TRUST_PROXY=1 的实例能正常启动', booted, proxyOut.slice(-200));

      if (booted) {
        const proxyOwner = await login(PROXY_BASE, 'owner01', 'OwnerRbac2026!');
        const fakeIp = '203.0.113.9';

        res = await request(
          PROXY_BASE,
          'GET',
          '/api/super-admin/orders/' + orderId + '?reason=' + encodeURIComponent(TAG + '信任代理测试'),
          undefined,
          proxyOwner,
          { 'x-forwarded-for': fakeIp }
        );

        const [auditRows] = await conn.query(
          "SELECT ip FROM audit_logs WHERE action = 'order:read' AND target_id = ? ORDER BY id DESC LIMIT 1",
          [String(orderId)]
        );

        record(
          'R16 开启 trust proxy 后审计日志记录的是 X-Forwarded-For 里的真实客户端 IP',
          res.status === 200 && auditRows.length === 1 && auditRows[0].ip === fakeIp,
          JSON.stringify({ status: res.status, ip: auditRows[0] && auditRows[0].ip })
        );
      }
    } finally {
      proxyChild.kill('SIGKILL');
    }

    // 默认（未开启 trust proxy）时必须忽略伪造的 XFF
    res = await request(
      BASE,
      'GET',
      '/api/super-admin/orders/' + orderId + '?reason=' + encodeURIComponent(TAG + '未信任代理测试'),
      undefined,
      ownerToken,
      { 'x-forwarded-for': '198.51.100.7' }
    );

    const [auditRows2] = await conn.query(
      "SELECT ip FROM audit_logs WHERE action = 'order:read' AND target_id = ? ORDER BY id DESC LIMIT 1",
      [String(orderId)]
    );

    record(
      'R17 未开启 trust proxy 时伪造的 X-Forwarded-For 不被采信',
      res.status === 200 && auditRows2.length === 1 && auditRows2[0].ip !== '198.51.100.7',
      JSON.stringify({ ip: auditRows2[0] && auditRows2[0].ip })
    );

    // ================= 项 13：登录限流三层桶（每个桶用独立实例，互不干扰） =================
    // 三个桶的阈值都在进程内存里，用同一个实例会互相抢先触发，
    // 所以每个桶单开一个短命实例，只把被测的那个桶调小、其它桶放大。
    function spawnLimitServer(port, env) {
      const child = spawn('node', ['index.js'], {
        cwd: path.join(__dirname, '..'),
        env: Object.assign({}, process.env, {
          PORT: String(port),
          NODE_ENV: 'development',
          ENABLE_DEV_PAYMENT: 'false',
          RL_LOGIN_MAX_FAILURES: '100',
          RL_LOGIN_WINDOW_MINUTES: '1',
          RL_LOGIN_USER_MAX_FAILURES: '100',
          RL_LOGIN_USER_WINDOW_MINUTES: '1',
          RL_LOGIN_IP_MAX_FAILURES: '100',
          RL_LOGIN_IP_WINDOW_MINUTES: '1',
          RL_LOGIN_ADMIN_MAX_FAILURES: '100'
        }, env),
        stdio: ['ignore', 'pipe', 'pipe']
      });

      child.stdout.on('data', () => {});
      child.stderr.on('data', () => {});

      return child;
    }

    async function withLimitServer(port, env, fn) {
      const child = spawnLimitServer(port, env);

      try {
        const booted = await waitForHealth('http://127.0.0.1:' + port, 20000);

        if (!booted) {
          record('限流实例(端口 ' + port + ')启动成功', false, 'boot failed');
          return;
        }

        await fn('http://127.0.0.1:' + port);
      } finally {
        child.kill('SIGKILL');
      }
    }

    record(
      'R18 登录限流使用「IP+用户名 / 单IP / 单用户名 / 管理账号」四个桶',
      fs.readFileSync(path.join(__dirname, '..', 'middleware', 'rate-limiters.js'), 'utf8').indexOf('loginAdminUserLimiter') >= 0 &&
        fs.readFileSync(path.join(__dirname, '..', 'routes', 'auth.js'), 'utf8').indexOf('loginIpLimiter.check') >= 0,
      'code'
    );

    // 桶一：单用户名跨 IP（阈值 3）
    await withLimitServer(3022, { RL_LOGIN_USER_MAX_FAILURES: '3' }, async (base) => {
      const statuses = [];

      for (let i = 0; i < 4; i += 1) {
        const res2 = await request(base, 'POST', '/api/auth/login', {
          username: 'nobody_drill',
          password: 'wrong-password-' + i
        });
        statuses.push(res2.status);
      }

      record(
        'R19 单用户名跨 IP 失败 3 次后触发 429（防分布式撞库）',
        statuses.slice(0, 3).every((s) => s === 401) && statuses[3] === 429,
        JSON.stringify(statuses)
      );
    });

    // 桶二：单 IP 总失败（阈值 4，换不同用户名）
    await withLimitServer(3024, { RL_LOGIN_IP_MAX_FAILURES: '4' }, async (base) => {
      const statuses = [];

      for (let i = 0; i < 6; i += 1) {
        const res2 = await request(base, 'POST', '/api/auth/login', {
          username: 'nobody_ip_' + i,
          password: 'wrong'
        });
        statuses.push(res2.status);
      }

      record(
        'R20 单 IP 累计失败达到阈值后同样 429（防换用户名爆破）',
        statuses.slice(0, 4).every((s) => s === 401) && statuses[5] === 429,
        JSON.stringify(statuses)
      );
    });

    // 桶三：管理员账号更严（阈值 2）
    await withLimitServer(3025, { RL_LOGIN_ADMIN_MAX_FAILURES: '2' }, async (base) => {
      const statuses = [];

      for (let i = 0; i < 3; i += 1) {
        const res2 = await request(base, 'POST', '/api/auth/login', {
          username: 'admin01',
          password: 'wrong-password'
        });
        statuses.push({ status: res2.status, message: res2.body && res2.body.message });
      }

      record(
        'R21 管理员账号失败 2 次就被更严的桶拦住（429 + 「该账号」明确提示）',
        statuses[0].status === 401 &&
          statuses[1].status === 401 &&
          statuses[2].status === 429 &&
          String(statuses[2].message || '').indexOf('该账号') >= 0,
        JSON.stringify(statuses)
      );
    });

    // ================= 项 4：退款文案按渠道区分 =================
    const custDetailWxml = fs.readFileSync(path.join(MINI, 'pages/order/detail/detail.wxml'), 'utf8');
    const merchantDetailWxml = fs.readFileSync(path.join(MINI, 'pages/merchant/order-detail/order-detail.wxml'), 'utf8');

    ['已向微信提交退款，结果以微信到账通知为准', '当前未接入真实退款渠道', '退款未成功，请联系平台处理'].forEach((text) => {
      record(
        'R22 退款文案「' + text + '」两个页面都有',
        custDetailWxml.indexOf(text) >= 0 && merchantDetailWxml.indexOf(text) >= 0,
        JSON.stringify({ cust: custDetailWxml.indexOf(text) >= 0, merchant: merchantDetailWxml.indexOf(text) >= 0 })
      );
    });

    record(
      'R23 微信渠道文案用 refund.channel 判断（不是只看 status）',
      custDetailWxml.indexOf("refund.channel === 'wechat'") >= 0 &&
        merchantDetailWxml.indexOf("refund.channel === 'wechat'") >= 0,
      'wxml'
    );

    // ================= 项 10：仓库卫生 =================
    const appJson = readJson('app.json');

    record(
      'R24 app.json 全局标题为「校园外卖平台」',
      appJson.window && appJson.window.navigationBarTitleText === '校园外卖平台',
      JSON.stringify(appJson.window && appJson.window.navigationBarTitleText)
    );

    record(
      'R25 模板页 pages/logs 已从 app.json 移除且目录不存在',
      appJson.pages.indexOf('pages/logs/logs') < 0 && !fs.existsSync(path.join(MINI, 'pages/logs')),
      JSON.stringify(appJson.pages.filter((p) => p.indexOf('logs') >= 0))
    );

    const projectConfig = readJson('project.config.json');
    record(
      'R26 project.config.json 的 uploadWithSourceMap 已关闭',
      projectConfig.setting && projectConfig.setting.uploadWithSourceMap === false,
      JSON.stringify(projectConfig.setting && projectConfig.setting.uploadWithSourceMap)
    );

    const gitignore = fs.readFileSync(path.join(REPO, '.gitignore'), 'utf8');
    record(
      'R27 .gitignore 已忽略 project.private.config.json 与测试临时产物',
      gitignore.indexOf('project.private.config.json') >= 0 &&
        gitignore.indexOf('server/tests/tmp/') >= 0 &&
        gitignore.indexOf('*.pem') >= 0,
      'gitignore'
    );
  } finally {
    // ---------- 清理测试订单 ----------
    if (createdOrderIds.length > 0) {
      const placeholders = createdOrderIds.map(() => '?').join(', ');
      await conn.query('DELETE FROM payment_attempts WHERE order_id IN (' + placeholders + ')', createdOrderIds);
      await conn.query('DELETE FROM refund_requests WHERE order_id IN (' + placeholders + ')', createdOrderIds);
      await conn.query('DELETE FROM after_sales WHERE order_id IN (' + placeholders + ')', createdOrderIds);
      await conn.query('DELETE FROM delivery_issues WHERE order_id IN (' + placeholders + ')', createdOrderIds);
      await conn.query('DELETE FROM order_status_logs WHERE order_id IN (' + placeholders + ')', createdOrderIds);
      await conn.query('DELETE FROM order_items WHERE order_id IN (' + placeholders + ')', createdOrderIds);
      await conn.query('DELETE FROM orders WHERE id IN (' + placeholders + ')', createdOrderIds);
    }

    const [left] = await conn.query('SELECT COUNT(*) AS n FROM orders WHERE receiver_name LIKE ?', [TAG + '%']);
    record('Z1 测试订单已清理', Number(left[0].n) === 0, 'rows=' + left[0].n);

    await conn.end();

    const failed = results.filter((item) => !item.ok).length;
    fs.writeFileSync(
      path.join(__dirname, 'result-onboarding-pay.json'),
      JSON.stringify({ total: results.length, failed, results }, null, 2),
      'utf8'
    );
    console.log('---- summary: total=' + results.length + ' failed=' + failed);
    process.exit(failed === 0 ? 0 : 1);
  }
}

main().catch((error) => {
  console.error('SCRIPT ERROR', error && error.stack);
  fs.writeFileSync(
    path.join(__dirname, 'result-onboarding-pay.json'),
    JSON.stringify({ error: String(error && error.message), results }, null, 2),
    'utf8'
  );
  process.exit(1);
});
