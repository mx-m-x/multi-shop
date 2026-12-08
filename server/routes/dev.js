// 开发专用接口：只在 ENABLE_DEV_PAYMENT 开启时存在，否则整组 404。

const { pool } = { pool: require('../db') };
const { requireDevEndpoints } = require('../middleware/dev-gate');

function register(app) {
app.get('/api/dev/users', requireDevEndpoints, async (req, res) => {
  try {
    const [rows] = await pool.query(
      'SELECT id, nickname, role, created_at FROM users ORDER BY id'
    );

    res.json({
      code: 0,
      message: '成功',
      data: rows
    });
  } catch (error) {
    console.error(error);
    res.status(500).json({
      code: 500,
      message: '服务器错误',
      data: null
    });
  }
});

}

module.exports = { register };
