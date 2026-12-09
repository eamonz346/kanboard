import {
  SERVER_FLUSH_DEBOUNCE_MS,
  SOCKET_EVENTS,
  isNewerElement,
  parseJoinProjectPayload,
  parsePointerUpdateInput,
  parseSceneUpdatePayload,
  sanitizeAppState,
  sanitizeElements,
  type AuthIdentity,
  type JoinProjectResult,
  type PersistedAppState,
  type PointerUpdatePayload,
  type SceneElement,
} from '@kanboard/shared';
import type { Server, Socket } from 'socket.io';
import { resolveIdentity } from './auth.js';
import { db } from './db.js';
import {
  clearFollowRelations,
  createFollowRelations,
  handleFollowRequest,
  handleViewportUpdate,
  type FollowRelations,
} from './follow.js';

interface ProjectRow {
  id: string;
  elements_json: string;
  app_state_json: string;
  version: number;
  deleted_at: number | null;
}

/** 活跃房间的权威画布状态：内存实时合并，防抖写库。 */
interface RoomState {
  projectId: string;
  elements: Map<string, SceneElement>;
  appState: PersistedAppState;
  version: number;
  members: Set<string>;
  /** 跟随关系（纯内存，不落盘）。 */
  follow: FollowRelations;
  dirty: boolean;
  timer: NodeJS.Timeout | null;
}

const rooms = new Map<string, RoomState>();
/** 连接身份在握手阶段由网关请求头确定，连接存续期间不再变化。 */
const identities = new WeakMap<Socket, AuthIdentity>();

const displayNameOf = (socket: Socket): string => identities.get(socket)?.displayName ?? '';

const parseJson = (raw: string): unknown => {
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return null;
  }
};

const selectProject = db.prepare<[string], ProjectRow>(
  'SELECT id, elements_json, app_state_json, version, deleted_at FROM projects WHERE id = ?',
);

const updateProject = db.prepare(
  'UPDATE projects SET elements_json = ?, app_state_json = ?, version = ?, updated_at = ? WHERE id = ?',
);

/** 房间首次有成员加入时从 SQLite 载入。 */
const loadRoom = (projectId: string): RoomState | null => {
  const row = selectProject.get(projectId);
  if (row === undefined || row.deleted_at !== null) {
    return null;
  }
  const elements = sanitizeElements(parseJson(row.elements_json));
  const room: RoomState = {
    projectId,
    elements: new Map(elements.map((element) => [element.id, element])),
    appState: sanitizeAppState(parseJson(row.app_state_json)),
    version: row.version,
    members: new Set(),
    follow: createFollowRelations(),
    dirty: false,
    timer: null,
  };
  rooms.set(projectId, room);
  return room;
};

const flushRoom = (room: RoomState): void => {
  if (room.timer !== null) {
    clearTimeout(room.timer);
    room.timer = null;
  }
  if (!room.dirty) {
    return;
  }
  room.version += 1;
  updateProject.run(
    JSON.stringify(Array.from(room.elements.values())),
    JSON.stringify(room.appState),
    room.version,
    Date.now(),
    room.projectId,
  );
  room.dirty = false;
};

const scheduleFlush = (room: RoomState): void => {
  room.dirty = true;
  if (room.timer !== null) {
    clearTimeout(room.timer);
  }
  room.timer = setTimeout(() => {
    room.timer = null;
    flushRoom(room);
  }, SERVER_FLUSH_DEBOUNCE_MS);
};

const leaveRoom = (io: Server, socket: Socket, projectId: string): void => {
  const room = rooms.get(projectId);
  socket.leave(projectId);
  if (room === undefined) {
    return;
  }
  room.members.delete(socket.id);
  clearFollowRelations(io, room.follow, socket.id);
  const farewell: PointerUpdatePayload = {
    socketId: socket.id,
    username: displayNameOf(socket),
    pointer: null,
    button: 'up',
    selectedElementIds: [],
  };
  socket.to(projectId).emit(SOCKET_EVENTS.pointerUpdate, farewell);
  if (room.members.size > 0) {
    return;
  }
  // 最后一位成员离开：清掉幽灵元素后立刻刷盘，并释放房间内存
  for (const [id, element] of room.elements) {
    if (element.isDeleted === true) {
      room.elements.delete(id);
    }
  }
  room.dirty = true;
  flushRoom(room);
  rooms.delete(projectId);
};

