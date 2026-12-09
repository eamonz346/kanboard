# AGENTS.md — 内部共享白板架构与开发规范

## 1. 项目定位

基于 `@excalidraw/excalidraw` npm 包构建的公司内部共享白板。
核心目标：**极简、稳定、易维护、全员共享所有项目、实时协作不丢数据**。

---

## 2. 技术栈与绝对红线（严禁违反）

### 2.1 锁定技术栈
- **前端**：`Vite + React 18 + TypeScript + @excalidraw/excalidraw (^0.18) + socket.io-client`
- **后端**：`Node.js (>=20) + Express + socket.io + better-sqlite3 + multer`
- **包管理**：`pnpm`（使用 `pnpm-workspace.yaml` 管理 `shared/`、`client/`、`server/`）
- **生产部署形态**：`pnpm build` 后，由 Express 直接托管 `client/dist`（附 SPA fallback），生产环境仅运行**单个 Node 进程**监听 `0.0.0.0:3892`，外层由 Nginx / Caddy 反代。
- **认证**：`Authelia`（forward-auth）+ `Caddy` 反代，部署文件统一放在 `deploy/`；服务端只信任网关注入的 `Remote-User` / `Remote-Name` 请求头。

### 2.2 绝对禁令
1. **严禁 Fork 或修改 Excalidraw 源码**：`@excalidraw/excalidraw` 视为黑盒，严禁修改 `node_modules`。所有 UI 定制必须通过官方 Props（`UIOptions`、`<MainMenu>`、`renderTopRightUI`、`excalidrawAPI`）完成。
2. **严禁端到端加密（E2EE）**：内网部署，画布 JSON 与图片一律服务端**明文存储**。严禁引入团队密钥、WebCrypto API 或自签 HTTPS 证书（HTTPS 由外层 Nginx / Caddy 统一处理）。
3. **严禁手写底层协议**：必须使用 `socket.io` 和 `express`，严禁手写 WebSocket 帧解析或原生 HTTP 路由。
4. **严禁引入 Service Worker / PWA**：避免发版后移动端/平板因旧缓存导致白屏或静态资源 404。
5. **严禁“一步到位”式过度设计**：只实现当前阶段明确要求的功能，不做未授权的扩展、预留或脚手架搭建。
6. **体积与复杂度约束**：全项目业务源码（`client/`、`server/`、`shared/`）文件数控制在 **20 个以内**；单个文件不超过 **300 行**（严禁写出巨型单文件）。`deploy/` 下的部署脚本属于运维工具，不受 300 行限制，但仍须按职责分段、保持可读。
7. **纯内网字体自托管**：显式引入 `@excalidraw/excalidraw/index.css`，在前端入口设置 `window.EXCALIDRAW_ASSET_PATH = "/"`，并在构建/启动时将 Excalidraw 静态字体资源拷贝至 `client/public/`，严禁依赖外部 CDN 拉取字体。
8. **严禁绕过网关暴露应用端口**：生产环境 `3892` 只能被反代访问（Docker 内部网络 / 防火墙），否则内网任何设备都能伪造 `Remote-User` 冒充他人。
9. **严禁信任客户端自报身份**：用户身份一律来自网关请求头，客户端上报的昵称 / 用户名一律忽略。

---

## 3. 目录结构与端口约定

- 前端开发端口固定为 `3891`（Vite 配置 `/api` 和 `/socket.io` 代理至 `3892`）。
- 后端监听 `0.0.0.0:3892`（确保局域网内平板等设备可直接访问）。

