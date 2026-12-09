import { TEAM_TODO_PROJECT_ID, type ProjectDetail } from '@kanboard/shared';
import { HttpError, createProject, fetchProject, listProjects } from './api';

export const LAST_PROJECT_STORAGE_KEY = 'kanboard:lastProjectId';
export const DEFAULT_PROJECT_NAME = '未命名白板';

export const readProjectIdFromUrl = (): string | null => {
  const value = new URLSearchParams(window.location.search).get('project');
  return value !== null && value.trim().length > 0 ? value : null;
};

/** 记住上次打开的项目（团队待办不记入）并把地址栏同步成 ?project=<id>。 */
export const rememberProject = (projectId: string, pushHistory: boolean): void => {
  if (projectId !== TEAM_TODO_PROJECT_ID) {
    window.localStorage.setItem(LAST_PROJECT_STORAGE_KEY, projectId);
  }
  const url = new URL(window.location.href);
  url.searchParams.set('project', projectId);
  if (pushHistory) {
    window.history.pushState(null, '', url);
  } else {
    window.history.replaceState(null, '', url);
  }
};

/** 读取项目；不存在（404）时返回 null，供调用方回落到其他项目。 */
export const fetchProjectOrNull = async (projectId: string): Promise<ProjectDetail | null> => {
  try {
    return await fetchProject(projectId);
  } catch (error) {
    if (error instanceof HttpError && error.status === 404) {
      return null;
    }
    throw error;
  }
};

/** 最近更新的项目；一个都没有就自动新建一个默认项目。 */
export const openLatestOrCreate = async (): Promise<ProjectDetail> => {
  const projects = await listProjects();
  const latest = projects[0];
  if (latest !== undefined) {
    const detail = await fetchProjectOrNull(latest.id);
    if (detail !== null) {
      return detail;
    }
  }
  const created = await createProject(DEFAULT_PROJECT_NAME);
  const detail = await fetchProjectOrNull(created.id);
  if (detail === null) {
    throw new Error('新建项目后读取失败');
  }
  return detail;
};

/** 裸 / 访问时的落地顺序：URL 参数 → 上次打开的项目 → 最近更新的项目 → 自动新建。 */
export const openInitialProject = async (): Promise<ProjectDetail> => {
  const candidates: string[] = [];
  const fromUrl = readProjectIdFromUrl();
  if (fromUrl !== null) {
    candidates.push(fromUrl);
  }
  const remembered = window.localStorage.getItem(LAST_PROJECT_STORAGE_KEY);
  if (remembered !== null && !candidates.includes(remembered)) {
    candidates.push(remembered);
  }

  for (const candidate of candidates) {
    const detail = await fetchProjectOrNull(candidate);
    if (detail !== null) {
      return detail;
    }
  }
  return await openLatestOrCreate();
};
