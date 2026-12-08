// 应用入口：只负责「启动」——创建应用、监听端口、启动定时任务、优雅关停。
//
// 应用装配在 app.js，路由在 routes/，定时任务在 jobs/order-expire.js。
// 启动方式保持不变：在 server 目录执行 `node index.js`。
//
// 这里不做任何业务处理；改业务请改 routes/ 或 services/。

const { PORT, IS_PRODUCTION, ENABLE_DEV_PAYMENT, WECHAT_ENABLED } = require('./config');
const { createApp } = require('./app');
const pool = require('./db');
const { startOrderExpireScanner, stopOrderExpireScanner } = require('./jobs/order-expire');
const { startTokenCleanupScanner, stopTokenCleanupScanner } = require('./jobs/token-cleanup');

const app = createApp();

const HOST = process.env.HOST || (IS_PRODUCTION ? '127.0.0.1' : undefined);
const server = HOST ? app.listen(PORT, HOST) : app.listen(PORT);

server.on('listening', () => {
  // 只打印监听地址，不打印任何数据库连接信息
  console.log('后端已启动: http://127.1:' + PORT);
  console.log('健康检查: http://127.1:' + PORT + '/api/health');
  console.log('运行模式: ' + (IS_PRODUCTION ? 'production' : 'development') +
    ' / 模拟支付: ' + (ENABLE_DEV_PAYMENT ? '已开启（仅本地开发）' : '已关闭'));
  // 只报「有没有配」，绝不打印 AppID / AppSecret 的值
  console.log('微信登录: ' + (WECHAT_ENABLED ? '已启用（AppID/AppSecret 已配置）' : '未配置（接口返回 503，账号密码登录不受影响）'));

  startOrderExpireScanner();
  startTokenCleanupScanner();
});

server.on('error', (error) => {
  const code = (error && error.code) || 'unknown';

  if (code === 'EADDRINUSE') {
    console.error('[启动失败] 端口 ' + PORT + ' 已被占用。');
    console.error('  排查占用进程：netstat -ano | findstr :' + PORT);
    console.error('  结束该进程：  taskkill /PID <上面的PID> /F');
    console.error('  或在 server/.env 里改 PORT（改完小程序 utils/util.js 的 API_BASE 也要同步）。');
    console.error('本服务不会自动切换到其它端口——换端口会让小程序连到错误地址，进程直接退出。');
    process.exit(1);
  }

  if (code === 'EACCES') {
    console.error('[启动失败] 没有权限监听端口 ' + PORT + '（1024 以下端口需要管理员权限），进程退出。');
    process.exit(1);
  }

  console.error('[启动失败] 监听端口 ' + PORT + ' 失败，错误码 ' + code + '，进程退出。');
  process.exit(1);
});

// 优雅关停：先停定时器，再关 HTTP 监听，避免测试/发布时残留多个扫描任务
let shuttingDown = false;

function shutdown(signal, exitCode = 0) {
  if (shuttingDown) {
    return;
  }
  shuttingDown = true;

  console.log('收到 ' + signal + '，正在停止定时任务并关闭服务…');
  stopOrderExpireScanner();
  stopTokenCleanupScanner();

  // 兜底：5 秒内没关干净就强退，避免挂住；正常退出路径会清掉它
  const forceExit = setTimeout(() => {
    console.log('[停止] 关闭超时，强制退出');
    process.exit(exitCode);
  }, 5000);
  forceExit.unref();

  server.close(() => {
    clearTimeout(forceExit);
    pool.end().finally(() => process.exit(exitCode));
  });
}

process.on('SIGINT', () => shutdown('SIGINT', 0));
process.on('SIGTERM', () => shutdown('SIGTERM', 0));
process.on('exit', () => {
  stopOrderExpireScanner();
  stopTokenCleanupScanner();
});

process.on('uncaughtException', (error) => {
  console.error('程序出现未捕获错误：', (error && error.message) || 'unknown');
  if (IS_PRODUCTION) {
    // 生产模式下未捕获异常可能破坏进程状态：优雅退出，交由 PM2 / Docker 重启恢复
    shutdown('uncaughtException', 1);
  }
});

process.on('unhandledRejection', (error) => {
  console.error('程序出现未处理异步错误：');
  console.error(error);
});