```text
.
├── AGENTS.md
├── pnpm-workspace.yaml       # 管理 shared / client / server
├── package.json              # 根脚本：dev (并发启动前后端), build, typecheck
├── Dockerfile                # 生产镜像：pnpm build 后单进程运行
├── deploy/                   # 网关与认证：Caddy + Authelia + app（docker compose）
├── shared/
│   └── protocol.ts           # 前后端共享的 REST / Socket.IO 类型契约与常量
├── client/
│   ├── public/               # 托管 Excalidraw 本地静态字体资源
│   ├── vite.config.ts        # 固定端口 3891，代理 /api 和 /socket.io 到 3892
│   └── src/
│       ├── main.tsx          # 引入 Excalidraw CSS，设置 EXCALIDRAW_ASSET_PATH
│       ├── App.tsx           # URL 参数 / popstate 管理 + Excalidraw 容器
│       ├── api.ts            # REST API 封装（项目 CRUD、保存、图片上传）
│       ├── hooks/
│       │   ├── useSync.ts    # 核心：Socket.IO 实时同步、防死循环、断线重连合并
│       │   └── useFiles.ts   # 图片粘贴上传、去重缓存、远端未知 fileId 按需补拉
│       └── components/
│           ├── ProjectsModal.tsx   # 项目列表弹窗（新建/打开/重命名/删除）
│           └── TopRightBar.tsx     # 右上角官方插槽：只读登录身份 + 远程光标开关 + 待办切换
└── server/
    ├── data/                 # SQLite 文件 + uploads/ + backups/（已 gitignore）
    └── src/
        ├── index.ts          # Express（含静态托管）+ Socket.IO + 优雅退出刷盘
        ├── db.ts             # SQLite 初始化（WAL/外键）、建表、每日自动备份
        ├── routes.ts         # 项目 CRUD + 画布读取/保存 + 图片去重上传/读取
        └── socket.ts         # 房间内存状态管理、服务端合并、防抖落盘、幽灵清理
```

---

## 4. 数据库与接口协议

### 4.1 SQLite 配置与表结构
初始化数据库连接时**必须**开启以下 PRAGMA：
```sql
PRAGMA journal_mode = WAL;
PRAGMA busy_timeout = 5000;
PRAGMA foreign_keys = ON;
```

```sql
-- 项目表（含内置固定项目 id = 'team-todo'，支持软删除防误删）
CREATE TABLE IF NOT EXISTS projects (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  elements_json TEXT NOT NULL DEFAULT '[]',
  app_state_json TEXT NOT NULL DEFAULT '{}',
  version INTEGER NOT NULL DEFAULT 1,
  is_system INTEGER NOT NULL DEFAULT 0, -- 1 表示系统内置（如 team-todo），禁止删除/改名
  deleted_at INTEGER DEFAULT NULL,      -- 非 NULL 表示已软删除
  updated_at INTEGER NOT NULL
);

-- 图片/文件关联表（物理文件按内容哈希存于 server/data/uploads/<id>）
CREATE TABLE IF NOT EXISTS files (
  id TEXT NOT NULL,                     -- Excalidraw 生成的 fileId
  project_id TEXT NOT NULL,
  mime_type TEXT NOT NULL,
  file_path TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (id, project_id)          -- 允许不同项目引用同一张去重图片
);
```
- **内置项目**：服务启动时自动 `INSERT OR IGNORE` 创建 `id = 'team-todo'`，`name = '团队待办'`，`is_system = 1`。
- **自动备份**：服务端使用 `better-sqlite3` 内置 `.backup()` 方法，每日定时向 `server/data/backups/` 备份一次数据库并仅保留最近 7 天快照。

### 4.2 REST API (`/api`) 与请求限制
- Express 显式配置 `express.json({ limit: '10mb' })`；Socket.IO 配置 `maxHttpBufferSize: 10e6`，避免复杂手绘触发 `413 Payload Too Large`。
- **所有 `/api` 接口都要求网关身份**：缺少 `Remote-User` 一律返回 `401`（`server/src/auth.ts` 的 `requireIdentity`）。开发环境可用环境变量 `AUTH_DEV_USER` 旁路，生产环境必须留空。
- `GET /api/me`：返回当前登录身份 `{ username, displayName }`（`username` 取 `Remote-User`，`displayName` 优先取 `Remote-Name`，缺失时回落到 `username`）。
- `GET /api/projects`：获取未软删除（`deleted_at IS NULL`）且非系统内置（`is_system = 0`）的项目列表，按 `updated_at DESC` 排序。
- `POST /api/projects`：新建项目，返回 `{ id, name }`。
- `PATCH /api/projects/:id`：重命名（`is_system = 1` 返回 403）。
- `DELETE /api/projects/:id`：软删除项目（更新 `deleted_at`，`is_system = 1` 返回 403）。若后续提供物理清理，需确认 `files` 表中无其他项目引用该 `id` 后再删除物理文件。
- `GET /api/projects/:id`：获取单个项目的完整 `elements`、白名单 `appState`、`version` 和关联图片元数据列表。
- `PUT /api/projects/:id/scene`：Phase 1/2 单人模式保存画布 `{ elements, appState }`；Phase 3 接入协作后由服务端房间统一落盘，该接口仅作兜底。
- `POST /api/files`：上传图片（携带 `fileId`、`projectId` 与二进制文件）。若物理文件已存在则跳过重写，仅 `INSERT OR IGNORE` 写入关联记录。严禁把 Base64 塞进 `elements_json`。
- `GET /api/files/:id`：读取图片，响应头必须携带 `Cache-Control: public, max-age=31536000, immutable`。

