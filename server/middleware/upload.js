// 图片上传：仅已审核商家可用，内存接收不落临时文件，按文件头判定真实类型。
// 上传目录 server/uploads，经 /uploads 静态提供（禁止目录索引 + nosniff）。

const fs = require('fs');
const path = require('path');
const express = require('express');
const multer = require('multer');
const { normalizeText } = require('../lib/text');

const UPLOAD_DIR = path.join(__dirname, '..', 'uploads');

const UPLOAD_URL_PREFIX = '/uploads';

const UPLOAD_MAX_BYTES = 5 * 1024 * 1024; // 5MB

class UploadError extends Error {
  constructor(message) {
    super(message);
    this.name = 'UploadError';
    this.isUploadError = true;
  }
}

const UPLOAD_ALLOWED_MIME = ['image/jpeg', 'image/png', 'image/webp'];

const uploadImage = multer({
  storage: multer.memoryStorage(), // 内存接收，不落临时文件
  limits: { fileSize: UPLOAD_MAX_BYTES, files: 1 },
  fileFilter: (req, file, cb) => {
    const mime = String((file && file.mimetype) || '').toLowerCase();

    if (!UPLOAD_ALLOWED_MIME.includes(mime)) {
      cb(new UploadError('只允许上传 JPEG、PNG、WebP 格式的图片'));
      return;
    }

    cb(null, true);
  }
});

function detectImageType(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 12) {
    return null;
  }

  // JPEG: FF D8 FF
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return 'jpeg';
  }

  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    buffer[0] === 0x89 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x4e &&
    buffer[3] === 0x47 &&
    buffer[4] === 0x0d &&
    buffer[5] === 0x0a &&
    buffer[6] === 0x1a &&
    buffer[7] === 0x0a
  ) {
    return 'png';
  }

  // WebP: 'RIFF' + 4 字节长度 + 'WEBP'
  if (buffer.toString('ascii', 0, 4) === 'RIFF' && buffer.toString('ascii', 8, 12) === 'WEBP') {
    return 'webp';
  }

  return null;
}

const IMAGE_TYPE_EXTENSION = { jpeg: 'jpg', png: 'png', webp: 'webp' };

const UPLOAD_RELATIVE_PATH_PATTERN = /^\/uploads\/[A-Za-z0-9_-]+\.[A-Za-z0-9]+$/;

function normalizeUploadPath(value) {
  const text = normalizeText(value);

  if (text === '') {
    return { ok: true, value: '' };
  }

  if (!UPLOAD_RELATIVE_PATH_PATTERN.test(text)) {
    return { ok: false, value: '' };
  }

  return { ok: true, value: text };
}

module.exports = {
  UPLOAD_DIR,
  UPLOAD_URL_PREFIX,
  UPLOAD_MAX_BYTES,
  UploadError,
  UPLOAD_ALLOWED_MIME,
  uploadImage,
  detectImageType,
  IMAGE_TYPE_EXTENSION,
  UPLOAD_RELATIVE_PATH_PATTERN,
  normalizeUploadPath
};
