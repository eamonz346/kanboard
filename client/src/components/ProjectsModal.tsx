import type { ProjectSummary } from '@kanboard/shared';
import { useCallback, useEffect, useState, type KeyboardEvent } from 'react';
import { listProjects } from '../api';

export interface ProjectsModalProps {
  currentProjectId: string;
  onClose: () => void;
  onOpen: (projectId: string) => Promise<void>;
  onCreate: (name: string) => Promise<void>;
  onRename: (projectId: string, name: string) => Promise<void>;
  onDelete: (projectId: string) => Promise<void>;
}

const toMessage = (error: unknown): string => (error instanceof Error ? error.message : '操作失败');

const formatUpdatedAt = (value: number): string =>
  new Date(value).toLocaleString('zh-CN', { hour12: false });

/** 项目列表弹窗：新建 / 打开 / 重命名 / 软删除（删除为行内两步确认）。 */
export function ProjectsModal({
  currentProjectId,
  onClose,
  onOpen,
  onCreate,
  onRename,
  onDelete,
}: ProjectsModalProps) {
  const [projects, setProjects] = useState<readonly ProjectSummary[] | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [newName, setNewName] = useState('');
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState('');
  const [deletingId, setDeletingId] = useState<string | null>(null);

  const refresh = useCallback(async (): Promise<void> => {
    setProjects(await listProjects());
  }, []);

  useEffect(() => {
    let cancelled = false;
    void (async (): Promise<void> => {
      try {
        const list = await listProjects();
        if (!cancelled) {
          setProjects(list);
        }
      } catch (loadError) {
        if (!cancelled) {
          setError(toMessage(loadError));
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  const run = useCallback(async (task: () => Promise<void>): Promise<void> => {
    setBusy(true);
    setError('');
    try {
      await task();
    } catch (taskError) {
      setError(toMessage(taskError));
    } finally {
      setBusy(false);
    }
  }, []);

  const handleCreate = useCallback((): void => {
    const name = newName.trim();
    if (name === '') {
      setError('请输入项目名');
      return;
    }
    void run(async () => {
      await onCreate(name);
    });
  }, [newName, onCreate, run]);

  const handleRenameSubmit = useCallback(
    (projectId: string): void => {
      const name = renameDraft.trim();
      if (name === '') {
        setError('项目名不能为空');
        return;
      }
      void run(async () => {
        await onRename(projectId, name);
        setRenamingId(null);
        await refresh();
      });
    },
    [onRename, refresh, renameDraft, run],
  );

  const handleDeleteConfirm = useCallback(
    (projectId: string): void => {
      void run(async () => {
        await onDelete(projectId);
        setDeletingId(null);
        await refresh();
      });
    },
    [onDelete, refresh, run],
  );

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    // 防止输入 @ 等字符被 Excalidraw 的全局快捷键拦截
    event.stopPropagation();
    if (event.key === 'Escape' && renamingId === null && deletingId === null) {
      onClose();
    }
  };

  return (
    <div className="modal-backdrop" onKeyDown={handleKeyDown}>
      <div className="modal-panel" role="dialog" aria-label="项目管理">
        <div className="modal-header">
          <h2 className="modal-title">项目管理</h2>
          <button type="button" className="modal-button" onClick={onClose}>
            关闭
          </button>
        </div>

        <div className="modal-create">
          <input
            className="modal-input"
            value={newName}
            placeholder="新项目名称"
            onChange={(event) => {
              setNewName(event.target.value);
            }}
            onKeyDown={(event) => {
              event.stopPropagation();
              if (event.key === 'Enter') {
                handleCreate();
              }
            }}
          />
          <button
            type="button"
            className="modal-button modal-button--primary"
            onClick={handleCreate}
            disabled={busy}
          >
            新建并打开
          </button>
        </div>

        {error !== '' && <p className="modal-error">{error}</p>}

        {projects === null ? (
          <p className="modal-hint">正在加载项目列表…</p>
        ) : projects.length === 0 ? (
          <p className="modal-hint">还没有项目，先新建一个。</p>
        ) : (
          <ul className="modal-list">
            {projects.map((project) => (
              <li key={project.id} className="modal-row">
                {renamingId === project.id ? (
                  <>
                    <input
                      className="modal-input"
                      value={renameDraft}
                      onChange={(event) => {
                        setRenameDraft(event.target.value);
                      }}
                      onKeyDown={(event) => {
                        event.stopPropagation();
                        if (event.key === 'Enter') {
                          handleRenameSubmit(project.id);
                        }
                      }}
                    />
                    <div className="modal-row__actions">
                      <button
                        type="button"
                        className="modal-button modal-button--primary"
                        onClick={() => {
                          handleRenameSubmit(project.id);
                        }}
                        disabled={busy}
                      >
                        保存
                      </button>
                      <button
                        type="button"
                        className="modal-button"
                        onClick={() => {
                          setRenamingId(null);
                        }}
                        disabled={busy}
                      >
                        取消
                      </button>
                    </div>
                  </>
                ) : deletingId === project.id ? (
                  <>
                    <span className="modal-row__confirm">确认删除「{project.name}」？</span>
                    <div className="modal-row__actions">
                      <button
                        type="button"
                        className="modal-button modal-button--danger"
                        onClick={() => {
                          handleDeleteConfirm(project.id);
                        }}
                        disabled={busy}
                      >
                        确认删除
                      </button>
                      <button
                        type="button"
                        className="modal-button"
                        onClick={() => {
                          setDeletingId(null);
                        }}
                        disabled={busy}
                      >
                        取消
                      </button>
                    </div>
                  </>
                ) : (
                  <>
                    <div className="modal-row__main">
                      <span className="modal-row__name">{project.name}</span>
                      <span className="modal-row__meta">
                        {project.id === currentProjectId && (
                          <span className="modal-row__current">当前项目</span>
                        )}
                        <span>{formatUpdatedAt(project.updatedAt)}</span>
                      </span>
                    </div>
                    <div className="modal-row__actions">
                      <button
                        type="button"
                        className="modal-button"
                        onClick={() => {
                          void run(() => onOpen(project.id));
                        }}
                        disabled={busy || project.id === currentProjectId}
                      >
                        打开
                      </button>
                      <button
                        type="button"
                        className="modal-button"
                        onClick={() => {
                          setRenamingId(project.id);
                          setRenameDraft(project.name);
                        }}
                        disabled={busy}
                      >
                        重命名
                      </button>
                      <button
                        type="button"
                        className="modal-button"
                        onClick={() => {
                          setDeletingId(project.id);
                        }}
                        disabled={busy}
                      >
                        删除
                      </button>
                    </div>
                  </>
                )}
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}