### 4.3 `appState` 持久化白名单（严禁全量存库）
Excalidraw 的 `appState` 包含大量本地瞬态字段（如 `scrollX`、`scrollY`、`zoom`、`selectedElementIds`）及非 JSON 可序列化的 `Map`（如 `collaborators`）。
- 仅允许持久化画布级共享属性白名单：`viewBackgroundColor`、`gridSize`、`gridStep`。
- 加载项目时仅将白名单字段合入 `updateScene`，严禁覆盖用户的本地视角与 `collaborators`。

### 4.4 Socket.IO 实时同步与服务端落盘协议（Phase 3 核心）
- **握手鉴权**：`io.use` 在握手阶段解析网关请求头，没有 `Remote-User` 的连接直接以 `unauthorized` 拒绝，不进入任何房间。
- **身份来源**：`join-project` 只接受 `projectId`，**不再接受客户端上报的昵称**；光标广播里的 `username` 一律取服务端解析出的 `displayName`。
- **房间与内存状态**：
  - 前端打开项目时发送 `join-project(projectId, userInfo)`，服务端将其加入 `room = projectId`。
  - 服务端在内存维护活跃房间的权威画布状态（`Map<projectId, RoomState>`）：房间首次有成员加入时从 SQLite 加载；后续变更在内存中实时合并。
- **断线重连兜底**：
  - 每次 Socket `connect`（含平板息屏/切 Wi-Fi 后的自动重连）必须重新发送 `join-project`。
  - 服务端立即向该连接下发房间当前全量 `elements`；前端用 `reconcileElements` 合并本地与远端状态，确保离线期间的改动与漏收的广播均不丢失。
- **防死循环与精确增量广播**：
  - 前端维护 `lastSyncedSignatures = new Map<string, string>()`，签名为 `${el.version}:${el.versionNonce}`（不可仅比较 `el.version`）。
  - 监听 Excalidraw `onChange`，**节流 80ms**，仅筛选签名变化的元素通过 `scene-update` 发出，并更新 Map。
- **图片协作防 404 时序**：
  - 客户端粘贴图片时，**必须先完成 `POST /api/files` 落盘，再允许对应的 `image` 元素进入 `scene-update` 广播**。
  - 远端收到含未知 `fileId` 的元素时，由 `useFiles` 异步拉取 `GET /api/files/:id` 并调用 `excalidrawAPI.addFiles()`。
- **远端合并（禁止污染撤销栈）**：
  - 收到 `scene-update` 时，调用 `reconcileElements(localElements, remoteElements, appState)` 合并，再调用 `excalidrawAPI.updateScene({ elements, captureUpdate: CaptureUpdateAction.NEVER })`，并同步更新 `lastSyncedSignatures`。
- **服务端统一落盘与幽灵清理**：
  - 服务端收到 `scene-update` 后，按 `(version, versionNonce)` 合并进房间内存并广播给房间内其他成员，同时触发**服务端防抖 1500ms 写库**。
  - 当房间最后一位成员离开时，过滤掉 `isDeleted === true` 的幽灵元素后立刻刷盘并释放房间内存；进程收到 `SIGINT` / `SIGTERM` 时强制将所有脏房间立刻刷盘后再退出。
- **光标同步**：节流 50ms 广播 `pointer-update`；若用户关闭了「远程光标开关」，前端仅过滤掉远端 `pointer` 字段，不影响元素同步和选区显示。

