// 第 25 轮：微信支付 v3 接入测试（不连真实微信）
//
// 三条测试路径（对应需求 A.8）：
//   1. 官方文档格式向量：待签串格式、支付调起参数签名格式
//   2. 自生成密钥对：签名/验签往返、AEAD_AES_256_GCM 加解密往返、篡改必须失败
//   3. mock 微信 HTTP：真实下单/退款请求（含 Authorization 头验签）+ 支付/退款回调全流程
//
// 另外覆盖：回调重复（幂等）、金额不符、验签失败、时间戳过期、未知单号、
// 配置缺失时 fail fast、开发模拟模式不受影响。
const fs = require('fs');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const { spawn } = require('child_process');
const mysql = require('mysql2/promise');

const PAY_BASE = 'http://127.0.0.1:3017';
const MOCK_PORT = 3016;
const LIVE_BASE = 'http://127.0.0.1:3000';
const TAG = '[TEST25]';
const CERT_DIR = path.join(__dirname, 'tmp', 'certs');
const APIV3_KEY = 'k'.repeat(32);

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
    body: sendBody ? (typeof body === 'string' ? body : JSON.stringify(body)) : undefined
  });

  let json = null;
  try {
    json = await response.json();
  } catch (error) {
    json = null;
  }

  return { status: response.status, body: json };
}

async function login(base, username, password) {
  const res = await request(base, 'POST', '/api/auth/login', { username, password });
  return res.body && res.body.data ? res.body.data.token : '';
}

function readPem(name) {
  return fs.readFileSync(path.join(CERT_DIR, name), 'utf8');
}

// ---------- 测试用密钥对：运行时用 node crypto 现生成 ----------
//   商户侧：私钥给服务签名用，公钥用来反验我们发出的 Authorization 与 paySign
//   平台侧：私钥扮演「微信平台」给回调签名，公钥给服务验签用
//   文件落在 tests/tmp/certs/（已 gitignore），不入库、不依赖 openssl
function ensureKeyPairs() {
  fs.mkdirSync(CERT_DIR, { recursive: true });

  const merchantKeyPath = path.join(CERT_DIR, 'merchant_key.pem');
  const merchantPubPath = path.join(CERT_DIR, 'merchant_public.pem');
  const platformKeyPath = path.join(CERT_DIR, 'platform_key.pem');
  const platformPubPath = path.join(CERT_DIR, 'platform_public.pem');

  function generate(privatePath, publicPath) {
    const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', {
      modulusLength: 2048,
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' }
    });

    fs.writeFileSync(privatePath, privateKey, 'utf8');
    fs.writeFileSync(publicPath, publicKey, 'utf8');
  }

  if (!fs.existsSync(merchantKeyPath) || !fs.existsSync(platformKeyPath)) {
    generate(merchantKeyPath, merchantPubPath);
    generate(platformKeyPath, platformPubPath);
  }

  return {
    merchantKey: fs.readFileSync(merchantKeyPath, 'utf8'),
    merchantPublicKey: fs.readFileSync(merchantPubPath, 'utf8'),
    platformKey: fs.readFileSync(platformKeyPath, 'utf8'),
    platformPublicKey: fs.readFileSync(platformPubPath, 'utf8')
  };
}

const KEYS = ensureKeyPairs();

// ---------- 纯函数测试用的独立副本（避免与主服务进程共享 config 状态） ----------
const wechatPay = require(path.join(__dirname, '..', 'services/wechat-pay.js'));
const merchantKey = KEYS.merchantKey;
const platformKey = KEYS.platformKey;
const merchantPublicKey = KEYS.merchantPublicKey;
const platformPublicKey = KEYS.platformPublicKey;

// ============ 1. 纯函数：签名格式 / 往返 / 加解密 ============
function testSignatureFormat() {
  const message = wechatPay.buildSignatureMessage(
    'POST',
    '/v3/pay/transactions/jsapi',
    '1554208460',
    '593BEC0C930BF1AFEB40B4A08C8FB242',
    '{"appid":"wx2421b1c4370ec43b"}'
  );

  // 官方文档格式：METHOD\nURL\nTIMESTAMP\nNONCE\nBODY\n
  const expected =
    'POST\n/v3/pay/transactions/jsapi\n1554208460\n593BEC0C930BF1AFEB40B4A08C8FB242\n{"appid":"wx2421b1c4370ec43b"}\n';

  record(
    'W1 待签串格式与微信文档一致（方法/路径/时间戳/随机串/报文，逐行换行结尾）',
    message === expected,
    JSON.stringify(message)
  );

  const notifyMessage = wechatPay.buildNotifySignatureMessage('1554208460', 'nonce123', '{"id":"abc"}');
  record(
    'W2 回调待验串格式正确（时间戳/nonce/报文，末尾换行）',
    notifyMessage === '1554208460\nnonce123\n{"id":"abc"}\n',
    JSON.stringify(notifyMessage)
  );
}

