// 统一运行配置：所有连接信息只从环境变量读取，不再硬编码在源码里。
//
// 读取顺序：server/.env -> 进程环境变量（真实环境变量优先，便于 CI / 临时覆盖）。
// 缺关键项时直接终止启动并只打印字段名，绝不打印任何值，避免密码进日志。

const fs = require('fs');
const path = require('path');
const dotenv = require('dotenv');

const ENV_FILE = path.join(__dirname, '.env');

// 显式指定 .env 路径：从任何工作目录启动都能读到，不依赖 cwd
if (fs.existsSync(ENV_FILE)) {
  dotenv.config({ path: ENV_FILE, quiet: true });
}

function readEnv(name) {
  const value = process.env[name];
  return typeof value === 'string' ? value.trim() : '';
}

const DB_HOST = readEnv('DB_HOST') || 'localhost';
const DB_PORT = Number(readEnv('DB_PORT') || '3306');
const DB_USER = readEnv('DB_USER');
// 密码可能是空字符串以外的任意内容，这里只判断「有没有设置」
const DB_PASSWORD = readEnv('DB_PASSWORD');
const DB_NAME = readEnv('DB_NAME');
const PORT = Number(readEnv('PORT') || '3000');

// ---------- 运行环境 ----------
const NODE_ENV = readEnv('NODE_ENV') || 'development';
const IS_PRODUCTION = NODE_ENV === 'production';

function readFlag(name, defaultValue) {
  const raw = readEnv(name);

  if (raw === '') {
    return defaultValue;
  }

  return ['1', 'true', 'yes', 'on'].includes(raw.toLowerCase());
}

// ---------- 开发测试功能开关 ----------
// 模拟支付、开发用户列表这类只供本地调试的接口由此开关控制。
// 生产环境（NODE_ENV=production）即使显式打开也一律关闭，双保险。
const ENABLE_DEV_PAYMENT = !IS_PRODUCTION && readFlag('ENABLE_DEV_PAYMENT', false);

// ---------- 微信小程序登录 ----------
// AppID / AppSecret 只从环境变量读，绝不写进源码、README、日志或 Git。
// 两项缺任意一项就认为「微信登录未启用」：接口返回 503 中文提示，
// 而不是启动失败——账号密码登录是主路径，不能被微信配置卡住。
const WECHAT_APP_ID = readEnv('WECHAT_APP_ID');
const WECHAT_APP_SECRET = readEnv('WECHAT_APP_SECRET');
const WECHAT_ENABLED = WECHAT_APP_ID !== '' && WECHAT_APP_SECRET !== '';
// 调微信 jscode2session 的超时（毫秒），微信侧抖动时快速失败，别把请求挂死
const WECHAT_TIMEOUT_MS = Number(readEnv('WECHAT_TIMEOUT_MS') || '5000');

// ---------- 微信支付 v3 ----------
// 默认关闭：不填任何 WECHAT_PAY_* 时，系统行为与接入前完全一致（走开发模拟支付）。
// 打开后必须配齐下面全部项，缺任何一项或私钥文件读不到都会在启动阶段直接退出，
// 绝不降级回模拟支付（真金白银的路径上不允许静默降级）。
const WECHAT_PAY_ENABLED = readFlag('WECHAT_PAY_ENABLED', false);
const WECHAT_MCHID = readEnv('WECHAT_MCHID');
// 注意：这里是 WECHAT_APPID（支付用），与上面小程序登录的 WECHAT_APP_ID 是两个变量名，
// 没单独配时回落到登录用的 AppID（同一个小程序时通常相同）。
const WECHAT_APPID = readEnv('WECHAT_APPID') || WECHAT_APP_ID;
// APIv3 密钥：32 个字符，等同密码，只从环境变量读，绝不打印
const WECHAT_APIV3_KEY = readEnv('WECHAT_APIV3_KEY');
// 商户证书序列号（微信商户平台「账户中心 → API 安全」里查看）
const WECHAT_SERIAL_NO = readEnv('WECHAT_SERIAL_NO');
// 商户 API 私钥（apiclient_key.pem）与微信支付平台证书（wechatpay_*.pem）的绝对/相对路径
const WECHAT_PRIVATE_KEY_PATH = readEnv('WECHAT_PRIVATE_KEY_PATH');
const WECHAT_PLATFORM_CERT_PATH = readEnv('WECHAT_PLATFORM_CERT_PATH');
const WECHAT_NOTIFY_URL = readEnv('WECHAT_NOTIFY_URL');
const WECHAT_REFUND_NOTIFY_URL = readEnv('WECHAT_REFUND_NOTIFY_URL');
// 仅调内部联调/自动化测试用：把微信 API 指到本地 mock 服务，默认是微信官方域名
const WECHAT_PAY_BASE_URL = readEnv('WECHAT_PAY_BASE_URL') || 'https://api.mch.weixin.qq.com';
// 调微信支付接口的超时（毫秒）
const WECHAT_PAY_TIMEOUT_MS = Number(readEnv('WECHAT_PAY_TIMEOUT_MS') || '8000');

