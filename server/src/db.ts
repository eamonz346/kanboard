import { TEAM_TODO_PROJECT_ID, TEAM_TODO_PROJECT_NAME } from '@kanboard/shared';
import Database from 'better-sqlite3';
import { existsSync, mkdirSync, readdirSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const SERVER_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

export const DATA_DIR = join(SERVER_ROOT, 'data');
export const UPLOAD_DIR = join(DATA_DIR, 'uploads');
export const BACKUP_DIR = join(DATA_DIR, 'backups');

const DB_PATH = join(DATA_DIR, 'whiteboard.db');
const BACKUP_PREFIX = 'whiteboard-';
const BACKUP_RETENTION = 7;
const BACKUP_INTERVAL_MS = 24 * 60 * 60 * 1000;

mkdirSync(DATA_DIR, { recursive: true });
mkdirSync(UPLOAD_DIR, { recursive: true });
mkdirSync(BACKUP_DIR, { recursive: true });

export const db = new Database(DB_PATH);

// WAL 提升并发读写性能；busy_timeout 避免瞬时写锁直接报错；外键保证引用完整
db.pragma('journal_mode = WAL');
db.pragma('busy_timeout = 5000');
db.pragma('foreign_keys = ON');

db.exec(`
CREATE TABLE IF NOT EXISTS projects (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  elements_json TEXT NOT NULL DEFAULT '[]',
  app_state_json TEXT NOT NULL DEFAULT '{}',
  version INTEGER NOT NULL DEFAULT 1,
  is_system INTEGER NOT NULL DEFAULT 0,
  deleted_at INTEGER DEFAULT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS files (
  id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  mime_type TEXT NOT NULL,
  file_path TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (id, project_id)
);
`);

// 内置「团队待办」项目：系统内置，禁止删除 / 改名
db.prepare(
  `INSERT OR IGNORE INTO projects
     (id, name, elements_json, app_state_json, version, is_system, deleted_at, updated_at)
   VALUES (?, ?, '[]', '{}', 1, 1, NULL, ?)`,
).run(TEAM_TODO_PROJECT_ID, TEAM_TODO_PROJECT_NAME, Date.now());

let backupTimer: NodeJS.Timeout | null = null;

const todayStamp = (): string => new Date().toISOString().slice(0, 10);

const pruneBackups = (): void => {
  const snapshots = readdirSync(BACKUP_DIR)
    .filter((name) => name.startsWith(BACKUP_PREFIX) && name.endsWith('.db'))
    .sort()
    .reverse();
  for (const stale of snapshots.slice(BACKUP_RETENTION)) {
    rmSync(join(BACKUP_DIR, stale), { force: true });
  }
};

export async function createBackup(): Promise<void> {
  const target = join(BACKUP_DIR, `${BACKUP_PREFIX}${todayStamp()}.db`);
  await db.backup(target);
  pruneBackups();
}

/** 启动时补一次当日快照，之后每 24 小时备份一次，仅保留最近 7 天。 */
export function startDailyBackup(): void {
  const today = join(BACKUP_DIR, `${BACKUP_PREFIX}${todayStamp()}.db`);
  if (!existsSync(today)) {
    void createBackup().catch((error: unknown) => {
      console.error('[db] 启动备份失败', error);
    });
  }
  backupTimer = setInterval(() => {
    void createBackup().catch((error: unknown) => {
      console.error('[db] 定时备份失败', error);
    });
  }, BACKUP_INTERVAL_MS);
}

export function closeDatabase(): void {
  if (backupTimer !== null) {
    clearInterval(backupTimer);
    backupTimer = null;
  }
  db.close();
}
