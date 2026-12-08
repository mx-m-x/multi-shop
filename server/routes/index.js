// 路由总装配：按业务分组注册，顺序与原单文件里的注册顺序一致。
//
// 各组之间没有路径重叠（同一组内也没有同方法同路径的重复注册），
// 因此注册顺序不影响 Express 的匹配结果；改动这里时请跑
// `node ../tmp/ms-tests/route-baseline.js` 一类的路由清单比对。

function registerRoutes(app) {
  require('./health').register(app);
  // 第 25 轮：小程序公开配置（入驻开关 / 支付模式），不含任何密钥
  require('./app-config').register(app);
  require('./uploads').register(app);
  require('./shops').register(app);
  require('./dev').register(app);
  require('./products').register(app);
  require('./orders').register(app);
  require('./merchant-orders').register(app);
  require('./rider').register(app);
  // 第 23 轮：配送异常（骑手上报 + 管理端人工处理）
  require('./rider-issues').register(app);
  require('./issue-admin').register(app);
  // 第 24 轮：商家接单后、骑手接单前的顾客取消申请与商家审核
  require('./after-sales').register(app);
  // 第 25 轮：微信支付/退款回调（无登录态，靠验签与解密）
  require('./wechat-pay-notify').register(app);
  require('./merchant-review').register(app);
  require('./rider-admin').register(app);
  require('./shop-fees').register(app);
  require('./auth').register(app);
  require('./wechat').register(app);
  require('./super-admin').register(app);
  // 第 25 轮：系统所有者手动开店 + 按手机号绑定商家
  require('./super-admin-shops').register(app);
  // 第 26 轮：个人资料（本人维护手机号）
  require('./users').register(app);
}

module.exports = { registerRoutes };
