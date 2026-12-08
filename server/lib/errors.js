// 统一 400 响应与「带 HTTP 状态的业务错误」，由 app.js 的统一错误处理兜底。

function businessError(httpStatus, message, errorCode) {
  const error = new Error(message);
  error.httpStatus = httpStatus;
  error.errorCode = errorCode || null;
  return error;
}

function sendBadRequest(res, message) {
  return res.status(400).json({ code: 400, message, data: null });
}

module.exports = { businessError, sendBadRequest };
