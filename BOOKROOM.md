# BookRoom Reader — Readest 硬分叉

BookRoom 的官方客户端。基线：`upstream` = github.com/readest/readest，`main`（`4a2a7b43b`，含 `v0.12.26` 及后续提交）。2026-12-19 已完成 `4a2a7b43b..d3c889f1c`（415 提交）的分类筛选 cherry-pick（PR1 #21 / PR2 #23 / PR3，共合入或移植 324 个提交、跳过 91 个；`packages/foliate-js` 推进至 `bdfac862d`，`tauri-plugin-turso` 推进至 `1b974a3af`，`TXT_CONVERTER_VERSION = 2`，`SEARCH_INDEX_VERSION = 4`），完整账本见 [`docs/upstream-sync-2026-12-19.md`](docs/upstream-sync-2026-12-19.md)。设计依据在 BookRoom 仓库 `docs/adr/0009`（硬分叉）、`0010`（多远程隔离）、`0011`（TXT 原样存储）、`0013`（书库投影）与 `docs/compatibility.md`（服务端契约）。

## 改动清单

### 1. 删除（ADR 0009）
- 支付与套餐：`libs/payment/`、`app/user/` 的套餐/结账/用量/分享链接组件、`types/payment.ts`、`types/quota.ts`、`hooks/useQuotaStats.ts`、`hooks/useAvailablePlans.ts`、`components/Quota.tsx`；`utils/access.ts` 只保留令牌与用户 ID。
- 官方后端：`src/app/api/**`、`src/pages/api/**`（由 BookRoom 服务端实现）、Supabase（`utils/supabase.ts`、`@supabase/*`）、Apple 登录插件。
- 官方云服务：分享（`app/s`、`libs/share*`）、Send to Readest（`app/send`、`services/send` 除 `conversion/`、`extensions/send-to-readest`）、Readest Voice（`libs/readestVoice`、`services/tts/providers/readest.ts`）、DeepL/Azure/Yandex 服务端翻译路由、CrossPoint 设备绑定（`app/link`、`libs/crosspoint.ts`）、统计冷归档（`libs/statsArchive.ts`）、`libs/workersWebSocket.ts`。
- 部署与遥测：OpenNext/Cloudflare（`open-next.config.ts`、`wrangler.toml`、`worker.ts`、`workers/`）、PostHog、Sentry、`scripts/upload-sourcemaps.mjs`。
- 集成：Audiobookshelf 与流式有声书播放器（`services/audiobookshelf`、`app/player`、`ABS`/`OPDSAUDIO` 格式、BookOrbit 有声书部分；本地配对音频 `services/audiobook` 保留）、RSS（`services/rss`）、网页小说导入（`services/novel`）、URL 剪藏。应用内浏览器下载（`services/webBrowser`）保留。
- 示例书架：匿名 Web 访客的 `cdn.readest.com` 示例书（`services/demoBooks.ts`、`useDemoBooks`、`data/demo/`）。
- 内置书架：「有声书」「播客」两个预设书架（内置只剩 recent/default/finished）。
- AI 网关（`/api/ai/*` 路由依赖）：保留 Ollama 与 OpenAI 兼容（OpenRouter 等）直连。
- Web 版 Edge TTS（依赖 `/api/tts/edge` 路由）：Web 版不提供，Tauri 版直连不受影响。

### 2. BookRoom 账号
- 登录页 `/auth`：服务器地址 + 用户名 + 密码 → `POST /api/v1/auth/login`；刷新 `POST /api/v1/auth/refresh`；登出 `POST /api/v1/auth/logout`。
- 服务器地址运行时可配：Tauri 版存本机；Web 版默认取当前页面同源。`getAPIBaseUrl()` = `<服务器>/api`。
- 令牌由 `utils/access.ts` 的 `getAccessToken()` 提供（过期前自动刷新），`AuthContext` 去掉 Supabase。

