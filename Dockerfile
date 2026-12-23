# node:26-bookworm-slim (2026-12-22에 확인한 digest로 고정)
FROM node@sha256:91800df00693b328158b9ed5ed77eb28d63afdba500fed37789eed57dc17e214 AS base
WORKDIR /app
# Node 25부터 Corepack이 기본 포함되지 않으므로 직접 설치
RUN npm install -g corepack@0.37.0 && corepack enable

FROM base AS dependencies
COPY package.json yarn.lock .yarnrc.yml ./
RUN yarn install --immutable

FROM dependencies AS builder
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN yarn build:offline

FROM base AS production-dependencies
COPY package.json yarn.lock .yarnrc.yml ./
RUN yarn workspaces focus --production && yarn cache clean

FROM base AS runtime
ENV NODE_ENV=production \
    PORT=3000 \
    CATALOG_PATH=/app/generated/catalog.json \
    CORS_ORIGIN=*
# 파일을 복사할 때 소유자를 지정한다. 따로 chown -R을 실행하면 같은 파일이 레이어에 한 번 더 저장된다.
RUN chown node:node /app
COPY --chown=node:node package.json yarn.lock .yarnrc.yml ./
COPY --from=production-dependencies --chown=node:node /app/node_modules ./node_modules
COPY --from=builder --chown=node:node /app/dist ./dist
COPY --chown=node:node generated/catalog.json ./generated/catalog.json
USER node
EXPOSE 3000
# 시작 대기 시간 동안에는 1초마다 확인해 배포 스크립트가 healthy를 빨리 확인하게 한다.
# --start-interval은 Docker Engine 25 이상에서 동작한다.
HEALTHCHECK --interval=30s --timeout=5s --start-period=5s --start-interval=1s --retries=3 \
  CMD ["node", "-e", "const p=process.env.PORT||3000;fetch('http://127.0.0.1:'+p+'/api/health').then(r=>{if(!r.ok)process.exit(1)}).catch(()=>process.exit(1))"]
CMD ["node", "dist/server/main.js"]