function testSignatureRoundTrip() {
  const message = wechatPay.buildSignatureMessage('GET', '/v3/certificates', '1554208460', 'nonce', '');
  const signature = wechatPay.signWithPrivateKey(merchantKey, message);

  record(
    'W3 自生成密钥对：签名能被对应公钥验证通过',
    wechatPay.verifyWithPublicKey(merchantPublicKey, message, signature),
    'sigLen=' + signature.length
  );

  record(
    'W4 改动报文一个字节后验签必须失败',
    wechatPay.verifyWithPublicKey(merchantPublicKey, message + ' ', signature) === false,
    'tampered'
  );

  record(
    'W5 用错误的公钥验签失败（平台证书不能验商户签名）',
    wechatPay.verifyWithPublicKey(platformPublicKey, message, signature) === false,
    'wrong key'
  );
}

function testDecryptRoundTrip() {
  const plain = {
    out_trade_no: 'MO123-1',
    transaction_id: '4200001234',
    trade_state: 'SUCCESS',
    amount: { total: 5500, payer_total: 5500 }
  };

  const resource = wechatPay.encryptResource(plain, APIV3_KEY, { nonce: 'abcdef123456' });
  const decrypted = wechatPay.decryptResource(resource, APIV3_KEY);

  record(
    'W6 AEAD_AES_256_GCM 加解密往返一致',
    JSON.stringify(decrypted) === JSON.stringify(plain),
    JSON.stringify(decrypted)
  );

  const tampered = Object.assign({}, resource, {
    auth_tag: Buffer.from(crypto.randomBytes(16)).toString('base64')
  });

  let tamperFailed = false;
  try {
    wechatPay.decryptResource(tampered, APIV3_KEY);
  } catch (error) {
    tamperFailed = true;
  }

  record('W7 auth_tag 被篡改时解密必须失败', tamperFailed, 'tampered auth tag');

  let wrongKeyFailed = false;
  try {
    wechatPay.decryptResource(resource, 'x'.repeat(32));
  } catch (error) {
    wrongKeyFailed = true;
  }

  record('W8 用错误的 APIv3 密钥解密必须失败', wrongKeyFailed, 'wrong key');
}

function testOutTradeNo() {
  record(
    'W9 out_trade_no 规则为「订单ID + 支付尝试序号」',
    wechatPay.buildOutTradeNo(123, 2) === 'MO123-2' && wechatPay.buildOutTradeNo(9, 0) === 'MO9-1',
    wechatPay.buildOutTradeNo(123, 2)
  );

  const parsed = wechatPay.parseOrderIdFromOutTradeNo('MO950-3');
  record(
    'W10 out_trade_no 可以反解出订单号与序号',
    parsed.orderId === 950 && parsed.seq === 3,
    JSON.stringify(parsed)
  );

  record(
    'W11 非法 out_trade_no 反解返回 0（不会误伤其它订单）',
    wechatPay.parseOrderIdFromOutTradeNo('ABC').orderId === 0,
    'ok'
  );
}

// ============ 2. mock 微信 HTTP 服务 ============
const mockState = { prepayCalls: [], refundCalls: [], badSignatures: 0 };

function startMockWechat() {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      let raw = '';
      req.on('data', (chunk) => {
        raw += chunk;
      });
      req.on('end', () => {
        // 校验我们发出的 Authorization 签名（用商户证书公钥）
        const auth = String(req.headers.authorization || '');
        const serialOk = /serial_no="[^"]+"/.test(auth);
        const sig = /signature="([^"]+)"/.exec(auth);
        const ts = /timestamp="([^"]+)"/.exec(auth);
        const nonce = /nonce_str="([^"]+)"/.exec(auth);
        let signOk = false;

        if (sig && ts && nonce && serialOk) {
          const message = req.method + '\n' + req.url + '\n' + ts[1] + '\n' + nonce[1] + '\n' + raw + '\n';
          signOk = wechatPay.verifyWithPublicKey(merchantPublicKey, message, sig[1]);
        }

        if (!signOk) {
          mockState.badSignatures += 1;
          res.writeHead(401, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ code: 'SIGN_ERROR', message: '签名错误' }));
          return;
        }

        const payload = raw ? JSON.parse(raw) : {};

        if (req.url === '/v3/pay/transactions/jsapi') {
          mockState.prepayCalls.push(payload);
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ prepay_id: 'wx' + Date.now() + Math.floor(Math.random() * 1000) }));
          return;
        }

        if (req.url === '/v3/refund/domestic/refunds') {
          mockState.refundCalls.push(payload);
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              refund_id: '5030' + Date.now(),
              out_refund_no: payload.out_refund_no,
              status: 'PROCESSING',
              amount: payload.amount
            })
          );
          return;
        }

        res.writeHead(404, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ code: 'NOT_FOUND' }));
      });
    });

    server.listen(MOCK_PORT, '127.0.0.1', () => resolve(server));
  });
}