### 3. 存储 / 同步 / 代理
- `/api/sync`、`/api/sync/replicas`、`/api/sync/replica-keys`、`/api/sync/vocabulary`、`/api/storage/*` 线格式不变，只换基址。
- Web 版跨域代理全部走 BookRoom：`/api/opds/proxy`、`/api/kosync`、`/api/bookorbit`、`/api/grimmory`、`/api/hardcover/graphql`（Hardcover 令牌放 `X-Upstream-Authorization`）、`/api/notion/*`。
- Web 版是 Next.js **服务端构建**（不是静态导出）：`next.config.mjs` 只在 `NEXT_PUBLIC_APP_PLATFORM !== 'web'`（即 Tauri/Android）时启用 `output: 'export'` 输出 `out/`。Web 必须保留服务端，因为 `/api/opds/proxy`、`/api/hardcover/graphql`、`/api/notion/*`、`/api/kosync`、`/api/bookorbit`、`/api/grimmory` 这些代理与 `middleware.ts` 的 COOP/COEP 都在服务端；自托管产物是 `Dockerfile` + `.github/workflows/docker.yml` 推出的 `ghcr.io/<repo>` 镜像（`BUILD_STANDALONE=true` → `.next/standalone`），或自行 `pnpm build-web` + `pnpm start-web`。Service Worker 落在 `apps/readest-app/public/sw.js`，以 `/sw.js` 提供。
- 元数据搜索在客户端直接调用 Open Library（原 `/api/metadata/search` 路由逻辑）。

### 4. TXT 原样入库（ADR 0011）
导入时对原 TXT 计算 partialMD5 并保存原文件；打开时由 `TxtToEpubConverter` 临时转换。

### 5. 多远程隔离（ADR 0010）
- 书记录新增 `remote`：`bookroom`、`local`、`webdav|gdrive|s3|onedrive|icloud`、`opds:<目录 id>`、`grimmory`、`bookorbit`。
- 同步按远程分发：原生同步只推/拉 `bookroom` 的书；网盘同步只推/拉对应后端的书；OPDS 书的进度走该目录搭配的 KOSync；Grimmory/BookOrbit 只同步属于自己的书。
- 首屏只显示当前远程的书；当前远程在设置中切换。
- 客户端配置副本只同步到 BookRoom。

### 6. 品牌与更新
应用名、标识符、关于页、自动更新地址改为 BookRoom 自己的发布地址（`github.com/fengyuanluo/bookroom-client` Releases 的 `latest.json`）。发布产物统一命名 `BookRoom_<版本>_<架构>.*`。

发布密钥（仓库 Secrets）：`TAURI_SIGNING_PRIVATE_KEY`/`_PASSWORD` 签更新包，公钥写在 `tauri.conf.json` 的 `updater.pubkey` 与 `READEST_UPDATER_PUBKEY`；`ANDROID_KEY_BASE64`/`_ALIAS`/`_PASSWORD` 签 APK（别名不要用会出现在日志里的词，GitHub 会把密钥值在日志中打码）。私钥丢失后已安装的客户端无法再收到更新、APK 无法覆盖安装，务必离线备份。`APPLE_*` 可选：未配置时 macOS 包不签名。

Android 应用 ID 与 Kotlin 包名都是 `com.bookroom.reader`（`gen/android/app/src/main/java/com/bookroom/reader/`），必须与 `tauri.conf.json` 的 `identifier` 一致：`tauri android init` 按它生成 `TauriActivity` 与 `BuildConfig`。

发版：把 `apps/readest-app/package.json` 的 `version` 与 `release-notes.json` 改好推到 `main`，在 GitHub 发布 Release（标签 `v<版本>`）即触发 `release.yml`：Android ×3、Linux ×2、macOS、Windows ×2 与 KOReader/Calibre/CrossPoint 插件构建并上传，`latest.json` 由各平台合并。重跑用 `workflow_dispatch`（取最新 Release，资源覆盖上传）。

CI（`.github/workflows`）：`release.yml` 产出各平台安装包与插件并合并 `latest.json`（读写地址为 `${{ github.repository }}`）；`pull-request.yml` 跑 Web 单测、浏览器测试与 Playwright e2e（`playwright.config.ts` 在 CI 下用 `pnpm start-web` 起 Next 服务端）；`docker.yml` 在 `main` 上构建并推送自托管 Web 镜像；`nightly.yml` 发布到 GitHub `nightly` prerelease（上传签名产物并合并 `releases/download/nightly/latest.json`，自动保留最近 7 个 nightly 版本的资源）。`nix-build.yml` 只读上游 Cachix（无 `CACHIX_AUTH_TOKEN` 不推送）。

