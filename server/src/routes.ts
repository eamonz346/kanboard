import {
  MAX_FILE_SIZE_BYTES,
  isNonEmptyString,
  isRecord,
  sanitizeAppState,
  sanitizeElements,
  type CreateProjectResponse,
  type MeResponse,
  type ProjectDetail,
  type ProjectSummary,
  type RenameProjectResponse,
  type SaveSceneResponse,
} from '@kanboard/shared';
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, existsSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Router, type Request, type Response } from 'express';
import multer from 'multer';
import { resolveIdentity } from './auth.js';
import { UPLOAD_DIR, db } from './db.js';

interface ProjectRow {
  id: string;
  name: string;
  elements_json: string;
  app_state_json: string;
  version: number;
  is_system: number;
  deleted_at: number | null;
  updated_at: number;
}

interface FileRow {
  id: string;
  mime_type: string;
  file_path: string;
  created_at: number;
}

const router = Router();

const selectProject = db.prepare<[string], ProjectRow>(
  `SELECT id, name, elements_json, app_state_json, version, is_system, deleted_at, updated_at
     FROM projects WHERE id = ?`,
);

const parseJson = (raw: string): unknown => {
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return null;
  }
};

const notFound = (res: Response, message: string): void => {
  res.status(404).json({ error: message });
};

/** Express 5 的路由参数可能是 string | string[] | undefined，这里统一收窄成单个字符串。 */
const readParam = (value: string | string[] | undefined): string | null =>
  typeof value === 'string' && value.length > 0 ? value : null;

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_FILE_SIZE_BYTES, files: 1 },
});

// 当前登录身份：从网关请求头解析后回给前端展示（requireIdentity 已保证必然存在）
router.get('/me', (req: Request, res: Response) => {
  const identity = resolveIdentity(req.headers);
  if (identity === null) {
    res.status(401).json({ error: '未登录或登录已过期' });
    return;
  }
  const me: MeResponse = { username: identity.username, displayName: identity.displayName };
  res.json(me);
});

// 项目列表：排除系统内置与已软删除，按最近更新排序
router.get('/projects', (_req: Request, res: Response) => {
  const rows = db
    .prepare<[], ProjectRow>(
      `SELECT id, name, updated_at FROM projects
         WHERE deleted_at IS NULL AND is_system = 0
         ORDER BY updated_at DESC`,
    )
    .all();
  const projects: ProjectSummary[] = rows.map((row) => ({
    id: row.id,
    name: row.name,
    updatedAt: row.updated_at,
  }));
  res.json(projects);
});

router.post('/projects', (req: Request, res: Response) => {
  const body: unknown = req.body;
  const name = isRecord(body) ? body.name : undefined;
  if (!isNonEmptyString(name)) {
    res.status(400).json({ error: '项目名不能为空' });
    return;
  }
  const trimmed = name.trim();
  const id = randomUUID();
  db.prepare(
    `INSERT INTO projects
       (id, name, elements_json, app_state_json, version, is_system, deleted_at, updated_at)
     VALUES (?, ?, '[]', '{}', 1, 0, NULL, ?)`,
  ).run(id, trimmed, Date.now());
  const created: CreateProjectResponse = { id, name: trimmed };
  res.status(201).json(created);
});

router.get('/projects/:id', (req: Request, res: Response) => {
  const projectId = readParam(req.params.id);
  if (projectId === null) {
    res.status(400).json({ error: '缺少项目 id' });
    return;
  }
  const row = selectProject.get(projectId);
  if (row === undefined || row.deleted_at !== null) {
    notFound(res, '项目不存在');
    return;
  }
  const fileRows = db
    .prepare<[string], FileRow>('SELECT id, mime_type, created_at FROM files WHERE project_id = ?')
    .all(row.id);
  const detail: ProjectDetail = {
    id: row.id,
    name: row.name,
    elements: sanitizeElements(parseJson(row.elements_json)),
    appState: sanitizeAppState(parseJson(row.app_state_json)),
    version: row.version,
    files: fileRows.map((file) => ({
      id: file.id,
      mimeType: file.mime_type,
      createdAt: file.created_at,
    })),
  };
  res.json(detail);
});

// 重命名：系统内置项目禁止改名
router.patch('/projects/:id', (req: Request, res: Response) => {
  const projectId = readParam(req.params.id);
  if (projectId === null) {
    res.status(400).json({ error: '缺少项目 id' });
    return;
  }
  const row = selectProject.get(projectId);
  if (row === undefined || row.deleted_at !== null) {
    notFound(res, '项目不存在');
    return;
  }
  if (row.is_system === 1) {
    res.status(403).json({ error: '系统内置项目不可改名' });
    return;
  }
  const body: unknown = req.body;
  const name = isRecord(body) ? body.name : undefined;
  if (!isNonEmptyString(name)) {
    res.status(400).json({ error: '项目名不能为空' });
    return;
  }
  const trimmed = name.trim();
  // 改名不更新 updated_at：列表顺序仍然反映画布内容的最近修改时间
  db.prepare('UPDATE projects SET name = ? WHERE id = ?').run(trimmed, row.id);
  const renamed: RenameProjectResponse = { id: row.id, name: trimmed };
  res.json(renamed);
});

