// 微信小程序登录：用前端临时拿到的 code 换取 openid。
//
// 安全边界（改动本文件前务必先读这一段）：
//   1. AppSecret 只存在于服务端进程内存和 server/.env，永不下发前端、
//      永不写进日志、永不出现在接口响应里。
//   2. openid 只由本模块向微信服务器换取。前端提交的永远是 code，
//      后端不接受、也不信任前端直接传入的 openid / user_id 作为身份依据。
//   3. session_key 拿到后立即丢弃：本项目不需要解密用户数据，
//      存下来只会扩大泄露面，所以既不返回也不落库。
//   4. 日志只记录微信返回的 errcode 这类排查必需的信息，
//      不记录 AppSecret、完整 code、session_key、完整 token。
//
// 只使用 Node.js 内置 https，不引入任何新依赖。

const http = require('http');
const https = require('https');

const JSCODE2SESSION_HOST = 'api.weixin.qq.com';
const JSCODE2SESSION_PATH = '/sns/jscode2session';

function resolveWechatEndpoint() {
  const custom =
    process.env.NODE_ENV !== 'production' && typeof process.env.WECHAT_API_BASE_URL === 'string'
      ? process.env.WECHAT_API_BASE_URL.trim()
      : '';
  if (custom) {
    const parsed = new URL(custom);
    return {
      client: parsed.protocol === 'http:' ? http : https,
      host: parsed.hostname,
      port: parsed.port ? Number(parsed.port) : parsed.protocol === 'http:' ? 80 : 443
    };
  }
  return { client: https, host: JSCODE2SESSION_HOST, port: 443 };
}

// 微信响应体不会很大，给个上限，避免异常响应把内存吃满
const MAX_RESPONSE_BYTES = 16 * 1024;

// 微信侧常见的 errcode -> 语义说明（只用于日志与内部判定，不直接回给用户）
// 参考：https://developers.weixin.qq.com/miniprogram/dev/OpenApiDoc/user-login/code2Session.html
const WECHAT_ERROR_TEXT = {
  '-1': '微信系统繁忙',
  '40013': 'AppID 无效',
  '40029': 'code 无效',
  '40163': 'code 已被使用',
  '45011': '接口调用过于频繁',
  '40226': '高风险用户，微信拒绝登录'
};

// code 无效 / 已使用：这两种是「前端该重新 wx.login」的情况，必须能区分出来
const INVALID_CODE_ERRCODES = new Set([40029, 40163]);

/**
 * 一个带语义分类的错误：调用方按 kind 决定返回什么 HTTP 状态码，
 * 永远不要把 error 对象原样回给前端（里面可能有微信返回的细节）。
 */
class WechatError extends Error {
  constructor(kind, message, extra) {
    super(message);
    this.name = 'WechatError';
    this.kind = kind;
    const info = extra || {};
    // errcode 用于日志；可能为空
    this.errcode = info.errcode;
    this.wechatMessage = info.wechatMessage;
    // 是否属于「code 无效 / 已使用」——前端可提示重新登录
    this.invalidCode = Boolean(info.invalidCode);
  }
}

function parseJsonSafely(text) {
  try {
    return JSON.parse(text);
  } catch (error) {
    return null;
  }
}

/**
 * 用 code 换 openid。
 *
 * @param {string} code 小程序 wx.login 拿到的临时凭证
 * @param {{appId: string, appSecret: string, timeoutMs?: number}} options
 * @returns {Promise<{openid: string}>}  只回 openid；unionid / session_key 一律丢弃
 * @throws {WechatError}
 */
function codeToOpenid(code, options) {
  const opts = options || {};
  const appId = opts.appId;
  const appSecret = opts.appSecret;
  const timeoutMs = Number(opts.timeoutMs) > 0 ? Number(opts.timeoutMs) : 5000;

  if (!appId || !appSecret) {
    return Promise.reject(new WechatError('config', '微信登录未配置'));
  }

  if (typeof code !== 'string' || code.trim() === '') {
    return Promise.reject(new WechatError('bad_request', '缺少微信登录凭证'));
  }

  const query = new URLSearchParams({
    appid: appId,
    secret: appSecret,
    js_code: code.trim(),
    grant_type: 'authorization_code'
  });

  return new Promise((resolve, reject) => {
    let settled = false;

    function finish(error, result) {
      if (settled) {
        return;
      }
      settled = true;
      if (error) {
        reject(error);
      } else {
        resolve(result);
      }
    }

    const endpoint = resolveWechatEndpoint();
    const request = endpoint.client.request(
      {
        method: 'GET',
        host: endpoint.host,
        port: endpoint.port,
        path: JSCODE2SESSION_PATH + '?' + query.toString(),
        timeout: timeoutMs,
        headers: {
          Accept: 'application/json'
        }
      },
      (response) => {
        const statusCode = response.statusCode || 0;

        if (statusCode !== 200) {
          // 把响应读完再丢弃，避免连接无法复用
          response.resume();
          finish(
            new WechatError('http', '微信接口返回异常状态码', {
              errcode: null
            })
          );
          return;
        }

        const chunks = [];
        let received = 0;

        response.on('data', (chunk) => {
          received += chunk.length;

          if (received > MAX_RESPONSE_BYTES) {
            request.destroy();
            finish(new WechatError('bad_response', '微信接口响应体异常'));
            return;
          }

          chunks.push(chunk);
        });

        response.on('error', () => {
          finish(new WechatError('network', '微信接口连接中断'));
        });

        response.on('end', () => {
          const body = parseJsonSafely(Buffer.concat(chunks).toString('utf8'));

          if (!body || typeof body !== 'object') {
            finish(new WechatError('bad_response', '微信接口返回内容无法解析'));
            return;
          }

          // 微信「正常但业务失败」时也返回 HTTP 200，必须看 errcode
          const errcode = typeof body.errcode === 'number' ? body.errcode : 0;

          if (errcode !== 0) {
            finish(
              new WechatError('wechat', WECHAT_ERROR_TEXT[String(errcode)] || '微信接口返回错误', {
                errcode,
                wechatMessage: typeof body.errmsg === 'string' ? body.errmsg : null,
                invalidCode: INVALID_CODE_ERRCODES.has(errcode)
              })
            );
            return;
          }

          const openid = typeof body.openid === 'string' ? body.openid.trim() : '';

          if (openid === '' || openid.length > 64) {
            finish(new WechatError('no_openid', '微信接口没有返回有效的 openid'));
            return;
          }

          // 只回 openid：unionid / session_key 有意丢弃
          finish(null, { openid });
        });
      }
    );

    // 超时必须显式 destroy，否则请求会一直挂着
    request.on('timeout', () => {
      request.destroy();
      finish(new WechatError('timeout', '微信接口请求超时'));
    });

    request.on('error', (error) => {
      // 网络失败不能影响进程；统一转成可识别的错误
      const kind = error && error.code === 'ETIMEDOUT' ? 'timeout' : 'network';
      finish(new WechatError(kind, '微信接口请求失败'));
    });

    request.end();
  });
}

module.exports = {
  codeToOpenid,
  WechatError,
  INVALID_CODE_ERRCODES,
  WECHAT_ERROR_TEXT
};
