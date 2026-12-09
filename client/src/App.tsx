import { CaptureUpdateAction, Excalidraw } from '@excalidraw/excalidraw';
import type { ExcalidrawImperativeAPI, UIOptions } from '@excalidraw/excalidraw/types';
import { TEAM_TODO_PROJECT_ID, type AuthIdentity, type ProjectDetail } from '@kanboard/shared';
import { useCallback, useEffect, useRef, useState } from 'react';
import { HttpError, createProject, deleteProject, fetchMe, fetchProject, renameProject } from './api';
import { BoardMenu } from './components/BoardMenu';
import { ProjectsModal } from './components/ProjectsModal';
import { TopRightBar } from './components/TopRightBar';
import { useFiles } from './hooks/useFiles';
import { useSync } from './hooks/useSync';
import {
  LAST_PROJECT_STORAGE_KEY,
  fetchProjectOrNull,
  openInitialProject,
  openLatestOrCreate,
  readProjectIdFromUrl,
  rememberProject,
} from './landing';
import { toExcalidrawElements, toSceneAppState } from './scene';

/** 场景一律通过 updateScene 原地切换，因此 initialData 固定为空画布。 */
const EMPTY_INITIAL_DATA = { elements: [], appState: {} };

/** 隐藏「保存到本地」「重置画布」，保留打开本地文件与导出图片。 */
const UI_OPTIONS: Partial<UIOptions> = {
  canvasActions: {
    changeViewBackgroundColor: true,
    clearCanvas: false,
    export: { saveFileToDisk: true },
    loadScene: true,
    saveAsImage: true,
    saveToActiveFile: false,
  },
};

const toMessage = (error: unknown): string => (error instanceof Error ? error.message : '未知错误');

type Phase = 'loading' | 'ready' | 'error';