// ============ 3. 启动被测服务（微信支付开启） ============
function startPayServer() {
  const env = Object.assign({}, process.env, {
    PORT: '3017',
    NODE_ENV: 'development',
    ENABLE_DEV_PAYMENT: 'true',
    WECHAT_PAY_ENABLED: 'true',
    WECHAT_MCHID: '1900000001',
    WECHAT_APPID: 'wxtestappid123456',
    WECHAT_APIV3_KEY: APIV3_KEY,
    WECHAT_SERIAL_NO: 'TESTSERIAL0001',
    WECHAT_PRIVATE_KEY_PATH: path.join(CERT_DIR, 'merchant_key.pem'),
    WECHAT_PLATFORM_CERT_PATH: path.join(CERT_DIR, 'platform_public.pem'),
    WECHAT_NOTIFY_URL: 'https://example.test/api/wechat/notify/pay',
    WECHAT_REFUND_NOTIFY_URL: 'https://example.test/api/wechat/notify/refund',
    WECHAT_PAY_BASE_URL: 'http://127.0.0.1:' + MOCK_PORT,
    SHOP_SELF_APPLY_ENABLED: 'false'
  });

  const child = spawn('node', ['index.js'], {
    cwd: path.join(__dirname, '..'),
    env,
    stdio: ['ignore', 'pipe', 'pipe']
  });

  let out = '';
  child.stdout.on('data', (chunk) => {
    out += chunk;
  });
  child.stderr.on('data', (chunk) => {
    out += chunk;
  });

  return { child, output: () => out };
}

async function waitForHealth(base, timeoutMs) {
  const deadline = Date.now() + (timeoutMs || 20000);

  while (Date.now() < deadline) {
    try {
      const res = await request(base, 'GET', '/api/health');
      if (res.status === 200) return true;
    } catch (error) {
      // 还没起来
    }
    await new Promise((r) => setTimeout(r, 300));
  }

  return false;
}

// ============ 4. 构造并发送回调 ============
function buildNotify(resourcePlain, options) {
  const opts = options || {};
  const enriched = Object.assign({ appid: 'wxtestappid123456', mchid: '1900000001' }, resourcePlain);
  const resource = wechatPay.encryptResource(enriched, APIV3_KEY);
  const body = {
    id: 'EV-' + Date.now(),
    create_time: new Date().toISOString(),
    event_type: opts.eventType || 'TRANSACTION.SUCCESS',
    resource_type: 'encrypt-resource',
    resource
  };
  const raw = JSON.stringify(body);
  const timestamp = String(Math.floor(Date.now() / 1000) + (opts.timestampOffset || 0));
  const nonce = crypto.randomBytes(8).toString('hex');
  const message = wechatPay.buildNotifySignatureMessage(timestamp, nonce, raw);
  const signingKey = opts.signingKey || platformKey;
  const signature = wechatPay.signWithPrivateKey(signingKey, message);

  return {
    raw,
    headers: {
      'content-type': 'application/json',
      'wechatpay-timestamp': timestamp,
      'wechatpay-nonce': nonce,
      'wechatpay-signature': opts.signature || signature,
      'wechatpay-serial': 'PLATFORMSERIAL0001'
    }
  };
}

