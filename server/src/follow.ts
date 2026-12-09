import { SOCKET_EVENTS } from '@kanboard/shared';
import {
  parseFollowRequestInput,
  parseViewportUpdateInput,
  type FollowStatePayload,
  type ViewportPayload,
} from '@kanboard/shared/follow';
import type { Server, Socket } from 'socket.io';

/** 房间内的跟随关系：纯内存，成员离开或断线即失效。 */
export interface FollowRelations {
  /** 跟随者 socketId → 被跟随者 socketId */
  readonly targetOf: Map<string, string>;
  /** 被跟随者 socketId → 跟随者集合 */
  readonly followersOf: Map<string, Set<string>>;
}

export const createFollowRelations = (): FollowRelations => ({
  targetOf: new Map(),
  followersOf: new Map(),
});

/** 告诉被跟随者「现在有哪些人在跟随你」，它据此决定是否广播视角。 */
const emitFollowState = (io: Server, relations: FollowRelations, targetId: string): void => {
  const followers = Array.from(relations.followersOf.get(targetId) ?? []);
  const payload: FollowStatePayload = { followers };
  io.to(targetId).emit(SOCKET_EVENTS.followState, payload);
};

/** 解除某个跟随者的关系，并刷新被跟随者一侧的状态。 */
const detachFollower = (io: Server, relations: FollowRelations, followerId: string): void => {
  const targetId = relations.targetOf.get(followerId);
  if (targetId === undefined) {
    return;
  }
  relations.targetOf.delete(followerId);
  const followers = relations.followersOf.get(targetId);
  if (followers === undefined) {
    return;
  }
  followers.delete(followerId);
  if (followers.size === 0) {
    relations.followersOf.delete(targetId);
  }
  emitFollowState(io, relations, targetId);
};

/** 成员离开房间 / 断线时解除它的双向跟随关系。 */
export const clearFollowRelations = (io: Server, relations: FollowRelations, socketId: string): void => {
  detachFollower(io, relations, socketId);
  const followers = relations.followersOf.get(socketId);
  if (followers === undefined) {
    return;
  }
  relations.followersOf.delete(socketId);
  // 被跟随者从 collaborators 中消失后，跟随者会由 Excalidraw 自动退出跟随
  for (const followerId of followers) {
    relations.targetOf.delete(followerId);
  }
};

export const handleFollowRequest = (
  io: Server,
  socket: Socket,
  relations: FollowRelations,
  members: ReadonlySet<string>,
  payload: unknown,
): void => {
  const parsed = parseFollowRequestInput(payload);
  if (parsed === null) {
    return;
  }
  // 一个人同时只能跟随一个目标：先解除旧关系
  detachFollower(io, relations, socket.id);
  const { targetSocketId } = parsed;
  if (targetSocketId === null || targetSocketId === socket.id || !members.has(targetSocketId)) {
    return;
  }
  // 拒绝双向跟随，否则两边会互相套用视角形成回声
  if (relations.targetOf.get(targetSocketId) === socket.id) {
    return;
  }
  relations.targetOf.set(socket.id, targetSocketId);
  const followers = relations.followersOf.get(targetSocketId) ?? new Set<string>();
  followers.add(socket.id);
  relations.followersOf.set(targetSocketId, followers);
  emitFollowState(io, relations, targetSocketId);
};

/** 视角只中继给跟随者，且不写库、不进房间权威状态。 */
export const handleViewportUpdate = (
  io: Server,
  socket: Socket,
  relations: FollowRelations,
  payload: unknown,
): void => {
  const followers = relations.followersOf.get(socket.id);
  if (followers === undefined || followers.size === 0) {
    return;
  }
  const parsed = parseViewportUpdateInput(payload);
  if (parsed === null) {
    return;
  }
  const broadcast: ViewportPayload = { socketId: socket.id, ...parsed };
  for (const followerId of followers) {
    io.to(followerId).emit(SOCKET_EVENTS.viewportUpdate, broadcast);
  }
};
