# Container image for platform hosting ("MCP Server 배포" → Git 소스 빌드, Dockerfile 경로: Dockerfile).
# Build stage bundles the TypeScript server into one file; the runtime stage carries only that file.
FROM node:22-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts --no-audit --no-fund
COPY tsconfig.json ./
COPY src ./src
RUN npm run build:node

# Runtime: Alpine, packages upgraded at build time (Debian's zlib1g carries CVE-2023-45853 unpatched).
# The server is one bundled file and never runs npm, so npm/npx/corepack/yarn are removed: npm bundles cross-spawn
# (CVE-2026-137199), which the scanner flags even though this server does not use it.
FROM node:22-alpine
RUN apk upgrade --no-cache \
 && rm -rf /usr/local/lib/node_modules /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack \
           /usr/local/bin/yarn /usr/local/bin/yarnpkg /opt/yarn-* /root/.npm /tmp/*
# 8080 is reserved by the platform: listen on 8000 (set 컨테이너 포트 = 8000 in the console).
ENV NODE_ENV=production \
    MCP_PORT=8000
WORKDIR /app
COPY --from=build --chown=node:node /app/dist/server.mjs ./server.mjs
USER node
EXPOSE 8000
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.MCP_PORT||8000)+'/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"
CMD ["node", "server.mjs"]