---

## 5. 交互与体验规范

1. **URL 与原地切换**：地址栏固定使用 `?project=<id>`。切换项目时**严禁整页刷新**，必须按顺序执行：`socket.emit('leave-project')` → 拉取新项目 → 重置 `lastSyncedSignatures` 与远端光标 → 调用 `excalidrawAPI.history.clear()` 清空撤销栈 → `excalidrawAPI.updateScene()` → 更新 URL（`history.pushState`）。同时必须监听 `window.popstate` 事件，支持浏览器前进/后退原地切换项目。
2. **默认落地逻辑**：裸 `/` 访问时，按「`localStorage` 记住的上次项目 → 最近更新的项目 → 自动新建一个默认项目」顺序打开。
3. **共享待办按钮**：统一放入官方 `renderTopRightUI`（`TopRightBar.tsx`）中，严禁使用绝对定位 hack 覆盖左上角工具栏。点击切到 `team-todo`（不记入“上次打开的项目”），再点切回原项目。
4. **修复输入框快捷键冲突**：所有自定义弹窗和输入框容器必须绑定 `onKeyDown={(e) => e.stopPropagation()}`，防止输入 `@` 等字符被 Excalidraw 全局快捷键拦截。
5. **简化菜单**：通过 `<MainMenu>` 和 `UIOptions` 隐藏“保存到本地”、“打开本地协作”、“重置画布”等不需要的原生入口，保留“导出图片/JSON”和“打开本地文件”。
6. **用户身份**：统一由 Authelia 提供。前端通过 `GET /api/me` 取身份并在右上角**只读展示**，不再有昵称弹窗与本地改名；服务端一切身份判断都基于网关请求头。

---

## 6. 代码与工程规范

### 6.1 TypeScript
- `strict` 开启；**严禁 `any`**，外部未知数据用 `unknown` + 类型守卫或校验。
- `const` 优先（仅需重新赋值用 `let`），**禁 `var`**；优先 `readonly` 与不可变更新。
- 命名：类型/接口/枚举/组件 `UpperCamelCase`（**接口不加 `I` 前缀**）；变量/函数/方法/Hook `lowerCamelCase`；顶层常量与枚举成员 `CONSTANT_CASE`。
- 对象结构用 `interface`，联合/交叉/映射用 `type`；类型导入统一使用 `import type`。
- 优先具名导出；`export default` 仅在框架硬性要求时使用。
- 禁止 `@ts-ignore`；确需时只用 `@ts-expect-error` 并附单行原因。
- 优先可选链 `?.` 与空值合并 `??`。

### 6.2 React
- 组件与 Hook 保持纯函数：渲染期间不改 props/state/外部变量，不做请求、订阅、定时器。
- 严格遵守 Rules of Hooks：只在函数组件或自定义 Hook 的**顶层**调用。
- 组件必须以 JSX 渲染，禁止当普通函数调用；禁止在渲染体内定义子组件。
- `useEffect` 只用于与外部系统同步（Socket.IO、全局事件监听等），**必须返回清理函数**；禁止用它计算派生状态或处理点击事件。
- 动态列表 `key` 必须稳定唯一，禁止用可变数组下标。
- **UI 红线：禁止鼠标悬停提示**。自定义 UI 一律不得使用鼠标悬停提示——不用 `<Tooltip>`，不写 `title` 属性，不用 `onPointerEnter` / `onMouseEnter` 弹出层。需要说明时用常驻文字或点击展开。

### 6.3 工程纪律与安全
- **密钥零硬编码**：代码、配置、文档、测试、日志中不得出现明文密钥；一律走环境变量，日志对鉴权头脱敏。
- **敏感文件不入库**：`.env*`（含 `.env.local`）、`server/data/` 与构建产物必须加入 `.gitignore`。
- **认证密钥**：Authelia 三个密钥用 `*_FILE` 指向 `deploy/secrets/` 下由 `authelia crypto rand` 生成的 600 权限文件（`AUTHELIA_IDENTITY_VALIDATION_RESET_PASSWORD_JWT_SECRET_FILE` / `AUTHELIA_SESSION_SECRET_FILE` / `AUTHELIA_STORAGE_ENCRYPTION_KEY_FILE`，已 gitignore），域名与端口放 `deploy/.env`；`deploy/authelia/users.yml` 只存哈希后的密码，同样不入库。
- **提交规范**：遵循 Conventional Commits（如 `feat(client): ...`、`fix(server): ...`）。

