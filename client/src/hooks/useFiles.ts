import { getDataURL } from '@excalidraw/excalidraw';
import type { BinaryFileData, BinaryFiles } from '@excalidraw/excalidraw/types';
import type { FileMeta } from '@kanboard/shared';
import { useCallback, useRef } from 'react';
import { downloadFile, uploadFile } from '../api';

const dataUrlToBlob = async (dataURL: string): Promise<Blob> => {
  const response = await fetch(dataURL);
  return await response.blob();
};

export interface UseFiles {
  /** 上传尚未落盘的新图片；返回时保证这些 fileId 已在服务端可读。 */
  uploadPendingFiles: (projectId: string, files: BinaryFiles) => Promise<void>;
  /** 拉取项目已关联的图片二进制，转成 Excalidraw 可用的 files 结构。 */
  loadProjectFiles: (fileMetas: readonly FileMeta[]) => Promise<BinaryFiles>;
  /** 远端元素引用了本地没有的图片时，按需补拉（presentIds 里已有的不会重复拉）。 */
  fetchMissingFiles: (fileIds: readonly string[], presentIds: ReadonlySet<string>) => Promise<BinaryFileData[]>;
  /** 切换项目时清空去重缓存。 */
  resetFiles: () => void;
}

export function useFiles(): UseFiles {
  const uploadedIdsRef = useRef<Set<string>>(new Set());
  const inflightRef = useRef<Map<string, Promise<void>>>(new Map());
  const downloadsRef = useRef<Map<string, Promise<BinaryFileData | null>>>(new Map());

  const uploadPendingFiles = useCallback(async (projectId: string, files: BinaryFiles): Promise<void> => {
    const started: string[] = [];
    const tasks: Promise<void>[] = [];

    for (const [fileId, file] of Object.entries(files)) {
      if (uploadedIdsRef.current.has(fileId)) {
        continue;
      }
      const existing = inflightRef.current.get(fileId);
      if (existing) {
        tasks.push(existing);
        continue;
      }
      const task = (async (): Promise<void> => {
        const blob = await dataUrlToBlob(file.dataURL);
        await uploadFile(projectId, fileId, blob);
        uploadedIdsRef.current.add(fileId);
      })();
      inflightRef.current.set(fileId, task);
      started.push(fileId);
      tasks.push(task);
    }

    if (tasks.length === 0) {
      return;
    }

    try {
      await Promise.all(tasks);
    } finally {
      // 失败的 fileId 不记入已上传集合，下一次保存会自动重试
      for (const fileId of started) {
        inflightRef.current.delete(fileId);
      }
    }
  }, []);

  const loadProjectFiles = useCallback(async (fileMetas: readonly FileMeta[]): Promise<BinaryFiles> => {
    const files: BinaryFiles = {};

    await Promise.all(
      fileMetas.map(async (meta) => {
        try {
          const blob = await downloadFile(meta.id);
          const dataURL = await getDataURL(blob);
          // mimeType 与 id 是 Excalidraw 的字面量联合 / 品牌类型，这里按服务端元数据原样回填
          const file = {
            id: meta.id,
            mimeType: meta.mimeType,
            dataURL,
            created: meta.createdAt,
          } as BinaryFileData;
          files[meta.id] = file;
          uploadedIdsRef.current.add(meta.id);
        } catch (error) {
          console.error(`[files] 图片加载失败：${meta.id}`, error);
        }
      }),
    );

    return files;
  }, []);

  const fetchMissingFiles = useCallback(
    async (fileIds: readonly string[], presentIds: ReadonlySet<string>): Promise<BinaryFileData[]> => {
      const targets = fileIds.filter((id) => !presentIds.has(id) && !downloadsRef.current.has(id));
      if (targets.length === 0) {
        return [];
      }

      const results = await Promise.all(
        targets.map((fileId) => {
          const task = (async (): Promise<BinaryFileData | null> => {
            try {
              const blob = await downloadFile(fileId);
              const dataURL = await getDataURL(blob);
              // 服务端已持有该图片，补拉后同样记入已上传集合，避免再次上传
              const file = { id: fileId, mimeType: blob.type, dataURL, created: Date.now() } as BinaryFileData;
              uploadedIdsRef.current.add(fileId);
              return file;
            } catch (error) {
              console.error(`[files] 远端图片补拉失败：${fileId}`, error);
              return null;
            } finally {
              downloadsRef.current.delete(fileId);
            }
          })();
          downloadsRef.current.set(fileId, task);
          return task;
        }),
      );

      return results.filter((file): file is BinaryFileData => file !== null);
    },
    [],
  );

  const resetFiles = useCallback((): void => {
    uploadedIdsRef.current.clear();
    inflightRef.current.clear();
    downloadsRef.current.clear();
  }, []);

  return { uploadPendingFiles, loadProjectFiles, fetchMissingFiles, resetFiles };
}
