import { CaptureUpdateAction, reconcileElements } from '@excalidraw/excalidraw';
import type { OrderedExcalidrawElement } from '@excalidraw/excalidraw/element/types';
import type { AppState, BinaryFileData, BinaryFiles, ExcalidrawImperativeAPI } from '@excalidraw/excalidraw/types';
import {
  CLIENT_SCENE_THROTTLE_MS,
  SOCKET_EVENTS,
  parsePointerUpdatePayload,
  parseSceneUpdatePayload,
  sanitizeAppState,
  type JoinProjectResult,
  type PersistedAppState,
  type SceneElement,
} from '@kanboard/shared';
import { useCallback, useEffect, useRef } from 'react';
import { io, type Socket } from 'socket.io-client';
import { collectFileIds, elementSignature, toSceneAppState } from '../scene';
import { useFollow } from './useFollow';
import { usePointers } from './usePointers';

/** reconcileElements 的远端元素参数是品牌类型，用 Parameters 取出避免深层导入。 */
type RemoteElements = Parameters<typeof reconcileElements>[1];

interface SceneSnapshot {
  projectId: string;
  elements: readonly OrderedExcalidrawElement[];
  appState: AppState;
  files: BinaryFiles;
}

export interface UseSyncOptions {
  api: ExcalidrawImperativeAPI | null;
  /** 身份未确认（/api/me 尚未返回）前不建立连接。 */
  enabled: boolean;
  showCursors: boolean;
  uploadPendingFiles: (projectId: string, files: BinaryFiles) => Promise<void>;
  fetchMissingFiles: (fileIds: readonly string[], presentIds: ReadonlySet<string>) => Promise<BinaryFileData[]>;
}

export interface UseSync {
  /** 直接挂到 Excalidraw 的 onChange。 */
  handleChange: (elements: readonly OrderedExcalidrawElement[], appState: AppState, files: BinaryFiles) => void;
  /** 直接挂到 Excalidraw 的 onPointerUpdate。 */
  handlePointerUpdate: ReturnType<typeof usePointers>['handlePointerUpdate'];
  /** 绑定当前项目并加入房间；断线重连时会自动重新加入。 */
  joinProject: (projectId: string) => void;
  /** 离开当前房间（切换项目前调用），离开前会把未广播的改动补发。 */
  leaveProject: () => Promise<void>;
}

