/**
 * 前后端共享的 REST 契约与常量。
 * Phase 1 只包含单人闭环所需的 REST 类型；Socket.IO 契约在 Phase 3 追加。
 */

/** 内置「团队待办」项目的固定 id（系统内置，禁止删除 / 改名）。 */
export const TEAM_TODO_PROJECT_ID = 'team-todo';
export const TEAM_TODO_PROJECT_NAME = '团队待办';

/** REST 根路径。 */
export const API_BASE_PATH = '/api';

/** JSON 请求体上限（复杂手绘场景容易超过 Express 默认 100kb）。 */
export const JSON_BODY_LIMIT = '10mb';

/** 单张图片上传上限。 */
export const MAX_FILE_SIZE_BYTES = 10 * 1024 * 1024;

/** 允许持久化的 appState 字段白名单（严禁全量存库）。 */
export const APP_STATE_WHITELIST = ['viewBackgroundColor', 'gridSize', 'gridStep'] as const;

export type PersistedAppStateKey = (typeof APP_STATE_WHITELIST)[number];

/** 画布级共享属性；加载项目时仅将这些字段合入场景。 */
export interface PersistedAppState {
  viewBackgroundColor?: string;
  gridSize?: number;
  gridStep?: number;
}

/**
 * 画布元素的传输侧结构。
 * 服务端只做形状校验与透传，不解释除同步签名以外的字段。
 */
export interface SceneElement {
  readonly id: string;
  readonly type: string;
  readonly version: number;
  readonly versionNonce: number;
  readonly isDeleted?: boolean;
  readonly fileId?: string | null;
}

export interface ProjectSummary {
  id: string;
  name: string;
  updatedAt: number;
}

export interface FileMeta {
  id: string;
  mimeType: string;
  createdAt: number;
}

export interface ProjectDetail {
  id: string;
  name: string;
  elements: SceneElement[];
  appState: PersistedAppState;
  version: number;
  files: FileMeta[];
}

export interface CreateProjectRequest {
  name: string;
}

export interface CreateProjectResponse {
  id: string;
  name: string;
}

export interface RenameProjectRequest {
  name: string;
}

export interface RenameProjectResponse {
  id: string;
  name: string;
}

export interface SaveSceneRequest {
  elements: readonly SceneElement[];
  appState: PersistedAppState;
}

export interface SaveSceneResponse {
  version: number;
}

/** Socket.IO 单条消息上限（复杂手绘场景容易超过默认 1MB）。 */
export const SOCKET_MAX_HTTP_BUFFER_BYTES = 10e6;

/** 服务端房间防抖落盘间隔。 */
export const SERVER_FLUSH_DEBOUNCE_MS = 1500;

/** 前端增量广播节流间隔。 */
export const CLIENT_SCENE_THROTTLE_MS = 80;

/** 前端光标广播节流间隔。 */
export const CLIENT_POINTER_THROTTLE_MS = 50;

/** Socket.IO 事件名。 */
export const SOCKET_EVENTS = {
  joinProject: 'join-project',
  leaveProject: 'leave-project',
  sceneUpdate: 'scene-update',
  pointerUpdate: 'pointer-update',
  followRequest: 'follow-request',
  followState: 'follow-state',
  viewportUpdate: 'viewport-update',
} as const;

/** 网关（Authelia forward-auth）注入的已认证身份；由服务端解析，客户端无法伪造。 */
export interface AuthIdentity {
  username: string;
  displayName: string;
}

/** GET /api/me 的响应：前端据此展示当前登录用户。 */
export type MeResponse = AuthIdentity;

export interface JoinProjectPayload {
  projectId: string;
}

/** join-project 的应答：房间当前的权威画布状态。 */
export interface JoinProjectResult {
  elements: SceneElement[];
  appState: PersistedAppState;
}

export interface SceneUpdatePayload {
  elements: SceneElement[];
  appState?: PersistedAppState;
}

export interface PointerPayload {
  x: number;
  y: number;
  tool: 'pointer' | 'laser';
}

/** 客户端 → 服务端。 */
export interface PointerUpdateInput {
  pointer: PointerPayload;
  button: 'up' | 'down';
  selectedElementIds: string[];
}

