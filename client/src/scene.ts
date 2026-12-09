import type { ExcalidrawElement } from '@excalidraw/excalidraw/element/types';
import type { PersistedAppState, SceneElement } from '@kanboard/shared';

export const DEFAULT_BACKGROUND_COLOR = '#ffffff';
export const DEFAULT_GRID_SIZE = 20;
export const DEFAULT_GRID_STEP = 5;

/**
 * 服务端保存的是 Excalidraw 自己生成的元素 JSON，这里在边界做一次类型断言；
 * 交回 Excalidraw 后由其内部 restore 负责补齐与修复字段。
 */
export const toExcalidrawElements = (elements: readonly SceneElement[]): readonly ExcalidrawElement[] =>
  elements as unknown as readonly ExcalidrawElement[];

/**
 * updateScene 的 appState 只接受画布级共享属性（viewBackgroundColor / gridSize / gridStep），
 * 因此不会覆盖本地视角；缺失项回落默认值，避免上一个项目的画布属性残留。
 */
export const toSceneAppState = (appState: PersistedAppState) => ({
  viewBackgroundColor: appState.viewBackgroundColor ?? DEFAULT_BACKGROUND_COLOR,
  gridSize: appState.gridSize ?? DEFAULT_GRID_SIZE,
  gridStep: appState.gridStep ?? DEFAULT_GRID_STEP,
});

/** 同步签名：必须同时比较 version 与 versionNonce，只比 version 会漏掉同版本的不同改动。 */
export const elementSignature = (element: { version: number; versionNonce: number }): string =>
  `${element.version}:${element.versionNonce}`;

/** 收集元素引用的图片 id，用于按需补拉远端图片。 */
export const collectFileIds = (elements: readonly SceneElement[]): string[] => {
  const ids = new Set<string>();
  for (const element of elements) {
    if (typeof element.fileId === 'string' && element.fileId.length > 0) {
      ids.add(element.fileId);
    }
  }
  return [...ids];
};