export function useSync({
  api,
  enabled,
  showCursors,
  uploadPendingFiles,
  fetchMissingFiles,
}: UseSyncOptions): UseSync {
  const apiRef = useRef<ExcalidrawImperativeAPI | null>(null);
  const socketRef = useRef<Socket | null>(null);
  const projectIdRef = useRef('');
  /** 只有收到 join-project 应答（已与房间对齐）之后才允许广播。 */
  const readyRef = useRef(false);
  const signaturesRef = useRef(new Map<string, string>());
  const appStateSignatureRef = useRef('');
  const latestRef = useRef<SceneSnapshot | null>(null);
  const sceneTimerRef = useRef<number | null>(null);

  const { handlePointerUpdate, applyRemotePointer, resetPointers } = usePointers({
    api,
    showCursors,
    socketRef,
    readyRef,
  });

  const { attachFollowListeners, resyncFollow, resetFollow } = useFollow({ api, socketRef, readyRef });

  useEffect(() => {
    apiRef.current = api;
  }, [api]);

  const loadMissingFiles = useCallback(
    (elements: readonly SceneElement[]): void => {
      const currentApi = apiRef.current;
      const ids = collectFileIds(elements);
      if (currentApi === null || ids.length === 0) {
        return;
      }
      const present = new Set(Object.keys(currentApi.getFiles()));
      void fetchMissingFiles(ids, present)
        .then((files) => {
          if (files.length > 0) {
            apiRef.current?.addFiles(files);
          }
        })
        .catch((error: unknown) => {
          console.error('[sync] 远端图片补拉失败', error);
        });
    },
    [fetchMissingFiles],
  );

  /** 远端合并：reconcile 后以 NEVER 写入，不污染撤销栈；同时更新本地签名避免回声。 */
  const applyRemoteScene = useCallback(
    (remote: readonly SceneElement[], remoteAppState: PersistedAppState | undefined): void => {
      const currentApi = apiRef.current;
      if (currentApi === null || (remote.length === 0 && remoteAppState === undefined)) {
        return;
      }
      const local = currentApi.getSceneElements();
      const merged =
        remote.length > 0
          ? reconcileElements(local, remote as unknown as RemoteElements, currentApi.getAppState())
          : local;
      for (const element of remote) {
        signaturesRef.current.set(element.id, elementSignature(element));
      }
      if (remoteAppState !== undefined) {
        appStateSignatureRef.current = JSON.stringify(remoteAppState);
      }
      currentApi.updateScene({
        elements: merged,
        ...(remoteAppState !== undefined ? { appState: toSceneAppState(remoteAppState) } : {}),
        captureUpdate: CaptureUpdateAction.NEVER,
      });
      loadMissingFiles(remote);
    },
    [loadMissingFiles],
  );

  const sendSceneUpdate = useCallback(async (): Promise<void> => {
    const latest = latestRef.current;
    const socket = socketRef.current;
    if (latest === null || socket === null || !readyRef.current || !socket.connected) {
      return;
    }
    if (latest.projectId !== projectIdRef.current) {
      return;
    }
    const changed: SceneElement[] = latest.elements.filter(
      (element) => signaturesRef.current.get(element.id) !== elementSignature(element),
    );
    const appState = sanitizeAppState(latest.appState);
    const appStateSignature = JSON.stringify(appState);
    const appStateChanged = appStateSignature !== appStateSignatureRef.current;
    if (changed.length === 0 && !appStateChanged) {
      return;
    }
    try {
      // 图片必须先落盘，引用它的元素才能广播，否则远端会拉到 404
      await uploadPendingFiles(latest.projectId, latest.files);
    } catch (error) {
      console.error('[sync] 图片上传失败，本次增量不广播', error);
      return;
    }
    if (socketRef.current !== socket || !readyRef.current) {
      return;
    }
    socket.emit(SOCKET_EVENTS.sceneUpdate, {
      elements: changed,
      appState: appStateChanged ? appState : undefined,
    });
    for (const element of changed) {
      signaturesRef.current.set(element.id, elementSignature(element));
    }
    if (appStateChanged) {
      appStateSignatureRef.current = appStateSignature;
    }
  }, [uploadPendingFiles]);

  const handleChange = useCallback(
    (elements: readonly OrderedExcalidrawElement[], appState: AppState, files: BinaryFiles): void => {
      const projectId = projectIdRef.current;
      if (projectId === '') {
        return;
      }
      latestRef.current = { projectId, elements, appState, files };
      if (sceneTimerRef.current !== null) {
        return;
      }
      // 节流：一批连续变更只在尾沿发一次
      sceneTimerRef.current = window.setTimeout(() => {
        sceneTimerRef.current = null;
        void sendSceneUpdate();
      }, CLIENT_SCENE_THROTTLE_MS);
    },
    [sendSceneUpdate],
  );

  const joinActiveProject = useCallback((): void => {
    const socket = socketRef.current;
    const projectId = projectIdRef.current;
    if (socket === null || projectId === '' || !socket.connected) {
      return;
    }
    // 身份由服务端从网关请求头解析，这里不再上报昵称
    socket.emit(SOCKET_EVENTS.joinProject, { projectId }, (result: JoinProjectResult | null) => {
      if (result === null || projectIdRef.current !== projectId) {
        return;
      }
      readyRef.current = true;
      applyRemoteScene(result.elements, result.appState);
      resyncFollow();
    });
  }, [applyRemoteScene, resyncFollow]);

  const resetRoomState = useCallback((): void => {
    readyRef.current = false;
    signaturesRef.current.clear();
    appStateSignatureRef.current = '';
    latestRef.current = null;
    if (sceneTimerRef.current !== null) {
      window.clearTimeout(sceneTimerRef.current);
      sceneTimerRef.current = null;
    }
    resetPointers();
    resetFollow();
  }, [resetFollow, resetPointers]);

  const joinProject = useCallback(
    (projectId: string): void => {
      resetRoomState();
      projectIdRef.current = projectId;
      joinActiveProject();
    },
    [joinActiveProject, resetRoomState],
  );

  const leaveProject = useCallback(async (): Promise<void> => {
    if (projectIdRef.current === '') {
      return;
    }
    await sendSceneUpdate();
    socketRef.current?.emit(SOCKET_EVENTS.leaveProject);
    projectIdRef.current = '';
    resetRoomState();
  }, [resetRoomState, sendSceneUpdate]);

  // 连接只在身份确认后建立一次；其余状态一律走 ref，避免频繁重连
  useEffect(() => {
    if (!enabled) {
      return;
    }
    const socket = io();
    socketRef.current = socket;

    // 每次 connect（含息屏 / 切 Wi-Fi 后的自动重连）都重新 join 并全量对齐
    socket.on('connect', joinActiveProject);
    socket.on(SOCKET_EVENTS.sceneUpdate, (payload: unknown) => {
      const parsed = parseSceneUpdatePayload(payload);
      if (parsed !== null) {
        applyRemoteScene(parsed.elements, parsed.appState);
      }
    });
    socket.on(SOCKET_EVENTS.pointerUpdate, (payload: unknown) => {
      const parsed = parsePointerUpdatePayload(payload);
      if (parsed !== null) {
        applyRemotePointer(parsed);
      }
    });
    const detachFollow = attachFollowListeners(socket);

    return () => {
      detachFollow();
      socket.removeAllListeners();
      socket.disconnect();
      socketRef.current = null;
      readyRef.current = false;
    };
  }, [enabled, applyRemotePointer, applyRemoteScene, attachFollowListeners, joinActiveProject]);

  // 页面隐藏 / 关闭前把未广播的改动补发，避免 80ms 节流窗口内的改动丢失
  useEffect(() => {
    const flush = (): void => {
      void sendSceneUpdate();
    };
    const handleVisibilityChange = (): void => {
      if (document.visibilityState === 'hidden') {
        flush();
      }
    };
    document.addEventListener('visibilitychange', handleVisibilityChange);
    window.addEventListener('pagehide', flush);
    return () => {
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      window.removeEventListener('pagehide', flush);
    };
  }, [sendSceneUpdate]);

  return { handleChange, handlePointerUpdate, joinProject, leaveProject };
}