/** 服务端 → 房间内其他成员。 */
export interface PointerUpdatePayload extends Omit<PointerUpdateInput, 'pointer'> {
  socketId: string;
  username: string;
  /** null 表示该成员已离开房间。 */
  pointer: PointerPayload | null;
}

/** 元素新旧比较：version 大者更新；version 相同则 versionNonce 大者更新。 */
export function isNewerElement(candidate: SceneElement, current: SceneElement): boolean {
  if (candidate.version !== current.version) {
    return candidate.version > current.version;
  }
  return candidate.versionNonce > current.versionNonce;
}

export function parseJoinProjectPayload(value: unknown): JoinProjectPayload | null {
  if (!isRecord(value)) {
    return null;
  }
  const { projectId } = value;
  if (!isNonEmptyString(projectId, 200)) {
    return null;
  }
  return { projectId };
}

export function parseSceneUpdatePayload(value: unknown): SceneUpdatePayload | null {
  if (!isRecord(value)) {
    return null;
  }
  const appState = isRecord(value.appState) ? sanitizeAppState(value.appState) : undefined;
  return { elements: sanitizeElements(value.elements), appState };
}

interface PointerFields {
  pointer: PointerPayload | null;
  button: 'up' | 'down';
  selectedElementIds: string[];
}

const parsePointerFields = (value: Record<string, unknown>): PointerFields | null => {
  const { pointer, button, selectedElementIds } = value;
  if (button !== 'up' && button !== 'down') {
    return null;
  }
  const ids = Array.isArray(selectedElementIds)
    ? selectedElementIds.filter((id): id is string => isNonEmptyString(id, 100))
    : [];
  if (pointer === null) {
    return { pointer: null, button, selectedElementIds: ids };
  }
  if (!isRecord(pointer)) {
    return null;
  }
  const { x, y, tool } = pointer;
  if (typeof x !== 'number' || typeof y !== 'number' || (tool !== 'pointer' && tool !== 'laser')) {
    return null;
  }
  return { pointer: { x, y, tool }, button, selectedElementIds: ids };
};

export function parsePointerUpdateInput(value: unknown): PointerUpdateInput | null {
  if (!isRecord(value)) {
    return null;
  }
  const parsed = parsePointerFields(value);
  if (parsed === null || parsed.pointer === null) {
    return null;
  }
  return { pointer: parsed.pointer, button: parsed.button, selectedElementIds: parsed.selectedElementIds };
}

export function parsePointerUpdatePayload(value: unknown): PointerUpdatePayload | null {
  if (!isRecord(value)) {
    return null;
  }
  const { socketId, username } = value;
  const parsed = parsePointerFields(value);
  if (parsed === null || !isNonEmptyString(socketId, 100) || typeof username !== 'string') {
    return null;
  }
  return { socketId, username, ...parsed };
}

export interface ApiError {
  error: string;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** 元素形状校验：必须带 id / type / version / versionNonce 才能参与同步与落盘。 */
export function isSceneElement(value: unknown): value is SceneElement {
  if (!isRecord(value)) {
    return false;
  }
  return (
    typeof value.id === 'string' &&
    typeof value.type === 'string' &&
    typeof value.version === 'number' &&
    typeof value.versionNonce === 'number'
  );
}

/** 过滤掉形状不合法的元素，避免脏数据进入数据库。 */
export function sanitizeElements(input: unknown): SceneElement[] {
  if (!Array.isArray(input)) {
    return [];
  }
  return input.filter(isSceneElement);
}

/** 只保留白名单字段，丢弃 scrollX / zoom / selectedElementIds / collaborators 等本地瞬态。 */
export function sanitizeAppState(input: unknown): PersistedAppState {
  if (!isRecord(input)) {
    return {};
  }
  const result: PersistedAppState = {};
  const { viewBackgroundColor, gridSize, gridStep } = input;
  if (typeof viewBackgroundColor === 'string') {
    result.viewBackgroundColor = viewBackgroundColor;
  }
  if (typeof gridSize === 'number') {
    result.gridSize = gridSize;
  }
  if (typeof gridStep === 'number') {
    result.gridStep = gridStep;
  }
  return result;
}

/** 校验用户输入的短文本（项目名、昵称等）。 */
export function isNonEmptyString(value: unknown, maxLength = 100): value is string {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= maxLength;
}
