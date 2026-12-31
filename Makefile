# BookRoom-Reader three-tier verification & build-web memory guard.
PNPM ?= pnpm
TEST ?=

.PHONY: help test-fast check build-web test-full check-api

help: ## list targets
	@grep -E '^[a-z-]+:.*## ' $(MAKEFILE_LIST) | awk -F':.*## ' '{printf "  %-14s %s\n", $$1, $$2}'

check-api: ## verify contract.gen.ts matches BookRoom OpenAPI specs
	node apps/readest-app/scripts/generate-bookroom-contract.mjs --check

# 第 1 档：本机快速校验（<10s~30s，低内存）；可传 TEST=src/foo.test.ts 跑单测
test-fast: ## tier 1 (local): typecheck or targeted vitest run
	$(if $(TEST),$(PNPM) --filter @readest/readest-app exec vitest run $(TEST),$(PNPM) --filter @readest/readest-app exec tsc --noEmit -p tsconfig.json)

# 第 2 档：提交前模块门禁（低内存：格式 + 契约 + 类型 + 单元测试）
check: ## tier 2 (local): format:check + contract check + tsc + unit tests
	$(PNPM) format:check
	$(MAKE) check-api
	$(PNPM) --filter @readest/readest-app exec tsc --noEmit -p tsconfig.json
	$(PNPM) --filter @readest/readest-app test:pr:web:unit

# Web 生产构建（吃 8GiB Node 堆，宿主机 <10GiB 自动退出 125 拦截）
build-web: ## tier 3 (high-mem sandbox): guarded Next.js webpack web build
	node scripts/guard-build-mem.mjs
	NEXT_TELEMETRY_DISABLED=1 $(PNPM) --filter @readest/readest-app build-web

# 第 3 档：热沙盒全量（单元测试 + 高内存 build-web + check:all）
test-full: ## tier 3 (high-mem sandbox): unit tests + guarded build-web + check:all
	$(PNPM) --filter @readest/readest-app test:pr:web:unit
	$(MAKE) build-web
	$(PNPM) --filter @readest/readest-app check:all
