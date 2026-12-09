import { isRecord } from '@kanboard/shared';
import type {
  CreateProjectResponse,
  MeResponse,
  ProjectDetail,
  ProjectSummary,
  RenameProjectResponse,
} from '@kanboard/shared';

const API_BASE = '/api';

export class HttpError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = 'HttpError';
    this.status = status;
  }
}

/** 优先展示服务端返回的业务错误文案（例如「系统内置项目不可删除」）。 */
const readErrorMessage = async (response: Response, path: string): Promise<string> => {
  try {
    const body: unknown = await response.json();
    if (isRecord(body) && typeof body.error === 'string') {
      return body.error;
    }
  } catch {
    // 响应体不是 JSON 时退回通用文案
  }
  return `请求失败（${response.status}）：${path}`;
};

async function requestJson<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(`${API_BASE}${path}`, init);
  if (!response.ok) {
    throw new HttpError(response.status, await readErrorMessage(response, path));
  }
  return (await response.json()) as T;
}

async function requestVoid(path: string, init?: RequestInit): Promise<void> {
  const response = await fetch(`${API_BASE}${path}`, init);
  if (!response.ok) {
    throw new HttpError(response.status, await readErrorMessage(response, path));
  }
}

/** 当前登录身份；未登录时服务端返回 401（通常网关会先重定向到登录页）。 */
export function fetchMe(): Promise<MeResponse> {
  return requestJson<MeResponse>('/me');
}

export function listProjects(): Promise<ProjectSummary[]> {
  return requestJson<ProjectSummary[]>('/projects');
}

export function createProject(name: string): Promise<CreateProjectResponse> {
  return requestJson<CreateProjectResponse>('/projects', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name }),
  });
}

export function renameProject(projectId: string, name: string): Promise<RenameProjectResponse> {
  return requestJson<RenameProjectResponse>(`/projects/${encodeURIComponent(projectId)}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name }),
  });
}

export function deleteProject(projectId: string): Promise<void> {
  return requestVoid(`/projects/${encodeURIComponent(projectId)}`, { method: 'DELETE' });
}

export function fetchProject(projectId: string): Promise<ProjectDetail> {
  return requestJson<ProjectDetail>(`/projects/${encodeURIComponent(projectId)}`);
}

// 画布落盘自 Phase 3 起由服务端房间统一负责（防抖写库 + 退出刷盘），
// PUT /api/projects/:id/scene 仅作为服务端兜底接口保留，客户端不再调用。

export async function uploadFile(projectId: string, fileId: string, blob: Blob): Promise<void> {
  const form = new FormData();
  form.append('projectId', projectId);
  form.append('fileId', fileId);
  form.append('file', blob, fileId);
  const response = await fetch(`${API_BASE}/files`, { method: 'POST', body: form });
  if (!response.ok) {
    throw new HttpError(response.status, await readErrorMessage(response, '/files'));
  }
}

export async function downloadFile(fileId: string): Promise<Blob> {
  const path = `/files/${encodeURIComponent(fileId)}`;
  const response = await fetch(`${API_BASE}${path}`);
  if (!response.ok) {
    throw new HttpError(response.status, await readErrorMessage(response, path));
  }
  return await response.blob();
}
