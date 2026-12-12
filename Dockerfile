FROM node:22-alpine

# 零运行时依赖：不需要 npm install，构建只复制源码。
WORKDIR /app

ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=8080

COPY package.json ./
COPY server.js ./
COPY public ./public/

EXPOSE 8080

# 容器级健康检查（Node 22 自带全局 fetch）
HEALTHCHECK --interval=5s --timeout=3s --start-period=2s --retries=12 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||8080)+'/api/health').then(r=>{if(!r.ok)process.exit(1)}).catch(()=>process.exit(1))"

CMD ["node", "server.js"]