// 软删除：只打 deleted_at 标记；物理文件留待后续清理（需先确认无其他项目引用）
router.delete('/projects/:id', (req: Request, res: Response) => {
  const projectId = readParam(req.params.id);
  if (projectId === null) {
    res.status(400).json({ error: '缺少项目 id' });
    return;
  }
  const row = selectProject.get(projectId);
  if (row === undefined || row.deleted_at !== null) {
    notFound(res, '项目不存在');
    return;
  }
  if (row.is_system === 1) {
    res.status(403).json({ error: '系统内置项目不可删除' });
    return;
  }
  db.prepare('UPDATE projects SET deleted_at = ? WHERE id = ?').run(Date.now(), row.id);
  res.status(204).end();
});

// Phase 1/2 单人模式保存画布；Phase 3 接入协作后由服务端房间统一落盘
router.put('/projects/:id/scene', (req: Request, res: Response) => {
  const projectId = readParam(req.params.id);
  if (projectId === null) {
    res.status(400).json({ error: '缺少项目 id' });
    return;
  }
  const row = selectProject.get(projectId);
  if (row === undefined || row.deleted_at !== null) {
    notFound(res, '项目不存在');
    return;
  }
  const body: unknown = req.body;
  const elements = sanitizeElements(isRecord(body) ? body.elements : undefined);
  const appState = sanitizeAppState(isRecord(body) ? body.appState : undefined);
  const version = row.version + 1;
  db.prepare(
    `UPDATE projects
        SET elements_json = ?, app_state_json = ?, version = ?, updated_at = ?
      WHERE id = ?`,
  ).run(JSON.stringify(elements), JSON.stringify(appState), version, Date.now(), row.id);
  const result: SaveSceneResponse = { version };
  res.json(result);
});

// 图片上传：物理文件按内容哈希去重，仅在关联表里记录 fileId → 物理文件
router.post('/files', upload.single('file'), async (req: Request, res: Response) => {
  try {
    const file = req.file;
    const body: unknown = req.body;
    const fileId = isRecord(body) ? body.fileId : undefined;
    const projectId = isRecord(body) ? body.projectId : undefined;

    if (file === undefined) {
      res.status(400).json({ error: '缺少文件' });
      return;
    }
    if (!isNonEmptyString(fileId, 200) || !isNonEmptyString(projectId, 200)) {
      res.status(400).json({ error: '缺少 fileId 或 projectId' });
      return;
    }
    if (!file.mimetype.startsWith('image/')) {
      res.status(400).json({ error: '仅支持图片文件' });
      return;
    }
    const project = selectProject.get(projectId);
    if (project === undefined || project.deleted_at !== null) {
      notFound(res, '项目不存在');
      return;
    }

    const digest = createHash('sha256').update(file.buffer).digest('hex');
    const fileName = digest;
    const absolutePath = join(UPLOAD_DIR, fileName);
    if (!existsSync(absolutePath)) {
      await writeFile(absolutePath, file.buffer);
    }
    db.prepare(
      `INSERT OR IGNORE INTO files (id, project_id, mime_type, file_path, created_at)
       VALUES (?, ?, ?, ?, ?)`,
    ).run(fileId, projectId, file.mimetype, fileName, Date.now());

    res.status(201).json({ id: fileId });
  } catch (error) {
    console.error('[files] 上传失败', error);
    res.status(500).json({ error: '上传失败' });
  }
});

router.get('/files/:id', (req: Request, res: Response) => {
  const fileId = readParam(req.params.id);
  if (fileId === null) {
    res.status(400).json({ error: '缺少图片 id' });
    return;
  }
  const row = db
    .prepare<[string], FileRow>('SELECT id, mime_type, file_path, created_at FROM files WHERE id = ? LIMIT 1')
    .get(fileId);
  if (row === undefined) {
    notFound(res, '图片不存在');
    return;
  }
  const absolutePath = join(UPLOAD_DIR, row.file_path);
  if (!existsSync(absolutePath)) {
    notFound(res, '图片文件缺失');
    return;
  }
  res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
  res.type(row.mime_type);
  const stream = createReadStream(absolutePath);
  stream.on('error', (error: unknown) => {
    console.error('[files] 读取失败', error);
    res.destroy();
  });
  stream.pipe(res);
});

export { router as apiRouter };
