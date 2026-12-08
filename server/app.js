// Express 应用装配：中间件 → 上传静态目录 → 路由 → 404 → 统一错误处理。
//
// 这里只负责「把应用搭起来」，不监听端口、不启动定时任务——
// 那些在 server/index.js 里，这样应用本身可以被测试或其它进程内场景直接复用。
//
// 中间件顺序是有意为之，改动前请注意：
//   1. cors 必须最先，否则错误响应不会带跨域头；
//   2. express.json 的 limit 来自配置（默认 100kb），超限/格式错误由统一错误处理回 400 JSON；
//   3. /uploads 静态目录在业务路由之前，避免被业务路由拦截；
//   4. 404 与统一错误处理必须在所有路由之后。

const express = require('express');
const cors = require('cors');
const fs = require('fs');

const { JSON_BODY_LIMIT, TRUST_PROXY, CORS_ORIGINS } = require('./config');
const { UPLOAD_DIR, UPLOAD_URL_PREFIX } = require('./middleware/upload');
const { registerRoutes } = require('./routes');

function createApp() {
  const app = express();

  // 隐藏框架指纹（X-Powered-By: Express）
  app.disable('x-powered-by');

  // 反向代理：只有显式 TRUST_PROXY=1 时才信任第一跳（本机 Nginx）的 X-Forwarded-For。
  // 不能无脑设 true：那样客户端可以自己伪造 XFF 绕过限流。
  if (TRUST_PROXY) {
    app.set('trust proxy', 1);
  }

  // 基础 HTTP 安全响应头（零额外依赖）
  app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Permissions-Policy', 'geolocation=(), microphone=(), camera=()');
    if (req.path && req.path.indexOf('/api/') === 0) {
      res.setHeader('Cache-Control', 'no-store');
    }
    next();
  });

  // 跨域策略：配置了 CORS_ORIGINS 时严格校验白名单（无 Origin 头的小程序/服务端请求放行）
  const corsOptions =
    CORS_ORIGINS.length > 0
      ? {
          origin: (origin, callback) => {
            if (!origin || CORS_ORIGINS.includes(origin)) {
              return callback(null, true);
            }
            return callback(null, false);
          }
        }
      : undefined;

  app.use(cors(corsOptions));

  // 请求体限制：默认 100kb。超限或 JSON 格式错误由下面的统一错误处理返回 400 JSON，
  // 不会抛 HTML 错误页，也不会把堆栈/路径回给客户端。
  //
  // verify 只做一件事：把原始字节留一份到 req.rawBody。
  // 微信支付回调必须对「原始报文」验签（重新 JSON.stringify 会改变空格与字段顺序导致验签失败），
  // 其它接口不读这个字段，行为完全不变。
  app.use(
    express.json({
      limit: JSON_BODY_LIMIT,
      verify: (req, res, buf) => {
        // 只对微信回调路径留原文，避免把所有请求体都常驻内存
        if (req.originalUrl && req.originalUrl.indexOf('/api/wechat/notify/') === 0) {
          req.rawBody = buf && buf.length > 0 ? buf.toString('utf8') : '';
        }
      }
    })
  );

  // ===== 图片上传（仅已审核商家可用）=====

  fs.mkdirSync(UPLOAD_DIR, { recursive: true });

  // 静态提供上传的图片。禁止目录索引，并加 nosniff 防止浏览器把图片当脚本执行
  app.use(
    UPLOAD_URL_PREFIX,
    express.static(UPLOAD_DIR, {
      index: false,
      maxAge: '7d',
      setHeaders: (res) => {
        res.setHeader('X-Content-Type-Options', 'nosniff');
      }
    })
  );

  // ===== 业务路由（按业务分组，见 server/routes/）=====
  registerRoutes(app);

  // ===== 兜底：404 与统一错误处理 =====
  // 必须放在所有路由之后。作用：
  //   1. 未知路径返回统一 JSON，而不是 Express 默认 HTML；
  //   2. 请求体格式错误 / 超过大小上限返回 400 JSON，不返回 HTML，也不崩进程；
  //   3. 未知异常统一 500，生产模式绝不回传堆栈、SQL、文件绝对路径或配置。

  app.use((req, res) => {
    res.status(404).json({ code: 404, message: '接口不存在', data: null });
  });

  // eslint-disable-next-line no-unused-vars
  app.use((error, req, res, next) => {
    if (res.headersSent) {
      return next(error);
    }

    // 请求体解析错误：body-parser 会带上 type / status
    if (error && (error.type === 'entity.too.large' || error.type === 'entity.parse.failed')) {
      const message =
        error.type === 'entity.too.large'
          ? '请求内容过大，请减少提交的数据量'
          : '请求体不是合法的 JSON';

      return res.status(400).json({ code: 400, message, data: null });
    }

    // 业务层主动抛出的错误（例如下单时的校验失败）
    if (error && error.httpStatus) {
      return res
        .status(error.httpStatus)
        .json({ code: error.httpStatus, message: error.message, data: null });
    }

    // 其他都是未知异常：日志只记方法、路径、错误码和消息，
    // 绝不打印请求体、Authorization、密码或完整 token。
    const code = (error && error.code) || 'unknown';
    console.error(
      '[未处理异常] ' + req.method + ' ' + req.path + ' code=' + code + ' ' +
        String((error && error.message) || '').slice(0, 200)
    );

    // 生产与开发都只回一句通用中文，绝不回传堆栈、SQL 或服务器绝对路径
    res.status(500).json({
      code: 500,
      message: '服务器错误',
      data: null
    });
  });

  return app;
}

module.exports = { createApp };
