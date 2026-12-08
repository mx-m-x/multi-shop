// 图片上传接口：仅已审核商家可用，按文件头判定真实类型后落盘到 server/uploads。
// 静态访问与上传限制在 middleware/upload.js 与 app.js 里统一配置。

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const { pool } = { pool: require('../db') };
const { requireAuth } = require('../middleware/auth');
const { requireApprovedMerchant } = require('../middleware/merchant');
const {
  UPLOAD_DIR,
  UPLOAD_URL_PREFIX,
  UploadError,
  uploadImage,
  detectImageType,
  IMAGE_TYPE_EXTENSION,
  normalizeUploadPath
} = require('../middleware/upload');
const { uploadLimiter } = require('../middleware/rate-limiters');
const { sendTooManyRequests } = require('../rate-limit');
const { clientIp } = require('../lib/client-ip');

function register(app) {
app.post('/api/uploads/image', requireAuth, requireApprovedMerchant, (req, res) => {
  // 同一商家的上传频率限制（在校验文件之前就拦，避免被大文件刷爆内存）
  const uploadState = uploadLimiter.hit('merchant:' + req.merchant.id);

  if (!uploadState.allowed) {
    return sendTooManyRequests(res, uploadState, '上传过于频繁，请稍后再试');
  }

  uploadImage.single('image')(req, res, async (error) => {
    if (error) {
      if (error.code === 'LIMIT_FILE_SIZE') {
        return res.status(400).json({ code: 400, message: '图片不能超过 5MB', data: null });
      }

      if (error.code === 'LIMIT_FILE_COUNT' || error.code === 'LIMIT_UNEXPECTED_FILE') {
        return res
          .status(400)
          .json({ code: 400, message: '一次只能上传一张图片，字段名必须是 image', data: null });
      }

      if (error.isUploadError) {
        return res.status(400).json({ code: 400, message: error.message, data: null });
      }

      // 不打印请求头，避免把 Authorization 写进日志
      console.error('图片上传失败:', error && error.message);
      return res.status(500).json({ code: 500, message: '上传失败，请重试', data: null });
    }

    if (!req.file) {
      return res.status(400).json({ code: 400, message: '请选择要上传的图片', data: null });
    }

    const buffer = req.file.buffer;

    if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
      return res.status(400).json({ code: 400, message: '上传的图片内容为空', data: null });
    }

    const imageType = detectImageType(buffer);

    if (!imageType) {
      return res.status(400).json({
        code: 400,
        message: '文件内容不是有效的图片，只允许 JPEG、PNG、WebP',
        data: null
      });
    }

    try {
      // 文件名完全由服务端生成，不用用户原始文件名，杜绝路径穿越与覆盖
      const fileName = crypto.randomBytes(16).toString('hex') + '.' + IMAGE_TYPE_EXTENSION[imageType];
      const targetPath = path.join(UPLOAD_DIR, fileName);

      await fs.promises.writeFile(targetPath, buffer, { flag: 'wx' });

      // 只返回相对路径，任何主机地址都不入库、不出现在响应里
      res.json({
        code: 0,
        message: '上传成功',
        data: { url: UPLOAD_URL_PREFIX + '/' + fileName }
      });
    } catch (writeError) {
      console.error('图片写入失败:', writeError && writeError.message);
      res.status(500).json({ code: 500, message: '上传失败，请重试', data: null });
    }
  });
});

}

module.exports = { register };
