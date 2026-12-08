// 路由基线提取器：不改项目代码，通过挂钩 express 工厂拿到 app 实例，
// 再遍历 app._router.stack，导出「方法 / 完整路径 / 处理链（按注册顺序）」。
// 用法：node route-baseline.js <输出文件>
const fs = require('fs');
const path = require('path');
const Module = require('module');

const OUT = process.argv[2] || path.join(__dirname, 'route-baseline.json');
// 用独立端口，避免和正在运行的开发服务（3000）冲突
process.env.PORT = process.env.BASELINE_PORT || '3999';

let capturedApp = null;
let routerCount = 0;

const originalLoad = Module._load;

Module._load = function patchedLoad(request, parent, isMain) {
  const loaded = originalLoad.apply(this, arguments);

  if (request === 'express' && typeof loaded === 'function' && !loaded.__patchedForBaseline) {
    const wrapped = function expressForBaseline() {
      const app = loaded.apply(null, arguments);
      if (!capturedApp) {
        capturedApp = app;
      }
      return app;
    };

    // 保留 express 的静态成员（Router / json / urlencoded / static ...）
    Object.keys(loaded).forEach((key) => {
      wrapped[key] = loaded[key];
    });
    wrapped.__patchedForBaseline = true;
    return wrapped;
  }

  return loaded;
};

require(path.join(__dirname, '..', 'index.js'));
function collect(app) {
  const stack = (app._router || app.router || { stack: [] }).stack || [];
  const routes = [];
  const middlewares = [];

  for (let i = 0; i < stack.length; i += 1) {
    const layer = stack[i];

    if (layer.route) {
      const methods = Object.keys(layer.route.methods || {})
        .filter((m) => layer.route.methods[m])
        .map((m) => m.toUpperCase());
      const handlers = (layer.route.stack || []).map((s) => ({
        name: s.name || '(anonymous)',
        permission: (s.handle && s.handle.__permissionCode) || null
      }));
      routes.push({
        order: i,
        methods,
        path: layer.route.path,
        handlers
      });
      continue;
    }

    // 非路由层：全局中间件 / 404 / 错误处理
    middlewares.push({
      order: i,
      name: layer.name || '(anonymous)',
      regexp: String(layer.regexp || '')
    });
  }

  return { routes, middlewares };
}

setTimeout(() => {
  if (!capturedApp) {
    console.error('未能捕获 app 实例');
    process.exit(1);
  }

  const collected = collect(capturedApp);
  const payload = {
    generated_at: new Date().toISOString(),
    node: process.version,
    route_count: collected.routes.length,
    routes: collected.routes,
    app_level_layers: collected.middlewares
  };

  fs.writeFileSync(OUT, JSON.stringify(payload, null, 2), 'utf8');
  console.log('路由数=' + payload.route_count + ' 全局层级=' + collected.middlewares.length + ' -> ' + OUT);
  process.exit(0);
}, 1200);
