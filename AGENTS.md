# AGENTS.md — BookRoom-Reader

BookRoom 官方跨端客户端（基于 `readest/readest` `4a2a7b43b` 硬分叉，`ADR 0009`），覆盖自托管 Web（Next.js standalone 服务构建）、Tauri 桌面端、Android/iOS 与 KOReader（`apps/readest.koplugin/`）。先读 `BOOKROOM.md`，仓库级文档只放根目录，不改上游 `apps/readest-app/{AGENTS.md,CLAUDE.md,.claude/}`。
> 全局规则、保密边界与派代理规则见全局 `AGENTS.md`，此处不重复。

## 核心结构
- `apps/readest-app/`：Next.js 16 + Tauri v2 主应用；`apps/readest.koplugin/`：KOReader 插件；`scripts/guard-build-mem.mjs`：Web 构建内存护栏。
- **生成物（禁手改/禁 Biome 格式化）**：`apps/readest-app/src/services/bookroom/contract.gen.ts`，由 `apps/readest-app/scripts/generate-bookroom-contract.mjs` 生成，根 `biome.json` 已排除。

## 本仓硬规矩
1. **严格保留项（禁删/禁破坏）**：上游测试、`Reedy` AI（`OllamaProvider`/`OpenRouterProvider`/`AIAssistant`）、`apps/readest.koplugin/`、`auth_with_safari`、`media_proxy.rs`、`nodeAppService.ts`、IAP/StoreKit 与 7 个连接器（`BookOrbit`/`Grimmory`/`Hardcover`/`Pagebound`/`Readwise`/`Notion`/`Obsidian`）。
2. **Web 构建与 Track A1–A4 红线**：Web 是 Next.js **服务端构建**（`BUILD_STANDALONE=true` 产 `.next/standalone` 与 `public/sw.js`，非静态 `out/`）；保持面板/连接器懒加载、`BookshelfItem` 禁加 `onPointerEnter` 预热、发现页合并走服务端（禁复活客户端 `IncrementalWorkGrouper`）、`library_search.db`（v3）与 `txtEpubCache` 隔离且不进备份、封面走 `?v=<coverHash>&w=320` 与 `readest-covers-v1` 缓存。
3. **内存护栏**：`build-web` 需 `NODE_OPTIONS=--max-old-space-size=8192`（宿主机 `<10GiB` 会由 `scripts/guard-build-mem.mjs` 拦停并退出 125），严禁在 `fl-agent` 本机硬跑。

## 三档验证命令
- **第 1 档（本机，低内存）**：`make test-fast`（`tsc --noEmit`）或 `make test-fast TEST=src/foo.test.ts`（`vitest run`，勿跑无参数交互模式 `pnpm test`）。
- **第 2 档（本机提交前）**：`make check`（`format:check` + `check-api` + `tsc` + `test:pr:web:unit`）。
- **第 3 档（高内存热沙盒）**：`sandboxctl run --need-high-mem --sync . -- "pnpm install --frozen-lockfile && make build-web"`（或 `make test-full`）。

## 仓库内置技能（`.agents/skills/`）
| 技能 | 何时打开 |
|---|---|
| [`bookroom-reader-setup`](.agents/skills/bookroom-reader-setup/SKILL.md) | 部署或排查 Web/Tauri/Android/KOReader、书源、AI/TTS 与同步缓存 |
| [`bookroom-reader-dev`](.agents/skills/bookroom-reader-dev/SKILL.md) | 开发功能、同步 OpenAPI 契约、维护 Track A1–A4 红线或合并上游 |
