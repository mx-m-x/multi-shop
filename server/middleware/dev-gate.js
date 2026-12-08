// 开发专用接口开关：未开启一律 404。生产是双闸门（config 强制关闭 + 这里兜底）。

const { ENABLE_DEV_PAYMENT } = require('../config');

function requireDevEndpoints(req, res, next) {
  if (!ENABLE_DEV_PAYMENT) {
    return res.status(404).json({ code: 404, message: '接口不存在', data: null });
  }

  next();
}

module.exports = { requireDevEndpoints };
