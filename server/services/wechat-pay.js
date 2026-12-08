// 微信支付 v3 接入：JSAPI 下单、请求签名、回调验签与解密、退款申请、退款回调。
//
// 设计约束（改之前先读 README 第二十四章）：
//   1. 默认关闭（WECHAT_PAY_ENABLED=false）。关闭时本模块的所有函数都不会被调用，
//      系统行为与接入前完全一致（开发模拟支付）。打开后配置缺失会由 config.js 直接退出。
//   2. 只做「一个商户号收单」：不做分账、不做平台收付通、不做二级商户。
//   3. 不改变现有状态轴：支付成功仍然只把订单从 pending_payment 推到 paid_pending_accept；
//      退款仍然从 pending 起步，回调只会把它推进到 success / failed。
//   4. 私钥、APIv3 密钥、AppSecret、完整 token 一律不打印、不返回、不写日志。
//      本文件里所有日志只输出「哪个环节失败了」，不输出任何报文原文。
//   5. 金额单位是「分」，与 orders.total_cents 一致；微信接口用整数分。
//
// 签名算法（官方向量格式）：WECHATPAY2-SHA256-RSA2048
//   待签串 = HTTP方法 + "\n" + URL路径(含 query) + "\n" + 时间戳 + "\n" + 随机串 + "\n" + 请求体 + "\n"
// 回调解密：AEAD_AES_256_GCM，密钥为 APIv3 密钥，明文里带 associated_data / nonce / ciphertext。

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const http = require('http');
const https = require('https');
const { URL } = require('url');

const config = require('../config');

const SIGN_ALGORITHM = 'WECHATPAY2-SHA256-RSA2048';

const NOTIFY_NONCE_HEADER = 'wechatpay-nonce';
const NOTIFY_TIMESTAMP_HEADER = 'wechatpay-timestamp';
const NOTIFY_SIGNATURE_HEADER = 'wechatpay-signature';
const NOTIFY_SERIAL_HEADER = 'wechatpay-serial';

const PAY_API_PATH = '/v3/pay/transactions/jsapi';
const REFUND_API_PATH = '/v3/refund/domestic/refunds';

// 支付过期时间（微信侧）：与本地 15 分钟超时保持一致
const PAYMENT_EXPIRES_SECONDS = 900;

function isEnabled() {
  return Boolean(config.WECHAT_PAY_ENABLED);
}

function resolvePath(filePath) {
  if (!filePath) return '';
  return path.isAbsolute(filePath) ? filePath : path.join(__dirname, '..', filePath);
}

// ---------- 密钥与证书（每次读文件，便于换证书后重启即生效；不在模块顶层抛错） ----------
function readPrivateKey() {
  return fs.readFileSync(resolvePath(config.WECHAT_PRIVATE_KEY_PATH), 'utf8');
}

function readPlatformPublicKey() {
  const pem = fs.readFileSync(resolvePath(config.WECHAT_PLATFORM_CERT_PATH), 'utf8');

  // 兼容两种文件形态：
  //   1) 微信下发的平台证书（X.509）—— 生产就是这种
  //   2) 纯公钥 PEM（-----BEGIN PUBLIC KEY-----）—— 自动化测试用 node 生成密钥对时用这种，
  //      不必依赖 openssl 造自签证书
  if (pem.indexOf('BEGIN CERTIFICATE') >= 0) {
    return new crypto.X509Certificate(pem).publicKey;
  }

  return pem;
}

// 本地已加载的平台证书序列号（十六进制大写）。用于「验签失败」时和微信发来的序列号对照，
// 从而判断是不是证书该轮换了（第 27 轮修复项 9）。
function getLocalPlatformSerial() {
  try {
    const pem = fs.readFileSync(resolvePath(config.WECHAT_PLATFORM_CERT_PATH), 'utf8');

    if (pem.indexOf('BEGIN CERTIFICATE') >= 0) {
      return String(new crypto.X509Certificate(pem).serialNumber || '').toUpperCase() || 'unknown';
    }

    return 'PUBLIC_KEY_PEM';
  } catch (error) {
    return 'UNREADABLE';
  }
}

function buildNonce() {
  return crypto.randomBytes(16).toString('hex');
}

function buildTimestamp() {
  return String(Math.floor(Date.now() / 1000));
}

// 待签名字符串（与微信文档格式严格一致，换行数量错一个字节就验签失败）
function buildSignatureMessage(method, urlPath, timestamp, nonce, body) {
  return method.toUpperCase() + '\n' + urlPath + '\n' + timestamp + '\n' + nonce + '\n' + (body || '') + '\n';
}

