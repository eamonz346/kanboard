# 构建阶段：装依赖 + 全量构建（shared / server / client）
FROM node:22-bookworm-slim AS build

# better-sqlite3 优先用预编译二进制；装上编译工具链作为兜底
RUN apt-get update \
  && apt-get install -y --no-install-recommends python3 make g++ \
  && rm -rf /var/lib/apt/lists/*

RUN corepack enable && corepack prepare pnpm@11.21.0 --activate

WORKDIR /app

# 先只拷清单文件，让依赖层可以被 Docker 缓存复用
COPY pnpm-workspace.yaml package.json pnpm-lock.yaml ./
COPY shared/package.json shared/package.json
COPY client/package.json client/package.json
COPY server/package.json server/package.json
RUN pnpm install --frozen-lockfile

COPY shared shared
COPY client client
COPY server server
RUN pnpm build

# 运行阶段：单个 Node 进程，Express 直接托管 client/dist
FROM node:22-bookworm-slim

WORKDIR /app
ENV NODE_ENV=production
ENV PORT=3892

# pnpm 的符号链接布局是相对路径，整目录拷贝即可保持可解析
COPY --from=build /app /app

EXPOSE 3892
CMD ["node", "server/dist/index.js"]