// ---------- 商家自助入驻开关 ----------
// 默认 false：不填时小程序不显示「商家入驻」入口，进申请页显示「暂未开放申请」，
// 申请接口返回 403。需要开放时在 .env 里显式写 true。
const SHOP_SELF_APPLY_ENABLED = readFlag('SHOP_SELF_APPLY_ENABLED', false);

// ---------- 反向代理与跨域 ----------
// TRUST_PROXY=1：相信第一跳代理（本机 Nginx）传来的 X-Forwarded-For，
// 这样限流与审计日志拿到的是真实客户端 IP，而不是 127.0.0.1。
// 默认关闭 = 行为与接入前完全一致（直连部署时不需要它）。
const TRUST_PROXY = readFlag('TRUST_PROXY', false);
// CORS 白名单（逗号分隔的完整 Origin，例如 https://admin.example.com）。
// 留空时允许默认跨域（微信小程序请求不依赖浏览器 Origin 限制）；如后续接入 Web 管理端，建议配置明确白名单。
const CORS_ORIGINS = readEnv('CORS_ORIGINS')
  .split(',')
  .map((item) => item.trim())
  .filter(Boolean);

// ---------- 请求体大小上限 ----------
const JSON_BODY_LIMIT = readEnv('JSON_BODY_LIMIT') || '100kb';

// ---------- 订单支付超时 ----------
// 严格正整数解析：只接受纯数字（不接受 1.5 / 1e3 / +900 / 900s 这类写法），
// 出错时给出明确中文原因，并和数据库配置一样在启动阶段直接退出。
function readStrictPositiveInt(name, defaultValue, reasonText) {
  const raw = readEnv(name);

  if (raw === '') {
    return { value: defaultValue, problem: null };
  }

  if (!/^[1-9]\d*$/.test(raw)) {
    return { value: defaultValue, problem: name + ' 必须是大于 0 的整数（' + reasonText + '）' };
  }

  const num = Number(raw);

  if (!Number.isSafeInteger(num) || num <= 0) {
    return { value: defaultValue, problem: name + ' 超出可接受范围（' + reasonText + '）' };
  }

  return { value: num, problem: null };
}

// 未支付订单的支付超时秒数，默认 900 秒（15 分钟）
const PAYMENT_TIMEOUT_CONFIG = readStrictPositiveInt(
  'ORDER_PAYMENT_TIMEOUT_SECONDS',
  900,
  '例如 900 表示下单后 15 分钟内必须支付'
);
const ORDER_PAYMENT_TIMEOUT_SECONDS = PAYMENT_TIMEOUT_CONFIG.value;

// 过期订单扫描间隔（毫秒），默认 30000（30 秒）
// 测试时可用独立进程的环境变量缩短，不要改真实 server/.env
const EXPIRE_SCAN_CONFIG = readStrictPositiveInt(
  'ORDER_EXPIRE_SCAN_INTERVAL_MS',
  30000,
  '单位毫秒，例如 30000 表示每 30 秒扫描一次'
);
const ORDER_EXPIRE_SCAN_INTERVAL_MS = EXPIRE_SCAN_CONFIG.value;

// 过期会话令牌清理间隔（毫秒），默认 3600000（1 小时）
const TOKEN_CLEANUP_CONFIG = readStrictPositiveInt(
  'TOKEN_CLEANUP_INTERVAL_MS',
  3600000,
  '单位毫秒，例如 3600000 表示每小时清理一次已过期令牌'
);
const TOKEN_CLEANUP_INTERVAL_MS = TOKEN_CLEANUP_CONFIG.value;

