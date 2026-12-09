import { API_BASE_PATH, JSON_BODY_LIMIT, SOCKET_MAX_HTTP_BUFFER_BYTES } from '@kanboard/shared';
import express, { type NextFunction, type Request, type Response } from 'express';
import multer from 'multer';
import { existsSync } from 'node:fs';
import { createServer } from 'node:http';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Server } from 'socket.io';
import { requireIdentity } from './auth.js';
import { closeDatabase, startDailyBackup } from './db.js';
import { apiRouter } from './routes.js';
import { attachSocketServer, flushAllRooms } from './socket.js';

const PORT = Number(process.env.PORT ?? 3892);
const HOST = '0.0.0.0';
const CLIENT_DIST = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', 'client', 'dist');
const CLIENT_INDEX = join(CLIENT_DIST, 'index.html');

const app = express();
app.disable('x-powered-by');
app.use(express.json({ limit: JSON_BODY_LIMIT }));
// 所有 REST 接口都要求网关身份（Authelia forward-auth 注入的请求头）
app.use(API_BASE_PATH, requireIdentity, apiRouter);
app.use(API_BASE_PATH, (_req: Request, res: Response) => {
  res.status(404).json({ error: '接口不存在' });
});

// 生产形态：Express 直接托管 client/dist，并提供 SPA fallback
if (existsSync(CLIENT_INDEX)) {
  app.use(express.static(CLIENT_DIST));
  app.use((req: Request, res: Response, next: NextFunction) => {
    if (req.method !== 'GET') {
      next();
      return;
    }
    res.sendFile(CLIENT_INDEX);
  });
}

const isPayloadTooLarge = (error: unknown): boolean =>
  isRecordLike(error) && error.type === 'entity.too.large';

function isRecordLike(error: unknown): error is { type?: unknown } {
  return typeof error === 'object' && error !== null;
}

app.use((error: unknown, _req: Request, res: Response, next: NextFunction) => {
  if (res.headersSent) {
    next(error);
    return;
  }
  if (error instanceof multer.MulterError) {
    res.status(error.code === 'LIMIT_FILE_SIZE' ? 413 : 400).json({ error: `上传失败：${error.code}` });
    return;
  }
  if (isPayloadTooLarge(error)) {
    res.status(413).json({ error: '请求体过大' });
    return;
  }
  console.error('[server] 未处理异常', error);
  res.status(500).json({ error: '服务器内部错误' });
});

// Socket.IO 与 Express 共用同一个 HTTP 监听端口；单条消息上限放宽到 10MB
const httpServer = createServer(app);
const io = new Server(httpServer, { maxHttpBufferSize: SOCKET_MAX_HTTP_BUFFER_BYTES });
attachSocketServer(io);

httpServer.listen(PORT, HOST, () => {
  console.log(`[server] 监听 http://${HOST}:${PORT}`);
  startDailyBackup();
});

const shutdown = (signal: string): void => {
  console.log(`[server] 收到 ${signal}，正在刷盘并退出`);
  // 先把所有脏房间写库，再断开连接（io.close 会一并关闭 httpServer）
  flushAllRooms();
  io.close(() => {
    closeDatabase();
    process.exit(0);
  });
};

process.on('SIGINT', () => {
  shutdown('SIGINT');
});
process.on('SIGTERM', () => {
  shutdown('SIGTERM');
});