// 用商户私钥签名，返回 Authorization 头
function buildAuthorization(options) {
  const opts = options || {};
  const method = opts.method || 'GET';
  const urlPath = opts.urlPath || PAY_API_PATH;
  const body = opts.body || '';
  const timestamp = opts.timestamp || buildTimestamp();
  const nonce = opts.nonce || buildNonce();

  const message = buildSignatureMessage(method, urlPath, timestamp, nonce, body);
  const signature = crypto.createSign('RSA-SHA256').update(message).sign(readPrivateKey(), 'base64');

  return {
    authorization:
      SIGN_ALGORITHM +
      ' mchid="' + config.WECHAT_MCHID + '",' +
      'nonce_str="' + nonce + '",' +
      'timestamp="' + timestamp + '",' +
      'serial_no="' + config.WECHAT_SERIAL_NO + '",' +
      'signature="' + signature + '"',
    timestamp,
    nonce,
    message,
    signature
  };
}

// 用「给定的私钥/公钥」做签名与验签 —— 仅供自动化测试做往返校验，生产路径用上面的函数
function signWithPrivateKey(privateKeyPem, message) {
  return crypto.createSign('RSA-SHA256').update(message).sign(privateKeyPem, 'base64');
}

function verifyWithPublicKey(publicKeyPem, message, signatureBase64) {
  try {
    return crypto.createVerify('RSA-SHA256').update(message).verify(publicKeyPem, signatureBase64 || '', 'base64');
  } catch (error) {
    return false;
  }
}

// ---------- 回调验签 ----------
// 微信回调头：Wechatpay-Timestamp / Wechatpay-Nonce / Wechatpay-Signature / Wechatpay-Serial
// 待验串 = 时间戳 + "\n" + 随机串 + "\n" + 报文体 + "\n"
function buildNotifySignatureMessage(timestamp, nonce, rawBody) {
  return String(timestamp) + '\n' + String(nonce) + '\n' + (rawBody || '') + '\n';
}

function verifyNotifySignature(headers, rawBody, options) {
  const opts = options || {};
  const lower = {};

  Object.keys(headers || {}).forEach((key) => {
    lower[key.toLowerCase()] = headers[key];
  });

  const timestamp = lower[NOTIFY_TIMESTAMP_HEADER];
  const nonce = lower[NOTIFY_NONCE_HEADER];
  const signature = lower[NOTIFY_SIGNATURE_HEADER];

  const receivedSerial = String(lower[NOTIFY_SERIAL_HEADER] || '');
  const localSerial = getLocalPlatformSerial();

  if (!timestamp || !nonce || !signature) {
    return { ok: false, reason: 'MISSING_HEADER', receivedSerial, localSerial };
  }

  // 时间戳容差（默认 5 分钟）防重放
  const skew = Math.abs(Math.floor(Date.now() / 1000) - Number(timestamp));

  if (!Number.isFinite(skew) || skew > (opts.toleranceSeconds || 300)) {
    return { ok: false, reason: 'TIMESTAMP_EXPIRED', receivedSerial, localSerial };
  }

  const message = buildNotifySignatureMessage(timestamp, nonce, rawBody);

  let verified = false;

  try {
    const publicKey = opts.publicKeyPem || readPlatformPublicKey();
    verified = verifyWithPublicKey(publicKey, message, signature);
  } catch (error) {
    // 证书读不到/解析失败也按验签失败处理，绝不放行
    return { ok: false, reason: 'VERIFY_ERROR', receivedSerial, localSerial };
  }

  return verified
    ? { ok: true, receivedSerial, localSerial }
    : { ok: false, reason: 'BAD_SIGNATURE', receivedSerial, localSerial };
}

