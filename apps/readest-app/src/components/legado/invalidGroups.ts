import type { TranslationFunc } from '@/hooks/useTranslation';

/**
 * Tokens Legado's source check writes into `bookSourceGroup` when a check fails
 * (`CheckSource`), plus the retired-domain variants BookRoom's checker emits. They are
 * machine state, not a user group, so they are hidden from row titles and badges and can
 * be cleared through the `clearInvalidGroups` batch action.
 */
export const INVALID_GROUP_TOKENS: Record<string, true> = {
  搜索失效: true,
  发现失效: true,
  校验超时: true,
  搜索目录失效: true,
  搜索正文失效: true,
  发现目录失效: true,
  发现正文失效: true,
  搜索音频失效: true,
  发现音频失效: true,
  搜索链接规则为空: true,
  发现规则为空: true,
  搜索检查异常: true,
  发现检查异常: true,
  网站失效: true,
  js失效: true,
  域名失效: true,
};

const INVALID_GROUP_TOKEN_SET = new Set<string>(Object.keys(INVALID_GROUP_TOKENS));
const INVALID_GROUP_PREFIXES = ['搜索检查异常', '发现检查异常'] as const;

/** English label used as the translation key; zh-CN maps it back to the Legado token. */
const INVALID_GROUP_LABELS: Record<string, string> = {
  搜索失效: 'Search failed',
  发现失效: 'Discovery failed',
  校验超时: 'Check timed out',
  搜索目录失效: 'Search categories failed',
  搜索正文失效: 'Search content failed',
  发现目录失效: 'Discovery categories failed',
  发现正文失效: 'Discovery content failed',
  搜索音频失效: 'Search audio failed',
  发现音频失效: 'Discovery audio failed',
  搜索链接规则为空: 'Search URL rule is empty',
  发现规则为空: 'Discovery rule is empty',
  搜索检查异常: 'Search check error',
  发现检查异常: 'Discovery check error',
  网站失效: 'Site failed',
  js失效: 'Script failed',
  域名失效: 'Domain failed',
};

export function isInvalidGroupToken(token: string): boolean {
  const trimmed = token.trim();
  if (!trimmed) return false;
  if (INVALID_GROUP_TOKEN_SET.has(trimmed)) return true;
  return INVALID_GROUP_PREFIXES.some((prefix) => trimmed.startsWith(prefix));
}

export function splitSourceGroupTokens(group?: string | null): string[] {
  return (group ?? '')
    .split(/[,;，；]/)
    .map((token) => token.trim())
    .filter(Boolean);
}

/** Groups a user chose, excluding check-failure tokens. */
export function visibleSourceGroups(group?: string | null): string[] {
  return splitSourceGroupTokens(group).filter((token) => !isInvalidGroupToken(token));
}

export function invalidSourceGroups(group?: string | null): string[] {
  return splitSourceGroupTokens(group).filter((token) => isInvalidGroupToken(token));
}

export function invalidGroupLabel(_: TranslationFunc, token: string): string {
  const trimmed = token.trim();
  const key = Object.hasOwn(INVALID_GROUP_LABELS, trimmed)
    ? INVALID_GROUP_LABELS[trimmed]
    : undefined;
  return key ? _(key) : _('Check failed');
}
