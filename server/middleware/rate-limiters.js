// 频率限制器实例：阈值全部来自 server/config.js 的 RATE_LIMIT（可用 RL_* 环境变量覆盖）。
//
// 说明：限流是单机内存实现，进程重启后计数清零；多实例部署需要换成 Redis 等共享存储。
// 各实例按「场景」划分，互不影响：
//   login        同一 IP + 用户名的连续失败次数
//   register     同一 IP 的注册次数
//   createOrder  同一用户的下单次数
//   upload       同一用户的上传次数
//   riderAccept  同一骑手的接单次数（防脚本连点抢单）
//   wechatLogin  微信登录尝试次数（每次都会真的调一次微信接口）
//   wechatBind   微信绑定尝试次数
const { RATE_LIMIT } = require('../config');
const { createRateLimiter } = require('../rate-limit');

const loginLimiter = createRateLimiter({
  max: RATE_LIMIT.loginMaxFailures,
  windowMs: RATE_LIMIT.loginWindowMs
});

// 第 27 轮：登录限流加固的两个附加桶
//   loginIpLimiter   同一 IP 的总失败次数（换用户名撞库也拦得住）
//   loginUserLimiter 同一用户名跨 IP 的总失败次数（分布式撞同一个账号也拦得住）
// 管理员 / 超管账号：阈值收严到 1/5，且窗口更长，见 auth.js 里的 adminUsername 判断
const loginIpLimiter = createRateLimiter({
  max: RATE_LIMIT.loginIpMaxFailures,
  windowMs: RATE_LIMIT.loginIpWindowMs
});

const loginUserLimiter = createRateLimiter({
  max: RATE_LIMIT.loginUserMaxFailures,
  windowMs: RATE_LIMIT.loginUserWindowMs
});

// 管理员账号的更严阈值（同一个用户名，但当它是管理员时用这一套）
const loginAdminUserLimiter = createRateLimiter({
  max: RATE_LIMIT.loginAdminMaxFailures,
  windowMs: RATE_LIMIT.loginUserWindowMs
});
const registerLimiter = createRateLimiter({
  max: RATE_LIMIT.registerMax,
  windowMs: RATE_LIMIT.registerWindowMs
});
const createOrderLimiter = createRateLimiter({
  max: RATE_LIMIT.createOrderMax,
  windowMs: RATE_LIMIT.createOrderWindowMs
});
const uploadLimiter = createRateLimiter({
  max: RATE_LIMIT.uploadMax,
  windowMs: RATE_LIMIT.uploadWindowMs
});
const riderAcceptLimiter = createRateLimiter({
  max: RATE_LIMIT.riderAcceptMax,
  windowMs: RATE_LIMIT.riderAcceptWindowMs
});
const wechatLoginLimiter = createRateLimiter({
  max: RATE_LIMIT.wechatLoginMax,
  windowMs: RATE_LIMIT.wechatLoginWindowMs
});
const wechatBindLimiter = createRateLimiter({
  max: RATE_LIMIT.wechatBindMax,
  windowMs: RATE_LIMIT.wechatBindWindowMs
});

module.exports = {
  loginLimiter,
  loginIpLimiter,
  loginUserLimiter,
  loginAdminUserLimiter,
  registerLimiter,
  createOrderLimiter,
  uploadLimiter,
  riderAcceptLimiter,
  wechatLoginLimiter,
  wechatBindLimiter
};