// ---------- 回调解密：AEAD_AES_256_GCM ----------
function decryptResource(resource, apiV3Key) {
  const target = resource || {};
  const key = apiV3Key || config.WECHAT_APIV3_KEY;

  if (!target.ciphertext || !target.nonce) {
    throw new Error('解密失败：回调报文缺少 ciphertext / nonce');
  }

  if (!key || key.length !== 32) {
    throw new Error('解密失败：APIv3 密钥缺失或长度不是 32 个字符');
  }

  const decipher = crypto.createDecipheriv('aes-256-gcm', Buffer.from(key, 'utf8'), Buffer.from(target.nonce, 'utf8'));
  const associatedData = target.associated_data === undefined || target.associated_data === null
    ? ''
    : String(target.associated_data);

  if (associatedData !== '') {
    decipher.setAAD(Buffer.from(associatedData, 'utf8'));
  }

  const rawCipher = Buffer.from(String(target.ciphertext), 'base64');
  let cipherBytes = rawCipher;

  if (target.auth_tag) {
    decipher.setAuthTag(Buffer.from(String(target.auth_tag), 'base64'));
  } else {
    // 微信支付 v3 真实回调没有单独的 auth_tag 字段：16 字节 GCM 认证标签拼在 ciphertext 末尾
    if (rawCipher.length < 16) {
      throw new Error('解密失败：ciphertext 长度不足');
    }
    cipherBytes = rawCipher.subarray(0, rawCipher.length - 16);
    decipher.setAuthTag(rawCipher.subarray(rawCipher.length - 16));
  }

  const plain = Buffer.concat([
    decipher.update(cipherBytes),
    decipher.final()
  ]).toString('utf8');

  return JSON.parse(plain);
}

// 供测试构造回调密文用：与 decryptResource 完全对称
function encryptResource(plainObject, apiV3Key, options) {
  const opts = options || {};
  const key = apiV3Key || config.WECHAT_APIV3_KEY;
  const nonce = opts.nonce || crypto.randomBytes(6).toString('hex');
  const associatedData = opts.associatedData === undefined ? 'transaction' : opts.associatedData;

  const cipher = crypto.createCipheriv('aes-256-gcm', Buffer.from(key, 'utf8'), Buffer.from(nonce, 'utf8'));

  if (associatedData !== '') {
    cipher.setAAD(Buffer.from(associatedData, 'utf8'));
  }

  const ciphertext = Buffer.concat([
    cipher.update(JSON.stringify(plainObject), 'utf8'),
    cipher.final()
  ]).toString('base64');

  return {
    algorithm: 'AEAD_AES_256_GCM',
    ciphertext,
    associated_data: associatedData,
    nonce,
    auth_tag: cipher.getAuthTag().toString('base64')
  };
}

// ---------- HTTP ----------
function requestRaw(method, urlPath, bodyObject, options) {
  const opts = options || {};
  const body = bodyObject === undefined || bodyObject === null ? '' : JSON.stringify(bodyObject);
  const auth = buildAuthorization({ method, urlPath, body });
  const base = opts.baseUrl || config.WECHAT_PAY_BASE_URL;
  const url = new URL(base.replace(/\/$/, '') + urlPath);
  const transport = url.protocol === 'http:' ? http : https;

  return new Promise((resolve, reject) => {
    const req = transport.request(
      {
        protocol: url.protocol,
        hostname: url.hostname,
        port: url.port || (url.protocol === 'http:' ? 80 : 443),
        path: url.pathname + (url.search || ''),
        method,
        timeout: opts.timeoutMs || config.WECHAT_PAY_TIMEOUT_MS,
        headers: {
          Authorization: auth.authorization,
          Accept: 'application/json',
          'Content-Type': 'application/json',
          'User-Agent': 'multi-shop/1.0',
          'Content-Length': Buffer.byteLength(body)
        }
      },
      (res) => {
        let text = '';

        res.on('data', (chunk) => {
          text += chunk;
        });

        res.on('end', () => {
          let json = null;

          try {
            json = text ? JSON.parse(text) : null;
          } catch (error) {
            json = null;
          }

          resolve({ status: res.statusCode, body: json, raw: text });
        });
      }
    );

    req.on('timeout', () => {
      req.destroy(new Error('WECHAT_PAY_TIMEOUT'));
    });
    req.on('error', (error) => reject(error));

    if (body) req.write(body);
    req.end();
  });
}

// ---------- JSAPI 下单 ----------
async function jsapiPrepay(params) {
  const p = params || {};

  const payload = {
    appid: config.WECHAT_APPID,
    mchid: config.WECHAT_MCHID,
    description: String(p.description || '外卖订单').slice(0, 127),
    out_trade_no: p.outTradeNo,
    notify_url: config.WECHAT_NOTIFY_URL,
    time_expire: p.timeExpire || undefined,
    amount: { total: Number(p.amountCents), currency: 'CNY' },
    payer: { openid: p.openid }
  };

  if (!payload.time_expire) delete payload.time_expire;

  const res = await requestRaw('POST', PAY_API_PATH, payload, params && params.options);

  if (res.status !== 200 || !res.body || !res.body.prepay_id) {
    // 只报状态码与微信错误码，不打印报文
    const err = new Error('微信下单失败');
    err.httpStatus = 502;
    err.errorCode = (res.body && (res.body.code || res.body.error_code)) || 'WECHAT_PREPAY_FAILED';
    throw err;
  }

  return { prepayId: res.body.prepay_id, raw: res.body };
}

