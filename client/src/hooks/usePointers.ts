import type { Collaborator, ExcalidrawImperativeAPI, SocketId } from '@excalidraw/excalidraw/types';
import {
  CLIENT_POINTER_THROTTLE_MS,
  SOCKET_EVENTS,
  type PointerUpdateInput,
  type PointerUpdatePayload,
} from '@kanboard/shared';
import { useCallback, useEffect, useRef } from 'react';
import type { Socket } from 'socket.io-client';

interface PointerEventPayload {
  pointer: { x: number; y: number; tool: 'pointer' | 'laser' };
  button: 'up' | 'down';
}

export interface UsePointersOptions {
  api: ExcalidrawImperativeAPI | null;
  /** 关闭后只过滤远端 pointer 字段，选区仍然照常显示。 */
  showCursors: boolean;
  socketRef: { readonly current: Socket | null };
  /** 只有加入房间并与房间对齐之后才允许广播光标。 */
  readyRef: { readonly current: boolean };
}

export interface UsePointers {
  /** 直接挂到 Excalidraw 的 onPointerUpdate。 */
  handlePointerUpdate: (payload: PointerEventPayload) => void;
  /** 处理服务端广播的成员光标；pointer 为 null 表示该成员已离开房间。 */
  applyRemotePointer: (payload: PointerUpdatePayload) => void;
  /** 切换项目 / 离开房间时清空远端光标与待发队列。 */
  resetPointers: () => void;
}

export function usePointers({ api, showCursors, socketRef, readyRef }: UsePointersOptions): UsePointers {
  const apiRef = useRef<ExcalidrawImperativeAPI | null>(null);
  const showCursorsRef = useRef(showCursors);
  const pointersRef = useRef(new Map<string, PointerUpdatePayload>());
  const pendingRef = useRef<PointerUpdateInput | null>(null);
  const timerRef = useRef<number | null>(null);

  useEffect(() => {
    apiRef.current = api;
  }, [api]);

  /** 重建 collaborators：关闭「远程光标」时只过滤 pointer，选区照常显示。 */
  const applyCollaborators = useCallback((): void => {
    const currentApi = apiRef.current;
    if (currentApi === null) {
      return;
    }
    const collaborators = new Map<SocketId, Collaborator>();
    for (const [socketId, payload] of pointersRef.current) {
      const selectedElementIds: Record<string, true> = {};
      for (const id of payload.selectedElementIds) {
        selectedElementIds[id] = true;
      }
      collaborators.set(socketId as SocketId, {
        username: payload.username,
        button: payload.button,
        selectedElementIds,
        ...(showCursorsRef.current && payload.pointer !== null ? { pointer: payload.pointer } : {}),
      });
    }
    currentApi.updateScene({ collaborators });
  }, []);

  useEffect(() => {
    showCursorsRef.current = showCursors;
    applyCollaborators();
  }, [showCursors, applyCollaborators]);

  const handlePointerUpdate = useCallback(
    (payload: PointerEventPayload): void => {
      if (!readyRef.current) {
        return;
      }
      const currentApi = apiRef.current;
      pendingRef.current = {
        pointer: payload.pointer,
        button: payload.button,
        selectedElementIds: currentApi === null ? [] : Object.keys(currentApi.getAppState().selectedElementIds),
      };
      if (timerRef.current !== null) {
        return;
      }
      // 节流：一批连续移动只在尾沿发一次
      timerRef.current = window.setTimeout(() => {
        timerRef.current = null;
        const pending = pendingRef.current;
        pendingRef.current = null;
        const socket = socketRef.current;
        if (pending !== null && socket !== null && socket.connected) {
          socket.emit(SOCKET_EVENTS.pointerUpdate, pending);
        }
      }, CLIENT_POINTER_THROTTLE_MS);
    },
    [readyRef, socketRef],
  );

  const applyRemotePointer = useCallback(
    (payload: PointerUpdatePayload): void => {
      if (payload.pointer === null) {
        pointersRef.current.delete(payload.socketId);
      } else {
        pointersRef.current.set(payload.socketId, payload);
      }
      applyCollaborators();
    },
    [applyCollaborators],
  );

  const resetPointers = useCallback((): void => {
    pointersRef.current.clear();
    pendingRef.current = null;
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    applyCollaborators();
  }, [applyCollaborators]);

  return { handlePointerUpdate, applyRemotePointer, resetPointers };
}
