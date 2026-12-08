// 极简固定窗口限流器（单机内存实现）
//
// 为什么自己写而不引入依赖：这里只需要「同一 key 在时间窗内最多 N 次」，
// 一个 Map + 时间戳就够，行为完全可读、可测、无第三方升级风险。
//
// 局限（README 已注明）：
//   - 计数存在进程内存里，进程重启后清零；
//   - 只对单个实例有效，多实例部署需要换成 Redis 之类的共享存储。
//
// 用法：
//   const limiter = createRateLimiter({ max: 5, windowMs: 60000 });
//   limiter.hit(key)            // 记一次，返回 { allowed, remaining, retryAfterSec }
//   limiter.check(key)          // 只看状态不计数
//   limiter.reset(key)          // 清除某个 key 的计数（例如登录成功后清零失败次数）
//   limiter.resetAll()          // 清空全部（测试用）

const DEFAULT_MAX_KEYS = 5000;

function createRateLimiter(options) {
  const max = Math.max(1, Number(options && options.max) || 1);
  const windowMs = Math.max(1000, Number(options && options.windowMs) || 60000);
  const maxKeys = Math.max(1, Number(options && options.maxKeys) || DEFAULT_MAX_KEYS);

  // key -> { count, resetAt }
  const store = new Map();

  // 惰性清理：每次访问顺手删掉已过期的 key；
  // 另外当 key 数量超过上限时，从最早过期的开始淘汰，避免内存被刷爆。
  function sweep(now) {
    for (const [key, entry] of store) {
      if (entry.resetAt <= now) {
        store.delete(key);
      }
    }

    if (store.size > maxKeys) {
      const sorted = [...store.entries()].sort((a, b) => a[1].resetAt - b[1].resetAt);
      const overflow = store.size - maxKeys;

      for (let i = 0; i < overflow; i += 1) {
        store.delete(sorted[i][0]);
      }
    }
  }

  function read(key, now) {
    const entry = store.get(key);

    if (!entry || entry.resetAt <= now) {
      return { count: 0, resetAt: now + windowMs };
    }

    return entry;
  }

  function check(key) {
    const now = Date.now();
    const entry = read(key, now);

    return {
      allowed: entry.count < max,
      remaining: Math.max(0, max - entry.count),
      retryAfterSec: Math.max(1, Math.ceil((entry.resetAt - now) / 1000))
    };
  }

  function hit(key) {
    const now = Date.now();
    sweep(now);

    const entry = read(key, now);
    const next = { count: entry.count + 1, resetAt: entry.resetAt };

    store.set(key, next);

    return {
      allowed: next.count <= max,
      remaining: Math.max(0, max - next.count),
      retryAfterSec: Math.max(1, Math.ceil((next.resetAt - now) / 1000))
    };
  }

  function reset(key) {
    store.delete(key);
  }

  function resetAll() {
    store.clear();
  }

  function size() {
    return store.size;
  }

  return { max, windowMs, check, hit, reset, resetAll, size };
}

// 统一的 429 响应：保持项目通用的 { code, message, data } 结构
function sendTooManyRequests(res, result, message) {
  return res.status(429).json({
    code: 429,
    message: message || '操作过于频繁，请稍后再试',
    data: { retry_after_seconds: result.retryAfterSec }
  });
}

module.exports = { createRateLimiter, sendTooManyRequests };
