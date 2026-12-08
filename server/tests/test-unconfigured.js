// 验证「真实凭据未配置」时的行为：微信接口应返回 503 中文提示，账号密码登录不受影响。
// 做法：另起一个独立进程（PORT=3001，WECHAT_APP_ID / WECHAT_APP_SECRET 置空），
// 测完立刻杀掉，不影响 3000 端口那个正常实例。

const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

const OUT = path.join(__dirname, 'result-unconfigured.json');
const results = [];

function record(name, ok, detail) {
  results.push({ name, ok, detail });
  console.log((ok ? 'PASS ' : 'FAIL ') + name + (ok ? '' : ' :: ' + detail));
}

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function fetchJson(url, options) {
  try {
    const response = await fetch(url, options);
    let json = null;
    try {
      json = await response.json();
    } catch (error) {
      json = null;
    }
    return { status: response.status, body: json };
  } catch (error) {
    return { status: -1, body: String(error && error.message) };
  }
}

async function main() {
  const child = spawn('node', ['index.js'], {
    cwd: path.join(__dirname, '..'),
    env: Object.assign({}, process.env, {
      PORT: '3001',
      WECHAT_APP_ID: '',
      WECHAT_APP_SECRET: ''
    }),
    stdio: ['ignore', 'pipe', 'pipe']
  });

  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk) => {
    stdout += chunk.toString();
  });
  child.stderr.on('data', (chunk) => {
    stderr += chunk.toString();
  });

  try {
    // 等它起来（最多 15 秒）
    let healthy = false;
    for (let i = 0; i < 30 && !healthy; i += 1) {
      await wait(500);
      const health = await fetchJson('http://127.0.0.1:3001/api/health');
      healthy = health.status === 200;
    }

    record('未配置凭据时后端仍能正常启动', healthy, 'health 未通过；stdout=' + stdout.slice(0, 200));
    record('启动日志明确显示微信登录未配置', stdout.indexOf('微信登录: 未配置') >= 0, stdout.replace(/\n/g, ' | ').slice(0, 300));

    let res = await fetchJson('http://127.0.0.1:3001/api/auth/wechat/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code: 'anything' })
    });
    record(
      '未配置时微信登录返回 503 + 中文提示',
      res.status === 503 && typeof (res.body || {}).message === 'string',
      'status=' + res.status + ' body=' + JSON.stringify(res.body)
    );

    res = await fetchJson('http://127.0.0.1:3001/api/auth/wechat/bind', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code: 'anything' })
    });
    record('未配置时微信绑定未登录仍是 401（鉴权先于开关）', res.status === 401, 'status=' + res.status);

    // 账号密码登录必须照常可用
    res = await fetchJson('http://127.0.0.1:3001/api/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'merchant01', password: 'merchant123456' })
    });
    const tempToken = res.body && res.body.data ? res.body.data.token : '';
    record('未配置微信不影响账号密码登录', res.status === 200 && Boolean(tempToken), 'status=' + res.status);

    // 带上 token 再试绑定：现在应该走到开关判断，返回 503
    res = await fetchJson('http://127.0.0.1:3001/api/auth/wechat/bind', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + tempToken },
      body: JSON.stringify({ code: 'anything' })
    });
    record(
      '未配置时已登录的绑定请求返回 503 + 中文提示',
      res.status === 503 && typeof (res.body || {}).message === 'string',
      'status=' + res.status + ' body=' + JSON.stringify(res.body)
    );

    record('未配置实例的 stderr 无异常堆栈', stderr.trim() === '', stderr.slice(0, 200));
  } finally {
    child.kill();
    await wait(500);
  }

  const failed = results.filter((item) => !item.ok).length;
  fs.writeFileSync(OUT, JSON.stringify({ total: results.length, failed, results }, null, 2), 'utf8');
  console.log('---- summary: total=' + results.length + ' failed=' + failed);
}

main().catch((error) => {
  console.error('SCRIPT ERROR', error && error.message);
  fs.writeFileSync(OUT, JSON.stringify({ error: String(error && error.message), results }, null, 2), 'utf8');
  process.exit(1);
});