// 调起支付所需的 5 个参数（signType 固定 RSA）
function buildPayParams(prepayId, options) {
  const opts = options || {};
  const appId = config.WECHAT_APPID;
  const timeStamp = opts.timestamp || buildTimestamp();
  const nonceStr = opts.nonce || buildNonce();
  const packageValue = 'prepay_id=' + prepayId;
  const message = appId + '\n' + timeStamp + '\n' + nonceStr + '\n' + packageValue + '\n';
  const paySign = crypto.createSign('RSA-SHA256').update(message).sign(readPrivateKey(), 'base64');

  return {
    timeStamp,
    nonceStr,
    package: packageValue,
    signType: 'RSA',
    paySign
  };
}

// ---------- 退款申请 ----------
async function createRefund(params) {
  const p = params || {};

  const payload = {
    out_trade_no: p.outTradeNo || undefined,
    transaction_id: p.transactionId || undefined,
    out_refund_no: p.outRefundNo,
    reason: p.reason ? String(p.reason).slice(0, 80) : undefined,
    notify_url: p.notifyUrl || config.WECHAT_REFUND_NOTIFY_URL,
    // 第一版只做全额退款：与 refund_requests 的 amount_cents 一致
    amount: {
      refund: Number(p.amountCents),
      total: Number(p.totalCents),
      currency: 'CNY'
    }
  };

  if (!payload.out_trade_no) delete payload.out_trade_no;
  if (!payload.transaction_id) delete payload.transaction_id;
  if (!payload.reason) delete payload.reason;

  const res = await requestRaw('POST', REFUND_API_PATH, payload, params && params.options);

  if (res.status !== 200 || !res.body || !res.body.refund_id) {
    const err = new Error('微信退款申请失败');
    err.httpStatus = 502;
    err.errorCode = (res.body && (res.body.code || res.body.error_code)) || 'WECHAT_REFUND_FAILED';
    throw err;
  }

  return {
    refundId: res.body.refund_id,
    status: res.body.status,
    raw: res.body
  };
}

// ---------- out_trade_no 规则 ----------
// 订单ID + 支付尝试序号：MO + orderId + '-' + seq（固定前缀便于排查，seq 支持重复发起支付）
function buildOutTradeNo(orderId, attemptSeq) {
  const seq = Number(attemptSeq) > 0 ? Number(attemptSeq) : 1;
  return 'MO' + String(orderId) + '-' + String(seq);
}

function parseOrderIdFromOutTradeNo(outTradeNo) {
  const matched = /^MO(\d+)-(\d+)$/.exec(String(outTradeNo || ''));

  if (!matched) {
    return { orderId: 0, seq: 0 };
  }

  return { orderId: Number(matched[1]), seq: Number(matched[2]) };
}

// 支付过期时间（RFC3339，北京时间），微信要求不能超过商户侧限制
function buildTimeExpire(seconds) {
  const total = Number(seconds) > 0 ? Number(seconds) : PAYMENT_EXPIRES_SECONDS;
  // 统一按 Asia/Shanghai（UTC+8）换算，避免部署在 UTC 服务器时拼出滞后 8 小时的时间
  const expire = new Date(Date.now() + total * 1000 + 8 * 60 * 60 * 1000);
  const pad = (n) => String(n).padStart(2, '0');

  return (
    expire.getUTCFullYear() +
    '-' + pad(expire.getUTCMonth() + 1) +
    '-' + pad(expire.getUTCDate()) +
    'T' + pad(expire.getUTCHours()) +
    ':' + pad(expire.getUTCMinutes()) +
    ':' + pad(expire.getUTCSeconds()) +
    '+08:00'
  );
}

module.exports = {
  SIGN_ALGORITHM,
  PAY_API_PATH,
  REFUND_API_PATH,
  PAYMENT_EXPIRES_SECONDS,
  isEnabled,
  buildNonce,
  buildTimestamp,
  buildSignatureMessage,
  buildAuthorization,
  signWithPrivateKey,
  verifyWithPublicKey,
  buildNotifySignatureMessage,
  verifyNotifySignature,
  getLocalPlatformSerial,
  decryptResource,
  encryptResource,
  jsapiPrepay,
  buildPayParams,
  createRefund,
  buildOutTradeNo,
  parseOrderIdFromOutTradeNo,
  buildTimeExpire
};
