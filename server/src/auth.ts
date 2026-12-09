import type { AuthIdentity } from '@kanboard/shared';
import type { RequestHandler } from 'express';
import type { IncomingHttpHeaders } from 'node:http';

/** Authelia forward-auth 成功后注入的身份头（Node / Express 一律小写）。 */
const REMOTE_USER_HEADER = 'remote-user';
const REMOTE_NAME_HEADER = 'remote-name';

const MAX_USERNAME_LENGTH = 100;
const MAX_DISPLAY_NAME_LENGTH = 40;

/**
 * 开发旁路：AUTH_DEV_USER 非空时，所有请求都视为该用户。
 * 仅用于没有网关的本地开发，生产环境必须留空，否则任何人都能冒充任意身份。
 */
const DEV_USER = (process.env.AUTH_DEV_USER ?? '').trim();

if (DEV_USER !== '') {
  console.warn(`[auth] 已启用开发旁路：所有请求都以「${DEV_USER}」身份放行，生产环境必须清空 AUTH_DEV_USER`);
}

const readHeader = (headers: IncomingHttpHeaders, name: string): string | null => {
  const raw = headers[name];
  const value = Array.isArray(raw) ? raw[0] : raw;
  if (typeof value !== 'string') {
    return null;
  }
  // 去掉控制字符并截断，避免身份值污染日志与界面
  const cleaned = value.replace(/[\u0000-\u001f\u007f]/g, '').trim();
  return cleaned.length > 0 ? cleaned : null;
};

/** 从网关请求头解析身份；缺少 Remote-User 一律返回 null（失败即拒绝）。 */
export function resolveIdentity(headers: IncomingHttpHeaders): AuthIdentity | null {
  if (DEV_USER !== '') {
    return { username: DEV_USER, displayName: DEV_USER };
  }
  const username = readHeader(headers, REMOTE_USER_HEADER);
  if (username === null || username.length > MAX_USERNAME_LENGTH) {
    return null;
  }
  const displayName = readHeader(headers, REMOTE_NAME_HEADER) ?? username;
  return { username, displayName: displayName.slice(0, MAX_DISPLAY_NAME_LENGTH) };
}

/** REST 守卫：没有网关身份的请求一律 401。 */
export const requireIdentity: RequestHandler = (req, res, next): void => {
  if (resolveIdentity(req.headers) === null) {
    res.status(401).json({ error: '未登录或登录已过期' });
    return;
  }
  next();
};
