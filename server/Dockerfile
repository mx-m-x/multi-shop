FROM node:22-alpine

WORKDIR /app

# 仅安装生产依赖，保证镜像精简与构建可复现
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

# 复制业务源码（测试与敏感文件已通过 .dockerignore 排除）
COPY . .

# 准备上传目录并以非 root 用户（内置 node 用户）运行，遵循最小权限原则
RUN mkdir -p /app/uploads && chown -R node:node /app

USER node

ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=3000

EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 3000) + '/api/health').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["node", "index.js"]