// ---------- 频率限制 ----------
// 本地内存限流（单机方案，重启后计数清零）。
// 阈值集中在这里，改配置即可，不要散落到各接口里。
function readPositiveInt(name, defaultValue) {
  const raw = readEnv(name);

  if (raw === '') {
    return defaultValue;
  }

  const num = Number(raw);
  return Number.isInteger(num) && num > 0 ? num : defaultValue;
}

const RATE_LIMIT = {
  // 登录：同一 IP + 用户名的连续失败次数
  loginMaxFailures: readPositiveInt('RL_LOGIN_MAX_FAILURES', 5),
  loginWindowMs: readPositiveInt('RL_LOGIN_WINDOW_MINUTES', 10) * 60 * 1000,
  // 第 27 轮登录限流加固：
  //   同一 IP 的总失败次数（默认 30）
  loginIpMaxFailures: readPositiveInt('RL_LOGIN_IP_MAX_FAILURES', 30),
  loginIpWindowMs: readPositiveInt('RL_LOGIN_IP_WINDOW_MINUTES', 10) * 60 * 1000,
  //   同一用户名跨 IP 的总失败次数（默认 10）
  loginUserMaxFailures: readPositiveInt('RL_LOGIN_USER_MAX_FAILURES', 10),
  loginUserWindowMs: readPositiveInt('RL_LOGIN_USER_WINDOW_MINUTES', 30) * 60 * 1000,
  //   管理员 / 超管账号同一用户名的失败次数（默认 3，更严）
  loginAdminMaxFailures: readPositiveInt('RL_LOGIN_ADMIN_MAX_FAILURES', 3),
  // 注册：同一 IP
  registerMax: readPositiveInt('RL_REGISTER_MAX', 10),
  registerWindowMs: readPositiveInt('RL_REGISTER_WINDOW_MINUTES', 30) * 60 * 1000,
  // 创建订单：同一用户
  createOrderMax: readPositiveInt('RL_CREATE_ORDER_MAX', 20),
  createOrderWindowMs: readPositiveInt('RL_CREATE_ORDER_WINDOW_MINUTES', 1) * 60 * 1000,
  // 图片上传：同一商家
  uploadMax: readPositiveInt('RL_UPLOAD_MAX', 30),
  uploadWindowMs: readPositiveInt('RL_UPLOAD_WINDOW_MINUTES', 10) * 60 * 1000,
  // 骑手接单：同一骑手
  riderAcceptMax: readPositiveInt('RL_RIDER_ACCEPT_MAX', 30),
  riderAcceptWindowMs: readPositiveInt('RL_RIDER_ACCEPT_WINDOW_MINUTES', 1) * 60 * 1000,
  // 微信登录：同一 IP 的尝试次数。每次尝试都会真的去调微信接口，
  // 所以按「尝试」计数（不是只数失败），防止有人拿大量 code 刷接口。
  wechatLoginMax: readPositiveInt('RL_WECHAT_LOGIN_MAX', 20),
  wechatLoginWindowMs: readPositiveInt('RL_WECHAT_LOGIN_WINDOW_MINUTES', 10) * 60 * 1000,
  // 微信绑定：同一账号的尝试次数
  wechatBindMax: readPositiveInt('RL_WECHAT_BIND_MAX', 10),
  wechatBindWindowMs: readPositiveInt('RL_WECHAT_BIND_WINDOW_MINUTES', 10) * 60 * 1000
};

// 只收集字段名用于报错，不收集值
const problems = [];

if (DB_USER === '') problems.push('DB_USER');
if (DB_PASSWORD === '') problems.push('DB_PASSWORD');
if (DB_NAME === '') problems.push('DB_NAME');
if (!Number.isInteger(DB_PORT) || DB_PORT <= 0 || DB_PORT > 65535) problems.push('DB_PORT');
if (!Number.isInteger(PORT) || PORT <= 0 || PORT > 65535) problems.push('PORT');