async function main() {
  require('dotenv').config({
    path: path.join(__dirname, '..', '.env')
  });

  const conn = await mysql.createConnection({
    host: process.env.DB_HOST || '127.0.0.1',
    user: process.env.DB_USER,
    password: process.env.DB_PASSWORD,
    database: process.env.DB_NAME
  });

  const createdOrderIds = [];

  testSignatureFormat();
  testSignatureRoundTrip();
  testDecryptRoundTrip();
  testOutTradeNo();

  const mockServer = await startMockWechat();
  const app = startPayServer();
  const booted = await waitForHealth(PAY_BASE, 25000);

  record('W12 开启微信支付的服务能正常启动（配置齐全）', booted, app.output().slice(-300));

  if (!booted) {
    mockServer.close();
    app.child.kill('SIGKILL');
    await conn.end();
    finish();
    return;
  }

  try {
    const tokens = {
      cust: await login(PAY_BASE, 'cust01', 'cust123456'),
      merchant: await login(PAY_BASE, 'merchant01', 'merchant123456'),
      merchant2: await login(PAY_BASE, 'merchant02', 'merchant123456')
    };

    record('W13 服务可用账号登录成功', Boolean(tokens.cust && tokens.merchant), 'login');

    // ---------- 配置接口 ----------
    let res = await request(PAY_BASE, 'GET', '/api/app/config');
    record(
      'W14 公开配置接口返回 payment_mode=wechat（前端据此显示「去支付」）',
      res.status === 200 && res.body.data.payment_mode === 'wechat' && res.body.data.wechat_pay_enabled === true,
      JSON.stringify(res.body.data)
    );

    // ---------- 下单 ----------
    async function createOrder(custToken, remark) {
      const created = await request(
        PAY_BASE,
        'POST',
        '/api/orders',
        {
          shop_id: 1,
          receiver_name: TAG + '收货人',
          receiver_phone: '13000009999',
          delivery_address: TAG + '地址',
          remark: remark || TAG,
          items: [{ product_id: 1, quantity: 1 }]
        },
        custToken
      );

      const orderId = created.body && created.body.data ? created.body.data.id : 0;
      if (orderId) createdOrderIds.push(orderId);
      return orderId;
    }

    // JSAPI 下单需要 openid：给 cust01 补一个测试 openid（测试后还原）
    const [custRows] = await conn.query('SELECT id, wechat_openid FROM users WHERE username = ?', ['cust01']);
    const custId = custRows[0].id;
    const originalOpenid = custRows[0].wechat_openid;

    if (!originalOpenid) {
      await conn.query('UPDATE users SET wechat_openid = ? WHERE id = ?', [TAG + 'openid', custId]);
    }

    const orderA = await createOrder(tokens.cust, TAG + '微信支付订单A');
    record('W15 订单已创建', orderA > 0, 'orderId=' + orderA);

    const [orderARow] = await conn.query('SELECT total_cents FROM orders WHERE id = ?', [orderA]);

    res = await request(PAY_BASE, 'POST', '/api/orders/' + orderA + '/pay', {}, tokens.cust);
    const payData = (res.body && res.body.data) || {};

    record(
      'W16 微信模式下单返回 wx.requestPayment 需要的 5 个参数',
      res.status === 200 &&
        payData.mode === 'wechat' &&
        payData.pay_params &&
        Boolean(payData.pay_params.timeStamp) &&
        Boolean(payData.pay_params.nonceStr) &&
        payData.pay_params.package.indexOf('prepay_id=') === 0 &&
        payData.pay_params.signType === 'RSA' &&
        Boolean(payData.pay_params.paySign),
      JSON.stringify(payData.pay_params || null).slice(0, 200)
    );

    record(
      'W17 out_trade_no 为「订单ID + 尝试序号」且金额来自订单快照',
      payData.out_trade_no === 'MO' + orderA + '-1' && payData.amount_cents === Number(orderARow[0].total_cents),
      JSON.stringify({ outTradeNo: payData.out_trade_no, amount: payData.amount_cents })
    );

    // 调起参数签名自校验（微信客户端会用 AppId 拼串验签）
    const appIdUsed = 'wxtestappid123456';
    const paySignMessage =
      appIdUsed + '\n' + payData.pay_params.timeStamp + '\n' + payData.pay_params.nonceStr + '\n' + payData.pay_params.package + '\n';
    record(
      'W18 paySign 可用商户证书公钥验签（调起支付参数格式正确）',
      wechatPay.verifyWithPublicKey(merchantPublicKey, paySignMessage, payData.pay_params.paySign),
      'paySign verified'
    );

    record(
      'W19 mock 微信收到了下单请求，且我们发出的 Authorization 签名校验通过',
      mockState.prepayCalls.length >= 1 && mockState.badSignatures === 0,
      JSON.stringify({ calls: mockState.prepayCalls.length, bad: mockState.badSignatures })
    );

    // 重复发起支付 → 新的 out_trade_no
    res = await request(PAY_BASE, 'POST', '/api/orders/' + orderA + '/pay', {}, tokens.cust);
    const secondOutTradeNo = (res.body && res.body.data && res.body.data.out_trade_no) || '';
    record(
      'W20 重复发起支付会使用新的 out_trade_no（支持重试）',
      res.status === 200 && secondOutTradeNo === 'MO' + orderA + '-2',
      secondOutTradeNo
    );

    // ---------- 支付回调：正常入账 ----------
    const notifyA = buildNotify({
      out_trade_no: 'MO' + orderA + '-1',
      transaction_id: '4200000000001',
      trade_state: 'SUCCESS',
      amount: { total: Number(orderARow[0].total_cents), payer_total: Number(orderARow[0].total_cents) }
    }, { eventType: 'TRANSACTION.SUCCESS' });

    res = await request(PAY_BASE, 'POST', '/api/wechat/notify/pay', notifyA.raw, null, notifyA.headers);
    record(
      'W21 支付回调验签+解密通过后入账（返回 SUCCESS）',
      res.status === 200 && res.body.code === 'SUCCESS',
      JSON.stringify(res.body)
    );

    const [afterPay] = await conn.query('SELECT status FROM orders WHERE id = ?', [orderA]);
    const [payLogs] = await conn.query(
      "SELECT COUNT(*) AS c FROM order_status_logs WHERE order_id = ? AND reason = 'wechat_payment'",
      [orderA]
    );
    const [attemptRows] = await conn.query(
      'SELECT status, transaction_id FROM payment_attempts WHERE out_trade_no = ?',
      ['MO' + orderA + '-1']
    );

    record(
      'W22 订单状态变为已支付待接单，且写了 wechat_payment 状态日志',
      afterPay[0].status === 'paid_pending_accept' && Number(payLogs[0].c) === 1,
      JSON.stringify({ status: afterPay[0].status, logs: payLogs[0].c })
    );

    record(
      'W23 支付尝试记录标记为 paid 并保存 transaction_id',
      attemptRows[0] && attemptRows[0].status === 'paid' && attemptRows[0].transaction_id === '4200000000001',
      JSON.stringify(attemptRows[0])
    );

    // ---------- 支付回调：重复通知幂等 ----------
    res = await request(PAY_BASE, 'POST', '/api/wechat/notify/pay', notifyA.raw, null, notifyA.headers);
    const [payLogs2] = await conn.query(
      "SELECT COUNT(*) AS c FROM order_status_logs WHERE order_id = ? AND reason = 'wechat_payment'",
      [orderA]
    );
    record(
      'W24 重复支付回调幂等（仍返回 SUCCESS，且没有重复入账/重复日志）',
      res.status === 200 && res.body.code === 'SUCCESS' && Number(payLogs2[0].c) === 1,
      JSON.stringify({ status: res.status, logs: payLogs2[0].c })
    );

    // ---------- 支付回调：金额不一致 ----------
    const orderB = await createOrder(tokens.cust, TAG + '金额不符订单B');
    const [orderBRow] = await conn.query('SELECT total_cents FROM orders WHERE id = ?', [orderB]);
    await request(PAY_BASE, 'POST', '/api/orders/' + orderB + '/pay', {}, tokens.cust);

    const notifyBadAmount = buildNotify({
      out_trade_no: 'MO' + orderB + '-1',
      transaction_id: '4200000000002',
      trade_state: 'SUCCESS',
      amount: { total: Number(orderBRow[0].total_cents) + 1, payer_total: Number(orderBRow[0].total_cents) + 1 }
    });

    res = await request(PAY_BASE, 'POST', '/api/wechat/notify/pay', notifyBadAmount.raw, null, notifyBadAmount.headers);
    const [orderBAfter] = await conn.query('SELECT status FROM orders WHERE id = ?', [orderB]);

    record(
      'W25 回调金额与订单快照不一致时拒绝入账（返回 FAIL，订单仍待支付）',
      res.status === 400 && res.body.code === 'FAIL' && orderBAfter[0].status === 'pending_payment',
      JSON.stringify({ status: res.status, order: orderBAfter[0].status })
    );

    // ---------- 支付回调：验签失败 / 时间戳过期 / 未知单号 ----------
    const notifyA2 = buildNotify({
      out_trade_no: 'MO' + orderB + '-1',
      trade_state: 'SUCCESS',
      amount: { total: Number(orderBRow[0].total_cents) }
    });

    res = await request(PAY_BASE, 'POST', '/api/wechat/notify/pay', notifyA2.raw, null, Object.assign({}, notifyA2.headers, {
      'wechatpay-signature': Buffer.from('badsignature').toString('base64')
    }));
    record('W26 验签失败返回 401，不入账', res.status === 401 && res.body.code === 'FAIL', JSON.stringify(res.body));

    const notifyExpired = buildNotify({
      out_trade_no: 'MO' + orderB + '-1',
      trade_state: 'SUCCESS',
      amount: { total: Number(orderBRow[0].total_cents) }
    }, { timestampOffset: -3600 });

    res = await request(PAY_BASE, 'POST', '/api/wechat/notify/pay', notifyExpired.raw, null, notifyExpired.headers);
    record('W27 时间戳超过 5 分钟容差的回调被拒绝（401，防重放）', res.status === 401, JSON.stringify(res.body));

    const notifyUnknown = buildNotify({
      out_trade_no: 'MO999999999-1',
      trade_state: 'SUCCESS',
      amount: { total: 100 }
    });

    res = await request(PAY_BASE, 'POST', '/api/wechat/notify/pay', notifyUnknown.raw, null, notifyUnknown.headers);
    record('W28 未知 out_trade_no 的回调被拒绝（400）', res.status === 400, JSON.stringify(res.body));

    const notifyNotSuccess = buildNotify({
      out_trade_no: 'MO' + orderB + '-1',
      trade_state: 'NOTPAY'
    }, { eventType: 'TRANSACTION.CLOSED' });

    res = await request(PAY_BASE, 'POST', '/api/wechat/notify/pay', notifyNotSuccess.raw, null, notifyNotSuccess.headers);
    record('W29 非 SUCCESS 状态的通知直接确认收到但不改订单', res.status === 200, JSON.stringify(res.body));

    // ---------- 退款：拒绝订单触发微信退款 ----------
    res = await request(PAY_BASE, 'POST', '/api/merchant/orders/' + orderA + '/reject', { reason: TAG + '测试退款' }, tokens.merchant);
    record('W30 商家拒单成功并生成退款记录', res.status === 200, JSON.stringify(res.body).slice(0, 160));

    const [refundRows] = await conn.query(
      'SELECT id, refund_no, amount_cents, channel, status FROM refund_requests WHERE order_id = ?',
      [orderA]
    );
    const refund = refundRows[0] || {};

    record(
      'W31 开启微信支付后退款渠道为 wechat，状态从 pending 起步',
      refund.channel === 'wechat' && refund.status === 'pending',
      JSON.stringify({ channel: refund.channel, status: refund.status })
    );

    record(
      'W32 退款请求已发到微信（out_refund_no = 退款单号，金额 = 订单实付）',
      mockState.refundCalls.length >= 1 &&
        mockState.refundCalls[mockState.refundCalls.length - 1].out_refund_no === refund.refund_no &&
        Number(mockState.refundCalls[mockState.refundCalls.length - 1].amount.refund) === Number(refund.amount_cents),
      JSON.stringify(mockState.refundCalls[mockState.refundCalls.length - 1] || null).slice(0, 200)
    );

    // ---------- 退款回调：成功 ----------
    const refundNotify = buildNotify({
      out_refund_no: refund.refund_no,
      refund_id: '5030000001',
      refund_status: 'SUCCESS',
      amount: { refund: Number(refund.amount_cents), total: Number(refund.amount_cents), payer_total: Number(refund.amount_cents) }
    }, { eventType: 'REFUND.SUCCESS' });

    res = await request(PAY_BASE, 'POST', '/api/wechat/notify/refund', refundNotify.raw, null, refundNotify.headers);
    const [refundAfter] = await conn.query(
      'SELECT status, channel, reversal_customer_cents, reversal_merchant_income_cents, rider_fee_incurred FROM refund_requests WHERE id = ?',
      [refund.id]
    );

    record(
      'W33 退款回调验签解密后把记录推进到 success',
      res.status === 200 && res.body.code === 'SUCCESS' && refundAfter[0].status === 'success',
      JSON.stringify({ status: res.status, refund: refundAfter[0].status })
    );

    record(
      'W34 反向账务保持既有口径（顾客应退=实付，骑手费未发生）',
      Number(refundAfter[0].reversal_customer_cents) === Number(refund.amount_cents) &&
        Number(refundAfter[0].rider_fee_incurred) === 0,
      JSON.stringify(refundAfter[0])
    );

    res = await request(PAY_BASE, 'POST', '/api/wechat/notify/refund', refundNotify.raw, null, refundNotify.headers);
    const [refundCount] = await conn.query('SELECT COUNT(*) AS c FROM refund_requests WHERE order_id = ?', [orderA]);
    record(
      'W35 重复退款回调幂等（仍 SUCCESS，退款记录仍只有一条）',
      res.status === 200 && Number(refundCount[0].c) === 1,
      JSON.stringify({ status: res.status, rows: refundCount[0].c })
    );

    const [orderAAfter] = await conn.query('SELECT status FROM orders WHERE id = ?', [orderA]);
    record('W36 退款回调没有把订单状态改回去', orderAAfter[0].status === 'cancelled', orderAAfter[0].status);

    // 退款文案不得宣称「到账/微信退款成功」
    res = await request(PAY_BASE, 'GET', '/api/orders/' + orderA, undefined, tokens.cust);
    const refundView = (res.body && res.body.data && res.body.data.refund) || {};
    const refundText = JSON.stringify(refundView);

    record(
      'W37 微信渠道退款文案不出现「已到账 / 微信退款成功」',
      refundText.indexOf('到账') === -1 && refundText.indexOf('微信退款成功') === -1 && refundText.indexOf('微信支付退款') >= 0,
      JSON.stringify({ status_text: refundView.status_text, channel_text: refundView.channel_text })
    );

    // ---------- 退款回调：异常 → failed ----------
    const orderC = await createOrder(tokens.cust, TAG + '退款失败订单C');
    await request(PAY_BASE, 'POST', '/api/orders/' + orderC + '/pay', {}, tokens.cust);
    const [orderCRow] = await conn.query('SELECT total_cents FROM orders WHERE id = ?', [orderC]);
    const notifyC = buildNotify({
      out_trade_no: 'MO' + orderC + '-1',
      transaction_id: '4200000000003',
      trade_state: 'SUCCESS',
      amount: { total: Number(orderCRow[0].total_cents) }
    });
    await request(PAY_BASE, 'POST', '/api/wechat/notify/pay', notifyC.raw, null, notifyC.headers);

    await request(PAY_BASE, 'POST', '/api/merchant/orders/' + orderC + '/reject', { reason: TAG + '测试退款失败' }, tokens.merchant);
    const [refundC] = await conn.query(
      'SELECT id, refund_no, amount_cents FROM refund_requests WHERE order_id = ?',
      [orderC]
    );

    const refundAbnormal = buildNotify({
      out_refund_no: refundC[0].refund_no,
      refund_status: 'ABNORMAL',
      amount: { refund: Number(refundC[0].amount_cents), total: Number(refundC[0].amount_cents) }
    }, { eventType: 'REFUND.ABNORMAL' });

    res = await request(PAY_BASE, 'POST', '/api/wechat/notify/refund', refundAbnormal.raw, null, refundAbnormal.headers);
    const [refundCAfter] = await conn.query('SELECT status, fail_reason FROM refund_requests WHERE id = ?', [refundC[0].id]);

    record(
      'W38 退款异常通知把记录推进到 failed 并记录原因',
      res.status === 200 && refundCAfter[0].status === 'failed' && String(refundCAfter[0].fail_reason).length > 0,
      JSON.stringify(refundCAfter[0])
    );

    // 退款回调验签失败
    const refundBadSign = buildNotify({ out_refund_no: refundC[0].refund_no, refund_status: 'SUCCESS' }, {
      signature: Buffer.from('bad').toString('base64')
    });
    res = await request(PAY_BASE, 'POST', '/api/wechat/notify/refund', refundBadSign.raw, null, refundBadSign.headers);
    record('W39 退款回调验签失败返回 401', res.status === 401, JSON.stringify(res.body));

    // ---------- 未开启微信支付时保持现状（默认服务） ----------
    res = await request(LIVE_BASE, 'GET', '/api/app/config');
    record(
      'W40 默认配置下 payment_mode=dev_mock（不改变现状）',
      res.status === 200 && res.body.data.payment_mode === 'dev_mock' && res.body.data.wechat_pay_enabled === false,
      JSON.stringify(res.body.data)
    );

    const liveToken = await login(LIVE_BASE, 'cust01', 'cust123456');
    const liveOrder = await request(
      LIVE_BASE,
      'POST',
      '/api/orders',
      {
        shop_id: 1,
        receiver_name: TAG + '模拟订单',
        receiver_phone: '13000009999',
        delivery_address: TAG + '地址',
        remark: TAG + '模拟',
        items: [{ product_id: 1, quantity: 1 }]
      },
      liveToken
    );
    const liveOrderId = liveOrder.body && liveOrder.body.data ? liveOrder.body.data.id : 0;
    if (liveOrderId) createdOrderIds.push(liveOrderId);

    res = await request(LIVE_BASE, 'POST', '/api/orders/' + liveOrderId + '/pay', {}, liveToken);
    record(
      'W41 未开启微信支付时 /api/orders/:id/pay 仍走开发模拟（返回 simulated=true）',
      res.status === 200 && res.body.data.simulated === true && res.body.data.mode === 'dev_mock',
      JSON.stringify(res.body.data)
    );

    // ================= 支付超时竞态（第 27 轮修复项 2） =================
    // ① 下单时必须显式给 time_expire，且早于本地超时（提前 60 秒）
    const orderT = await createOrder(tokens.cust, TAG + '超时竞态订单T');
    await request(PAY_BASE, 'POST', '/api/orders/' + orderT + '/pay', {}, tokens.cust);

    const lastPrepay = mockState.prepayCalls[mockState.prepayCalls.length - 1] || {};
    const [orderTRow] = await conn.query(
      'SELECT total_cents, TIMESTAMPDIFF(SECOND, NOW(), payment_expire_at) AS left_seconds FROM orders WHERE id = ?',
      [orderT]
    );

    record(
      'W43 下单请求显式带 time_expire（早于本地超时约 60 秒）',
      Boolean(lastPrepay.time_expire) &&
        Math.abs(orderTRow[0].left_seconds - 60 - Number((new Date(lastPrepay.time_expire) - Date.now()) / 1000)) < 120,
      JSON.stringify({ time_expire: lastPrepay.time_expire, left: orderTRow[0].left_seconds })
    );

    // ② 模拟「本地已超时取消、微信仍通知支付成功」
    //    直接把订单改成 cancelled + payment_timeout（等价于定时任务刚跑过）
    await conn.query(
      "UPDATE orders SET status = 'cancelled', cancel_reason = 'payment_timeout', cancelled_at = NOW() WHERE id = ?",
      [orderT]
    );

    const notifyT = buildNotify({
      out_trade_no: 'MO' + orderT + '-1',
      transaction_id: '4200000000009',
      trade_state: 'SUCCESS',
      amount: { total: Number(orderTRow[0].total_cents) }
    });

    res = await request(PAY_BASE, 'POST', '/api/wechat/notify/pay', notifyT.raw, null, notifyT.headers);

    const [attemptT] = await conn.query('SELECT status, transaction_id FROM payment_attempts WHERE out_trade_no = ?', [
      'MO' + orderT + '-1'
    ]);
    const [orderTAfter] = await conn.query('SELECT status, cancel_reason FROM orders WHERE id = ?', [orderT]);
    const [refundT] = await conn.query(
      'SELECT id, refund_no, amount_cents, channel, status, reason FROM refund_requests WHERE order_id = ?',
      [orderT]
    );

    record(
      'W44 超时取消后支付成功：回调仍返回 SUCCESS（停止微信重试）',
      res.status === 200 && res.body.code === 'SUCCESS',
      JSON.stringify(res.body)
    );

    record(
      'W45 支付尝试被标记为 paid_after_cancel',
      attemptT[0] && attemptT[0].status === 'paid_after_cancel',
      JSON.stringify(attemptT[0] || null)
    );

    record(
      'W46 订单状态保持已取消（绝不被改回已支付）',
      orderTAfter[0].status === 'cancelled' && orderTAfter[0].cancel_reason === 'payment_timeout',
      JSON.stringify(orderTAfter[0])
    );

    record(
      'W47 自动生成一笔微信渠道全额退款，金额等于订单实付',
      refundT.length === 1 &&
        refundT[0].channel === 'wechat' &&
        Number(refundT[0].amount_cents) === Number(orderTRow[0].total_cents) &&
        refundT[0].status === 'pending',
      JSON.stringify(refundT[0] || null)
    );

    const autoRefundCall = mockState.refundCalls.find((call) => refundT[0] && call.out_refund_no === refundT[0].refund_no);
    record(
      'W48 这笔自动退款也真的提交给了微信（out_refund_no 一致）',
      Boolean(autoRefundCall),
      JSON.stringify(autoRefundCall && autoRefundCall.out_refund_no)
    );

    // 重复通知：不重复退款、不改状态
    res = await request(PAY_BASE, 'POST', '/api/wechat/notify/pay', notifyT.raw, null, notifyT.headers);
    const [refundT2] = await conn.query('SELECT COUNT(*) AS c FROM refund_requests WHERE order_id = ?', [orderT]);

    record(
      'W49 同一笔的重复通知幂等（仍 SUCCESS，退款记录仍 1 条）',
      res.status === 200 && Number(refundT2[0].c) === 1,
      JSON.stringify({ status: res.status, rows: refundT2[0].c })
    );

    // 还原 cust01 的 openid
    if (!originalOpenid) {
      await conn.query('UPDATE users SET wechat_openid = NULL WHERE id = ?', [custId]);
    }
  } finally {
    // ---------- fail fast：配置缺失必须启动失败 ----------
    const badApp = spawn('node', ['index.js'], {
      cwd: path.join(__dirname, '..'),
      env: Object.assign({}, process.env, {
        PORT: '3019',
        NODE_ENV: 'development',
        ENABLE_DEV_PAYMENT: 'false',
        WECHAT_PAY_ENABLED: 'true',
        // 只给一半配置：私钥路径故意指向不存在的文件
        WECHAT_MCHID: '1900000001',
        WECHAT_APPID: 'wxtestappid123456',
        WECHAT_APIV3_KEY: APIV3_KEY,
        WECHAT_SERIAL_NO: 'TESTSERIAL0001',
        WECHAT_PRIVATE_KEY_PATH: path.join(CERT_DIR, 'not-exist.pem'),
        WECHAT_PLATFORM_CERT_PATH: path.join(CERT_DIR, 'platform_public.pem'),
        WECHAT_NOTIFY_URL: 'https://example.test/api/wechat/notify/pay',
        WECHAT_REFUND_NOTIFY_URL: 'https://example.test/api/wechat/notify/refund'
      }),
      stdio: ['ignore', 'pipe', 'pipe']
    });

    let badOut = '';
    badApp.stdout.on('data', (c) => {
      badOut += c;
    });
    badApp.stderr.on('data', (c) => {
      badOut += c;
    });

    const exitCode = await new Promise((resolve) => {
      const timer = setTimeout(() => resolve('timeout'), 15000);
      badApp.on('exit', (code) => {
        clearTimeout(timer);
        resolve(code);
      });
    });

    record(
      'W42 开启微信支付但私钥文件读不到时启动直接失败（不降级为模拟支付）',
      exitCode === 1 && badOut.indexOf('WECHAT_PRIVATE_KEY_PATH(文件不可读)') >= 0,
      'exit=' + exitCode + ' out=' + badOut.slice(0, 200)
    );

    // ---------- 清理 ----------
    mockServer.close();
    app.child.kill('SIGKILL');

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

    const [leftOrders] = await conn.query('SELECT COUNT(*) AS c FROM orders WHERE receiver_name LIKE ?', [TAG + '%']);
    record('Z1 测试订单已清理', Number(leftOrders[0].c) === 0, 'rows=' + leftOrders[0].c);

    const [leftAttempts] = await conn.query(
      'SELECT COUNT(*) AS c FROM payment_attempts p LEFT JOIN orders o ON o.id = p.order_id WHERE o.id IS NULL'
    );
    record('Z2 没有残留的支付尝试记录（无孤立行）', Number(leftAttempts[0].c) === 0, 'rows=' + leftAttempts[0].c);

    await conn.end();
    finish();
  }
}

function finish() {
  const failed = results.filter((item) => !item.ok).length;
  fs.writeFileSync(
    path.join(__dirname, 'result-pay-wechat.json'),
    JSON.stringify({ total: results.length, failed, results }, null, 2),
    'utf8'
  );
  console.log('---- summary: total=' + results.length + ' failed=' + failed);
  process.exit(failed === 0 ? 0 : 1);
}

main().catch((error) => {
  console.error('SCRIPT ERROR', error && error.stack);
  fs.writeFileSync(
    path.join(__dirname, 'result-pay-wechat.json'),
    JSON.stringify({ error: String(error && error.message), results }, null, 2),
    'utf8'
  );
  process.exit(1);
});
