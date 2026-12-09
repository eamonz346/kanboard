/**
 * 把 Excalidraw 的静态字体拷贝到 client/public/fonts，实现纯内网自托管。
 *
 * Excalidraw 运行时按 `${EXCALIDRAW_ASSET_PATH}fonts/<Family>/<file>.woff2` 请求字体，
 * 因此目标目录必须是 public/fonts；请求失败时会回退到 esm.sh CDN，所以必须拷对。
 * dev / prod 两个构建产物的字体文件名带不同内容哈希，需按模式分别拷贝。
 *
 * 用法：node scripts/copy-fonts.mjs dev|prod
 */
import { existsSync } from 'node:fs';
import { cp, mkdir, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const mode = process.argv[2] === 'dev' ? 'dev' : 'prod';
const clientRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);

/** 从包入口向上找到 package.json 所在目录，兼容 pnpm 的符号链接布局。 */
function findPackageRoot(startDir) {
  let dir = startDir;
  for (;;) {
    if (existsSync(join(dir, 'package.json'))) {
      return dir;
    }
    const parent = dirname(dir);
    if (parent === dir) {
      throw new Error('未找到 @excalidraw/excalidraw 的 package.json');
    }
    dir = parent;
  }
}

const entry = require.resolve('@excalidraw/excalidraw');
const packageRoot = findPackageRoot(dirname(entry));
const source = join(packageRoot, 'dist', mode, 'fonts');

if (!existsSync(source)) {
  throw new Error(`字体源目录不存在：${source}`);
}

const target = join(clientRoot, 'public', 'fonts');
await rm(target, { recursive: true, force: true });
await mkdir(dirname(target), { recursive: true });
await cp(source, target, { recursive: true });

console.log(`[fonts] 已拷贝 ${mode} 字体到 public/fonts`);
