#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { totalmem } from 'node:os';

const MIN_MEM_KIB = 10 * 1024 * 1024; // 10 GiB

function getTotalMemKiB() {
  try {
    const meminfo = readFileSync('/proc/meminfo', 'utf8');
    const match = /^MemTotal:\s+(\d+)\s+kB/m.exec(meminfo);
    if (match) {
      return Number.parseInt(match[1], 10);
    }
  } catch {
    // Fallback for non-Linux hosts (macOS / Windows).
  }
  return Math.floor(totalmem() / 1024);
}

if (process.env.ALLOW_LOW_MEM_BUILD === '1' || process.env.GITHUB_ACTIONS === 'true') {
  process.exit(0);
}

const memKiB = getTotalMemKiB();
if (memKiB < MIN_MEM_KIB) {
  const memMiB = Math.floor(memKiB / 1024);
  console.error(
    `ERROR: bookroom-client build-web requires >=10GiB RAM (Dockerfile sets --max-old-space-size=8192). Current host has ${memMiB}MiB.`,
  );
  console.error('Run in high-mem hot sandbox instead:');
  console.error(
    "  sandboxctl run --need-high-mem --sync . -- 'pnpm install --frozen-lockfile && pnpm --filter @readest/readest-app build-web'",
  );
  console.error('Override only if you know what you are doing: ALLOW_LOW_MEM_BUILD=1');
  process.exit(125);
}