### 7. 发现与书源管理（对齐 阅读Sigma）
界面结构、菜单动作、导入/校验流程与文案按 [阅读Sigma (legado-E)](https://github.com/Luoyacheng/legado-E) Android 版复刻，视觉沿用 Readest 主题；书源执行仍全部在 BookRoom 服务端。
- 页面：`/discover`（发现：书源列表 + 展开分类，「BookRoom 书库」置顶）、`/discover/show`（分类书单）、`/search`（跨源搜索：历史词、精准搜索、搜索范围 = 全部/一个分组/一个书源）、`/book`（书籍详情：换源、放入书架、开始阅读）、`/sources`（书源管理：排序、分组筛选、分组管理、多选批量、校验所选）、`/sources/edit`、`/sources/subs`（规则订阅）、`/sources/replace` 与 `/sources/replace/edit`（替换净化）。书架页「全部搜索」结果区与 `/search` 共用同一组件。
- 面向新手：界面不展示书源 JSON、规则代码、书源网址、原始报错与 type 编号；不提供规则编辑器、逐步调试、网页登录、目录预览、未入库在线试读与 RSS 订阅源。登录只走书源自带的登录表单，登录脚本在服务端执行并把 Cookie 保存在服务端。
- 导入：本地文件 / 网络地址（服务端拉取）/ 粘贴，先预览（新增 / 更新 / 已有）再勾选导入；音频、图片、视频类书源与需要网页浏览器的书源在导入和订阅同步时自动跳过。

## 致谢
发现、搜索、书籍详情、书源管理、规则订阅与替换规则页面的界面与交互参考 [阅读Sigma (legado-E)](https://github.com/Luoyacheng/legado-E) 及其上游 [Legado](https://github.com/gedoor/legado)（均为 GPL-3.0）。移植了其布局、结构化配置或界面文案的文件在文件头注明原始路径与许可证。感谢两个项目及其贡献者。

## 构建与验证

构建 Rust / Tauri 客户端前需先初始化 `packages/tauri` 子模块：

```bash
git submodule update --init --recursive
```

自托管 Web 构建可选环境变量（见 `apps/readest-app/.env.local.example`）：

- `NEXT_PUBLIC_WORDLENS_CDN_URL`：覆盖 WordLens 词义包 CDN 基址（默认 `https://cdn.readest.com/wordlens`）。
- `NEXT_PUBLIC_FONTS_BASE_URL`（或兼容别名 `NEXT_PUBLIC_FONT_BASE_URL`）：覆盖 CJK 在线字体包基址（官方 CDN 仅对 `readest.com` 放行 CORS）。
- `NEXT_PUBLIC_GOOGLE_WEB_CLIENT_ID`（或 `NEXT_PUBLIC_GOOGLE_DRIVE_CLIENT_ID`）与 `NEXT_PUBLIC_MICROSOFT_CLIENT_ID`（或 `NEXT_PUBLIC_ONEDRIVE_CLIENT_ID`）：自托管非 `localhost` Web 域名启用 Google Drive / OneDrive OAuth 时必须配置，并在对应云控制台登记自托管域名的回调地址；未配置时 Web 端会自动禁用这两个 OAuth 后端并输出配置提示，避免跳转报 `redirect_uri_mismatch`。

```bash
cd apps/readest-app
pnpm build-web                 # Next.js 服务端构建（Next 16.4.5，16.4.2 有已公开漏洞，构建会被 Next 拦下）
pnpm start-web                 # next start，默认 PORT=3000；或直接跑根目录 Dockerfile 的镜像
npx tsc --noEmit -p tsconfig.json && npx biome lint . && npx biome format ../..
npx vitest run                 # 单元测试；浏览器测试另跑 vitest.browser.config.mts
```

测试约定：删除功能的用例随功能删除；契约变更（`Book.remote`、按远程同步闸门 `resolveBookSyncGate`、BookRoom 代理头 `X-Upstream-Authorization`、品牌字符串）按新契约更新。`vitest.setup.ts` 把 Node `Response.blob()` 的跨 realm Blob 包回 jsdom Blob，否则 zip.js 解出的 EPUB 封面、CBZ 页面在测试里全部损坏。

## Agent Skills

面向 AI Agent 与维护者的操作手册位于仓库根目录 [`AGENTS.md`](AGENTS.md) 与 `.agents/skills/`：

- **使用端（配置 / 托管 / 排障）**：[`.agents/skills/bookroom-reader-setup/SKILL.md`](.agents/skills/bookroom-reader-setup/SKILL.md) — 覆盖自托管 Web 服务端构建（Docker/`build-web`+`start-web`、COOP/COEP、`public/sw.js`）、Tauri/Android/KOReader（`readest.koplugin`）接入、书源/订阅/净化替换规则与 AI 配置、`409`/跨标签刷新/缓存排障。
- **开发端（契约 / 性能红线 / 维护）**：[`.agents/skills/bookroom-reader-dev/SKILL.md`](.agents/skills/bookroom-reader-dev/SKILL.md) — 覆盖 `ADR 0009` 分叉边界、`generate:api` / `check:api` 契约同步、Track A1–A4 性能与缓存约束及 LuaJIT/Vitest 验证流程。
