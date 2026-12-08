// 取客户端 IP（本地开发只信任直连地址，不要盲信 X-Forwarded-For）。
// 审计日志与限流都用它，保证「同一来源」的口径一致。

function clientIp(req) {
  return (req.ip || (req.socket && req.socket.remoteAddress) || 'unknown').toString();
}

module.exports = { clientIp };
