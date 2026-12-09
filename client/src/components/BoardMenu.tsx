import { MIME_TYPES, MainMenu, serializeAsJSON } from '@excalidraw/excalidraw';
import type { ExcalidrawImperativeAPI } from '@excalidraw/excalidraw/types';
import { useCallback } from 'react';
import { DEFAULT_PROJECT_NAME } from '../landing';

export interface BoardMenuProps {
  api: ExcalidrawImperativeAPI | null;
  projectName: string;
  onOpenProjects: () => void;
}

/**
 * 精简后的主菜单：隐藏「保存到本地」「重置画布」「打开本地协作」，
 * 保留打开本地文件、导出图片与导出 JSON。
 */
export function BoardMenu({ api, projectName, onOpenProjects }: BoardMenuProps) {
  const handleExportJson = useCallback((): void => {
    if (api === null) {
      return;
    }
    const json = serializeAsJSON(api.getSceneElements(), api.getAppState(), api.getFiles(), 'local');
    const url = URL.createObjectURL(new Blob([json], { type: MIME_TYPES.excalidraw }));
    const link = document.createElement('a');
    link.href = url;
    link.download = (projectName || DEFAULT_PROJECT_NAME) + '.excalidraw';
    link.click();
    window.setTimeout(() => {
      URL.revokeObjectURL(url);
    }, 0);
  }, [api, projectName]);

  return (
    <MainMenu>
      <MainMenu.Item onSelect={onOpenProjects}>项目管理</MainMenu.Item>
      <MainMenu.Separator />
      <MainMenu.DefaultItems.LoadScene />
      <MainMenu.DefaultItems.SaveAsImage />
      <MainMenu.Item onSelect={handleExportJson}>导出 JSON</MainMenu.Item>
      <MainMenu.Separator />
      <MainMenu.DefaultItems.ChangeCanvasBackground />
      <MainMenu.DefaultItems.ToggleTheme />
      <MainMenu.DefaultItems.Help />
    </MainMenu>
  );
}