export function attachSocketServer(io: Server): void {
  // 握手阶段强制校验网关身份：没有 Remote-User 的连接直接拒绝，不进入任何房间
  io.use((socket: Socket, next: (error?: Error) => void) => {
    const identity = resolveIdentity(socket.handshake.headers);
    if (identity === null) {
      next(new Error('unauthorized'));
      return;
    }
    identities.set(socket, identity);
    next();
  });

  io.on('connection', (socket: Socket) => {
    let joinedProjectId: string | null = null;

    const leaveCurrent = (): void => {
      if (joinedProjectId === null) {
        return;
      }
      leaveRoom(io, socket, joinedProjectId);
      joinedProjectId = null;
    };

    socket.on(SOCKET_EVENTS.joinProject, (payload: unknown, ack?: (result: JoinProjectResult | null) => void) => {
      const parsed = parseJoinProjectPayload(payload);
      if (parsed === null) {
        ack?.(null);
        return;
      }
      if (joinedProjectId !== null && joinedProjectId !== parsed.projectId) {
        leaveCurrent();
      }
      const room = rooms.get(parsed.projectId) ?? loadRoom(parsed.projectId);
      if (room === null) {
        ack?.(null);
        return;
      }
      socket.join(parsed.projectId);
      room.members.add(socket.id);
      joinedProjectId = parsed.projectId;
      // 立即向该连接下发房间当前全量画布
      const result: JoinProjectResult = {
        elements: Array.from(room.elements.values()),
        appState: room.appState,
      };
      ack?.(result);
    });

    socket.on(SOCKET_EVENTS.leaveProject, () => {
      leaveCurrent();
    });

    socket.on(SOCKET_EVENTS.sceneUpdate, (payload: unknown) => {
      if (joinedProjectId === null) {
        return;
      }
      const parsed = parseSceneUpdatePayload(payload);
      const room = rooms.get(joinedProjectId);
      if (parsed === null || room === undefined) {
        return;
      }
      const accepted: SceneElement[] = [];
      for (const element of parsed.elements) {
        const current = room.elements.get(element.id);
        if (current === undefined || isNewerElement(element, current)) {
          room.elements.set(element.id, element);
          accepted.push(element);
        }
      }
      if (parsed.appState !== undefined) {
        room.appState = parsed.appState;
      }
      if (accepted.length === 0 && parsed.appState === undefined) {
        return;
      }
      scheduleFlush(room);
      socket.to(joinedProjectId).emit(SOCKET_EVENTS.sceneUpdate, {
        elements: accepted,
        appState: parsed.appState,
      });
    });

    socket.on(SOCKET_EVENTS.pointerUpdate, (payload: unknown) => {
      if (joinedProjectId === null) {
        return;
      }
      const parsed = parsePointerUpdateInput(payload);
      if (parsed === null) {
        return;
      }
      const broadcast: PointerUpdatePayload = {
        socketId: socket.id,
        username: displayNameOf(socket),
        pointer: parsed.pointer,
        button: parsed.button,
        selectedElementIds: parsed.selectedElementIds,
      };
      socket.to(joinedProjectId).emit(SOCKET_EVENTS.pointerUpdate, broadcast);
    });

    socket.on(SOCKET_EVENTS.followRequest, (payload: unknown) => {
      const room = joinedProjectId === null ? undefined : rooms.get(joinedProjectId);
      if (room !== undefined) {
        handleFollowRequest(io, socket, room.follow, room.members, payload);
      }
    });

    socket.on(SOCKET_EVENTS.viewportUpdate, (payload: unknown) => {
      const room = joinedProjectId === null ? undefined : rooms.get(joinedProjectId);
      if (room !== undefined) {
        handleViewportUpdate(io, socket, room.follow, payload);
      }
    });

    socket.on('disconnect', () => {
      leaveCurrent();
    });
  });
}

/** 进程退出前把所有脏房间立刻刷盘。 */
export function flushAllRooms(): void {
  for (const room of rooms.values()) {
    flushRoom(room);
  }
}
