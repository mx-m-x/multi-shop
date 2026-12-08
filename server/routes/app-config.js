// 小程序公开配置：不需要登录，只暴露「界面开关」，不含任何密钥或敏感值。
//
// 用途：商家入驻入口是否显示、支付模式等，前端不要写死在代码里，
// 一律读这里，后台改 .env 重启即可生效。

const {
  SHOP_SELF_APPLY_ENABLED,
  WECHAT_PAY_ENABLED,
  ENABLE_DEV_PAYMENT,
  IS_PRODUCTION
} = require('../config');

function register(app) {
  app.get('/api/app/config', (req, res) => {
    res.json({
      code: 0,
      message: '成功',
      data: {
        // 商家自助入驻开关（默认 false：入口隐藏、申请接口 403）
        shop_self_apply_enabled: SHOP_SELF_APPLY_ENABLED,
        // 支付模式：wechat = 真实微信支付；dev_mock = 开发模拟支付；unavailable = 未接入
        payment_mode: WECHAT_PAY_ENABLED ? 'wechat' : ENABLE_DEV_PAYMENT ? 'dev_mock' : 'unavailable',
        wechat_pay_enabled: WECHAT_PAY_ENABLED,
        // 是否开发环境（前端据此决定是否显示「模拟支付」字样）
        dev_mode: !IS_PRODUCTION
      }
    });
  });
}

module.exports = { register };
