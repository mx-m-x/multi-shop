// 健康检查：只暴露「服务在跑 + 数据库可查」。
// 数据库不可用时返回 503，status 也如实降级，避免探活系统读错。

const pool = require('../db');

function register(app) {
app.get('/api/health', async (req, res) => {
  let dbOk = false;

  try {
    await pool.query('SELECT 1');
    dbOk = true;
  } catch (error) {
    // 只记录错误码，避免把连接串写进日志
    console.error('健康检查数据库查询失败:', (error && error.code) || 'unknown');
  }

  // 数据库不可用时返回 503（进程不退出），status 也要如实反映，
  // 否则探活系统会拿 status:'ok' + 503 打架。
  res.status(dbOk ? 200 : 503).json({
    code: dbOk ? 0 : 503,
    message: dbOk ? 'ok' : 'database unavailable',
    data: {
      status: dbOk ? 'ok' : 'degraded',
      db: dbOk ? 'ok' : 'error',
      time: new Date().toISOString()
    }
  });
});

}

module.exports = { register };