---

## 7. 分阶段开发指令（严禁跨阶段开发）

开发必须严格按以下 3 个阶段推进。**每完成一个阶段，必须先自行运行 `pnpm -r exec tsc --noEmit` 与 `pnpm build` 确认零错误，然后停下来给出启动与验证步骤，等待人工验证通过后再进入下一阶段**：

- **Phase 1（单人闭环）**：搭好 `shared/`、`client/`、`server/` 工作区脚手架、SQLite（WAL + 建表 + 备份）、本地字体托管、根目录一键启动脚本；跑通单人画布渲染、白名单 `appState` 保存、图片去重上传与刷新恢复。
- **Phase 2（项目管理与交互）**：实现项目弹窗（增删改查 + 软删除）、原地切换项目（含清撤销栈与 `popstate` 监听）、`TopRightBar` 内的「待办」按钮、URL 同步、精简 `<MainMenu>`、输入框事件防冒泡。
- **Phase 3（多人实时协作与服务端落盘）**：接入 Socket.IO，将落盘权收归服务端房间内存（防抖写盘 + 幽灵清理 + 优雅退出刷盘），实现精确签名增量广播、`CaptureUpdateAction.NEVER` 远端合并、断线重连全量对齐、图片防 404 时序、多人实时光标与光标开关。
- **Phase 4（Authelia 用户系统）**：接入 Caddy + Authelia forward-auth，服务端 REST 与 Socket 握手强制校验网关身份（失败即 `401` / `unauthorized`），前端改为只读展示登录身份，保留 `AUTH_DEV_USER` 开发旁路。

## 8. 网关与认证部署（Phase 4）

- 部署目录 `deploy/`：`docker-compose.yml`（Caddy + Authelia + app）、`Caddyfile`、`setup.sh`（一键部署：自动装依赖 → 问主域名与子域（默认 `kanboard` / `auth`）→ 扫描并随机取空闲端口 → 构建启动容器 → 生成自签证书并配置 / reload nginx → 验证网关）、`authelia/configuration.yml.example`、`authelia/users.yml.example`、`nginx/kanboard.conf.example`、`.env.example`；域名相关的 `authelia/configuration.yml`、`nginx/kanboard.conf`、`.env` 由 `setup.sh` 按环境生成，均不入库。
- 流量路径：浏览器 → Caddy（HTTPS）→ `forward_auth` 询问 Authelia → 通过后把 `Remote-User` / `Remote-Name` 等头注入请求 → 反代到 `app:3892`。
- **app 容器不发布端口**，只有 Caddy 暴露网关端口：默认由 `setup.sh` 扫描并各随机取一个空闲端口（20000–60000，可用 `CADDY_HTTP_PORT` / `CADDY_HTTPS_PORT` 覆盖）；宿主机 nginx 占用 80/443 并反代到 `https://127.0.0.1:<CADDY_HTTPS_PORT>`，此时 Caddy 不得用 80/443。设 `SKIP_NGINX=1` 则不配 nginx，Caddy 可直接用 80/443。
- **证书**：`setup.sh` 用 openssl 生成自签证书（SAN 含两个域名，`/etc/ssl/certs/kanboard.crt`，已存在则不覆盖），只兼容 Cloudflare **Full**；要 Full (strict) 需换成 Cloudflare Origin CA 证书。
- Caddy 的 `copy_headers` 必须覆盖 `Remote-User Remote-Groups Remote-Email Remote-Name` 四个头（Authelia 成功时都会返回），以覆盖客户端伪造的同名头。
- Authelia 要求被保护的目标 URL 是 `https` / `wss`；内网没有公网证书时用 Caddy `tls internal`，并把 Caddy 根证书装到各终端。
- 本地开发：`AUTH_DEV_USER=<昵称> pnpm dev` 走旁路，不需要网关；生产环境必须不设置该变量。