export function App() {
  const [api, setApi] = useState<ExcalidrawImperativeAPI | null>(null);
  const [phase, setPhase] = useState<Phase>('loading');
  const [errorMessage, setErrorMessage] = useState('');
  const [projectName, setProjectName] = useState('');
  const [activeProjectId, setActiveProjectId] = useState('');
  const [notice, setNotice] = useState('');
  const [projectsOpen, setProjectsOpen] = useState(false);
  const [identity, setIdentity] = useState<AuthIdentity | null>(null);
  const [showCursors, setShowCursors] = useState(true);

  const { uploadPendingFiles, loadProjectFiles, fetchMissingFiles, resetFiles } = useFiles();
  const { handleChange, handlePointerUpdate, joinProject, leaveProject } = useSync({
    api,
    enabled: identity !== null,
    showCursors,
    uploadPendingFiles,
    fetchMissingFiles,
  });

  const activeIdRef = useRef('');
  const switchingRef = useRef(false);
  const initRef = useRef<Promise<void> | null>(null);

  const applyProject = useCallback(
    async (detail: ProjectDetail, pushHistory: boolean): Promise<void> => {
      if (api === null) {
        return;
      }
      // 切换顺序：离开旧房间（补发未广播改动）→ 载入新项目 → 清撤销栈 → 换场景 → 同步地址栏 → 加入新房间
      await leaveProject();
      resetFiles();
      const files = await loadProjectFiles(detail.files);

      api.history.clear();
      api.updateScene({
        elements: toExcalidrawElements(detail.elements),
        appState: toSceneAppState(detail.appState),
        captureUpdate: CaptureUpdateAction.NEVER,
      });
      const fileList = Object.values(files);
      if (fileList.length > 0) {
        api.addFiles(fileList);
      }

      activeIdRef.current = detail.id;
      setActiveProjectId(detail.id);
      setProjectName(detail.name);
      setNotice('');
      setPhase('ready');
      rememberProject(detail.id, pushHistory);
      joinProject(detail.id);
    },
    [api, joinProject, leaveProject, loadProjectFiles, resetFiles],
  );

  const switchProject = useCallback(
    async (projectId: string, pushHistory: boolean): Promise<void> => {
      if (switchingRef.current || projectId === activeIdRef.current) {
        return;
      }
      switchingRef.current = true;
      try {
        await applyProject(await fetchProject(projectId), pushHistory);
      } catch (error) {
        console.error('[whiteboard] 切换项目失败', error);
        setNotice(error instanceof HttpError && error.status === 404 ? '该项目已不存在' : '切换失败，请重试');
      } finally {
        switchingRef.current = false;
      }
    },
    [applyProject],
  );

  useEffect(() => {
    let cancelled = false;
    if (api !== null) {
      // 复用同一个初始化 Promise，避免 StrictMode 二次挂载时重复创建默认项目
      initRef.current ??= (async (): Promise<void> => {
        // 先确认网关身份（未登录时 /api/me 返回 401），再打开项目
        setIdentity(await fetchMe());
        await applyProject(await openInitialProject(), false);
      })();
      void initRef.current.catch((error: unknown) => {
        console.error('[whiteboard] 初始化失败', error);
        if (!cancelled) {
          setPhase('error');
          setErrorMessage(
            error instanceof HttpError && error.status === 401 ? '登录已过期，请刷新页面重新登录' : toMessage(error),
          );
        }
      });
    }
    return () => {
      cancelled = true;
    };
  }, [api, applyProject]);

  // 浏览器前进 / 后退：按地址栏里的项目原地切换，不整页刷新
  useEffect(() => {
    const handlePopState = (): void => {
      const projectId = readProjectIdFromUrl();
      if (projectId !== null) {
        void switchProject(projectId, false);
      }
    };
    window.addEventListener('popstate', handlePopState);
    return () => {
      window.removeEventListener('popstate', handlePopState);
    };
  }, [switchProject]);

  const handleToggleTodo = useCallback((): void => {
    if (activeProjectId !== TEAM_TODO_PROJECT_ID) {
      void switchProject(TEAM_TODO_PROJECT_ID, true);
      return;
    }
    void (async (): Promise<void> => {
      try {
        const previous = window.localStorage.getItem(LAST_PROJECT_STORAGE_KEY);
        const detail = previous !== null ? await fetchProjectOrNull(previous) : null;
        await applyProject(detail ?? (await openLatestOrCreate()), true);
      } catch (error) {
        console.error('[whiteboard] 切回白板失败', error);
        setNotice('切回白板失败，请重试');
      }
    })();
  }, [activeProjectId, applyProject, switchProject]);

  const handleOpenProject = useCallback(
    async (projectId: string): Promise<void> => {
      setProjectsOpen(false);
      await switchProject(projectId, true);
    },
    [switchProject],
  );

  const handleCreateProject = useCallback(
    async (name: string): Promise<void> => {
      const created = await createProject(name);
      setProjectsOpen(false);
      await switchProject(created.id, true);
    },
    [switchProject],
  );

  const handleRenameProject = useCallback(async (projectId: string, name: string): Promise<void> => {
    const renamed = await renameProject(projectId, name);
    if (projectId === activeIdRef.current) {
      setProjectName(renamed.name);
    }
  }, []);

  const handleDeleteProject = useCallback(
    async (projectId: string): Promise<void> => {
      await deleteProject(projectId);
      if (projectId !== activeIdRef.current) {
        return;
      }
      // 删掉的正是当前项目：落到最近更新的项目，一个都没有就自动新建
      await applyProject(await openLatestOrCreate(), true);
    },
    [applyProject],
  );

  const handleOpenProjects = useCallback((): void => {
    setProjectsOpen(true);
  }, []);

  const handleCloseProjects = useCallback((): void => {
    setProjectsOpen(false);
  }, []);

  const handleToggleCursors = useCallback((): void => {
    setShowCursors((current) => !current);
  }, []);

  return (
    <div className="whiteboard">
      <Excalidraw
        excalidrawAPI={setApi}
        initialData={EMPTY_INITIAL_DATA}
        onChange={handleChange}
        onPointerUpdate={handlePointerUpdate}
        name={projectName}
        langCode="zh-CN"
        UIOptions={UI_OPTIONS}
        renderTopRightUI={() => (
          <TopRightBar
            isTodo={activeProjectId === TEAM_TODO_PROJECT_ID}
            disabled={phase !== 'ready'}
            notice={notice}
            showCursors={showCursors}
            displayName={identity?.displayName ?? ''}
            onToggleTodo={handleToggleTodo}
            onToggleCursors={handleToggleCursors}
          />
        )}
      >
        <BoardMenu api={api} projectName={projectName} onOpenProjects={handleOpenProjects} />
      </Excalidraw>

      {phase === 'loading' && <div className="app-overlay">正在加载白板…</div>}
      {phase === 'error' && <div className="app-overlay">加载失败：{errorMessage}</div>}
      {projectsOpen && (
        <ProjectsModal
          currentProjectId={activeProjectId}
          onClose={handleCloseProjects}
          onOpen={handleOpenProject}
          onCreate={handleCreateProject}
          onRename={handleRenameProject}
          onDelete={handleDeleteProject}
        />
      )}
    </div>
  );
}
