import { CaptureUpdateAction } from '@excalidraw/excalidraw';
import type {
  ExcalidrawImperativeAPI,
  NormalizedZoomValue,
  OnUserFollowedPayload,
  Zoom,
} from '@excalidraw/excalidraw/types';
import { SOCKET_EVENTS } from '@kanboard/shared';
import {
  CLIENT_VIEWPORT_THROTTLE_MS,
  parseFollowStatePayload,
  parseViewportPayload,
  type FollowStatePayload,
  type ViewportPayload,
  type ViewportUpdateInput,
} from '@kanboard/shared/follow';
import { useCallback, useEffect, useRef } from 'react';
import type { Socket } from 'socket.io-client';

export interface UseFollowOptions {
  api: ExcalidrawImperativeAPI | null;
  socketRef: { readonly current: Socket | null };
  /** 只有加入房间并与房间对齐之后才允许发送。 */
  readyRef: { readonly current: boolean };
}

export interface UseFollow {
  /** 订阅 follow-state / viewport-update，返回解绑函数。 */
  attachFollowListeners: (socket: Socket) => () => void;
  /** 重连后重新登记跟随关系（服务端关系已随断线清空）。 */
  resyncFollow: () => void;
  /** 切换项目 / 离开房间时清空本地跟随状态。 */
  resetFollow: () => void;
}

/**
 * Excalidraw 的「跟随」只负责 UI 与事件：点协作者头像进入跟随态后，
 * 视角同步必须由宿主实现。这里补上这一半：被跟随者广播视角，跟随者套用视角。
 */
export function useFollow({ api, socketRef, readyRef }: UseFollowOptions): UseFollow {
  const apiRef = useRef<ExcalidrawImperativeAPI | null>(null);
  /** 我正在跟随的人；null 表示没有跟随任何人。 */
  const followingRef = useRef<string | null>(null);
  /** 正在跟随我的人。 */
  const followersRef = useRef<ReadonlySet<string>>(new Set());
  const pendingRef = useRef<ViewportUpdateInput | null>(null);
  const timerRef = useRef<number | null>(null);

  useEffect(() => {
    apiRef.current = api;
  }, [api]);

  /** 只有「有人跟随我」且「我自己没在跟随别人」时才广播，避免回声与链式互相跟随。 */
  const canBroadcast = useCallback((): boolean => {
    return followersRef.current.size > 0 && followingRef.current === null;
  }, []);

  const emitFollowRequest = useCallback((): void => {
    const socket = socketRef.current;
    if (socket === null || !readyRef.current || !socket.connected) {
      return;
    }
    socket.emit(SOCKET_EVENTS.followRequest, { targetSocketId: followingRef.current });
  }, [readyRef, socketRef]);

  const sendViewport = useCallback((): void => {
    const pending = pendingRef.current;
    pendingRef.current = null;
    const socket = socketRef.current;
    if (pending === null || socket === null || !readyRef.current || !socket.connected || !canBroadcast()) {
      return;
    }
    socket.emit(SOCKET_EVENTS.viewportUpdate, pending);
  }, [canBroadcast, readyRef, socketRef]);

  const handleUserFollow = useCallback(
    (payload: OnUserFollowedPayload): void => {
      followingRef.current = payload.action === 'FOLLOW' ? payload.userToFollow.socketId : null;
      emitFollowRequest();
    },
    [emitFollowRequest],
  );

  const handleScrollChange = useCallback(
    (scrollX: number, scrollY: number, zoom: Zoom): void => {
      if (!canBroadcast()) {
        return;
      }
      pendingRef.current = { scrollX, scrollY, zoom: zoom.value };
      if (timerRef.current !== null) {
        return;
      }
      // 节流：一批连续平移 / 缩放只在尾沿发一次
      timerRef.current = window.setTimeout(() => {
        timerRef.current = null;
        sendViewport();
      }, CLIENT_VIEWPORT_THROTTLE_MS);
    },
    [canBroadcast, sendViewport],
  );

  const applyFollowState = useCallback(
    (payload: FollowStatePayload): void => {
      followersRef.current = new Set(payload.followers);
      if (!canBroadcast()) {
        pendingRef.current = null;
        return;
      }
      // 有新的跟随者：立刻推一次当前视角，避免对方等到我下一次移动画布
      const state = apiRef.current?.getAppState();
      if (state === undefined) {
        return;
      }
      pendingRef.current = { scrollX: state.scrollX, scrollY: state.scrollY, zoom: state.zoom.value };
      sendViewport();
    },
    [canBroadcast, sendViewport],
  );

  const applyRemoteViewport = useCallback((payload: ViewportPayload): void => {
    const currentApi = apiRef.current;
    if (currentApi === null || followingRef.current !== payload.socketId) {
      return;
    }
    // updateScene 不经过 translateCanvas，因此不会像本地平移 / 缩放那样取消跟随
    currentApi.updateScene({
      appState: {
        scrollX: payload.scrollX,
        scrollY: payload.scrollY,
        zoom: { value: payload.zoom as NormalizedZoomValue },
      },
      captureUpdate: CaptureUpdateAction.NEVER,
    });
  }, []);

  const attachFollowListeners = useCallback(
    (socket: Socket): (() => void) => {
      const onFollowState = (payload: unknown): void => {
        const parsed = parseFollowStatePayload(payload);
        if (parsed !== null) {
          applyFollowState(parsed);
        }
      };
      const onViewportUpdate = (payload: unknown): void => {
        const parsed = parseViewportPayload(payload);
        if (parsed !== null) {
          applyRemoteViewport(parsed);
        }
      };
      socket.on(SOCKET_EVENTS.followState, onFollowState);
      socket.on(SOCKET_EVENTS.viewportUpdate, onViewportUpdate);
      return () => {
        socket.off(SOCKET_EVENTS.followState, onFollowState);
        socket.off(SOCKET_EVENTS.viewportUpdate, onViewportUpdate);
      };
    },
    [applyFollowState, applyRemoteViewport],
  );

  const resyncFollow = useCallback((): void => {
    // 断线期间服务端已清空关系：先忘掉旧的跟随者，再重新登记我在跟随谁
    followersRef.current = new Set();
    pendingRef.current = null;
    emitFollowRequest();
  }, [emitFollowRequest]);

  const resetFollow = useCallback((): void => {
    followingRef.current = null;
    followersRef.current = new Set();
    pendingRef.current = null;
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  // 通过官方 imperative API 订阅跟随与视角事件
  useEffect(() => {
    if (api === null) {
      return;
    }
    const unsubscribeFollow = api.onUserFollow(handleUserFollow);
    const unsubscribeScroll = api.onScrollChange(handleScrollChange);
    return () => {
      unsubscribeFollow();
      unsubscribeScroll();
    };
  }, [api, handleScrollChange, handleUserFollow]);

  return { attachFollowListeners, resyncFollow, resetFollow };
}