if (PAYMENT_TIMEOUT_CONFIG.problem) problems.push(PAYMENT_TIMEOUT_CONFIG.problem);
if (EXPIRE_SCAN_CONFIG.problem) problems.push(EXPIRE_SCAN_CONFIG.problem);
if (TOKEN_CLEANUP_CONFIG.problem) problems.push(TOKEN_CLEANUP_CONFIG.problem);

// 微信支付开启后的强制校验：缺配置 / 私钥读不到 → 直接退出，不降级
if (WECHAT_PAY_ENABLED) {
  const payRequired = [
    ['WECHAT_MCHID', WECHAT_MCHID],
    ['WECHAT_APPID', WECHAT_APPID],
    ['WECHAT_APIV3_KEY', WECHAT_APIV3_KEY],
    ['WECHAT_SERIAL_NO', WECHAT_SERIAL_NO],
    ['WECHAT_PRIVATE_KEY_PATH', WECHAT_PRIVATE_KEY_PATH],
    ['WECHAT_PLATFORM_CERT_PATH', WECHAT_PLATFORM_CERT_PATH],
    ['WECHAT_NOTIFY_URL', WECHAT_NOTIFY_URL],
    ['WECHAT_REFUND_NOTIFY_URL', WECHAT_REFUND_NOTIFY_URL]
  ];

  payRequired.forEach(([name, value]) => {
    if (!value) problems.push(name);
  });

  // APIv3 密钥必须是 32 个字符，否则解密回调一定会失败，早点报错比线上才发现好
  if (WECHAT_APIV3_KEY && WECHAT_APIV3_KEY.length !== 32) {
    problems.push('WECHAT_APIV3_KEY(必须是 32 个字符)');
  }

  // 私钥与平台证书必须真的能读到；只报路径问题，不打印文件内容
  [
    ['WECHAT_PRIVATE_KEY_PATH', WECHAT_PRIVATE_KEY_PATH],
    ['WECHAT_PLATFORM_CERT_PATH', WECHAT_PLATFORM_CERT_PATH]
  ].forEach(([name, value]) => {
    if (!value) return;

    try {
      const resolved = path.isAbsolute(value) ? value : path.join(__dirname, value);
      fs.accessSync(resolved, fs.constants.R_OK);
    } catch (error) {
      problems.push(name + '(文件不可读)');
    }
  });

  if (!Number.isInteger(WECHAT_PAY_TIMEOUT_MS) || WECHAT_PAY_TIMEOUT_MS <= 0) {
    problems.push('WECHAT_PAY_TIMEOUT_MS');
  }
}

if (problems.length > 0) {
  console.error('[配置错误] 以下环境变量缺失或不合法：' + problems.join(', '));
  console.error('请检查 server/.env（可参考 server/.env.example），补齐后重新启动。');
  console.error('提示：本提示只显示字段名，不会显示任何密码或连接详情的具体值。');
  process.exit(1);
}

module.exports = {
  PORT,
  NODE_ENV,
  IS_PRODUCTION,
  ENABLE_DEV_PAYMENT,
  TRUST_PROXY,
  CORS_ORIGINS,
  JSON_BODY_LIMIT,
  RATE_LIMIT,
  WECHAT_APP_ID,
  // AppSecret 只给 server/wechat.js 用，别在其它地方随手引用
  WECHAT_APP_SECRET,
  WECHAT_ENABLED,
  WECHAT_TIMEOUT_MS,
  WECHAT_PAY_ENABLED,
  WECHAT_MCHID,
  WECHAT_APPID,
  WECHAT_APIV3_KEY,
  WECHAT_SERIAL_NO,
  WECHAT_PRIVATE_KEY_PATH,
  WECHAT_PLATFORM_CERT_PATH,
  WECHAT_NOTIFY_URL,
  WECHAT_REFUND_NOTIFY_URL,
  WECHAT_PAY_BASE_URL,
  WECHAT_PAY_TIMEOUT_MS,
  SHOP_SELF_APPLY_ENABLED,
  ORDER_PAYMENT_TIMEOUT_SECONDS,
  ORDER_EXPIRE_SCAN_INTERVAL_MS,
  TOKEN_CLEANUP_INTERVAL_MS,
  DB: {
    host: DB_HOST,
    port: DB_PORT,
    user: DB_USER,
    password: DB_PASSWORD,
    database: DB_NAME
  }
};
