/**
 * 跟随（follow）视角同步契约。
 *
 * 视角是纯瞬态数据：服务端只登记跟随关系并做中继，绝不写库，
 * 也不进入 appState 持久化白名单。
 *
 * 工具函数与 protocol.ts 中的同名实现刻意保持独立，避免两个模块相互依赖。
 */

/** 被跟随者广播视角的节流间隔。 */
export const CLIENT_VIEWPORT_THROTTLE_MS = 50;

/** 允许的缩放范围（与 Excalidraw 的 MIN_ZOOM / MAX_ZOOM 一致）。 */
export const MIN_VIEWPORT_ZOOM = 0.1;
export const MAX_VIEWPORT_ZOOM = 30;

/** 视角偏移上限，避免异常大数进入渲染。 */
const MAX_VIEWPORT_OFFSET = 1e7;

/** 跟随者 → 服务端：开始跟随某人；null 表示取消跟随。 */
export interface FollowRequestInput {
  targetSocketId: string | null;
}

/** 服务端 → 被跟随者：当前正在跟随它的人。 */
export interface FollowStatePayload {
  followers: string[];
}

/** 被跟随者 → 服务端。 */
export interface ViewportUpdateInput {
  scrollX: number;
  scrollY: number;
  zoom: number;
}

/** 服务端 → 跟随者。 */
export interface ViewportPayload extends ViewportUpdateInput {
  socketId: string;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const isFiniteNumber = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value);

const isSocketId = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= 100;

export function parseFollowRequestInput(value: unknown): FollowRequestInput | null {
  if (!isRecord(value)) {
    return null;
  }
  const { targetSocketId } = value;
  if (targetSocketId === null) {
    return { targetSocketId: null };
  }
  return isSocketId(targetSocketId) ? { targetSocketId } : null;
}

export function parseFollowStatePayload(value: unknown): FollowStatePayload | null {
  if (!isRecord(value) || !Array.isArray(value.followers)) {
    return null;
  }
  return { followers: value.followers.filter(isSocketId) };
}

const parseViewportFields = (value: Record<string, unknown>): ViewportUpdateInput | null => {
  const { scrollX, scrollY, zoom } = value;
  if (!isFiniteNumber(scrollX) || !isFiniteNumber(scrollY) || !isFiniteNumber(zoom)) {
    return null;
  }
  if (Math.abs(scrollX) > MAX_VIEWPORT_OFFSET || Math.abs(scrollY) > MAX_VIEWPORT_OFFSET) {
    return null;
  }
  if (zoom < MIN_VIEWPORT_ZOOM || zoom > MAX_VIEWPORT_ZOOM) {
    return null;
  }
  return { scrollX, scrollY, zoom };
};

export function parseViewportUpdateInput(value: unknown): ViewportUpdateInput | null {
  return isRecord(value) ? parseViewportFields(value) : null;
}

export function parseViewportPayload(value: unknown): ViewportPayload | null {
  if (!isRecord(value) || !isSocketId(value.socketId)) {
    return null;
  }
  const fields = parseViewportFields(value);
  return fields === null ? null : { socketId: value.socketId, ...fields };
}
