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
  网站失效: true,
  js失效: true,
  域名失效: true,
};

/** English label used as the translation key; zh-CN maps it back to the Legado token. */
const INVALID_GROUP_LABELS: Record<string, string> = {
  搜索失效: 'Search failed',
  发现失效: 'Discovery failed',
  校验超时: 'Check timed out',
  搜索目录失效: 'Search categories failed',
  搜索正文失效: 'Search content failed',
  网站失效: 'Site failed',
  js失效: 'Script failed',
  域名失效: 'Domain failed',
};

export function splitSourceGroupTokens(group?: string | null): string[] {
  return (group ?? '')
    .split(/[,，;]/)
    .map((token) => token.trim())
    .filter(Boolean);
}

/** Groups a user chose, excluding check-failure tokens. */
export function visibleSourceGroups(group?: string | null): string[] {
  return splitSourceGroupTokens(group).filter((token) => !INVALID_GROUP_TOKENS[token]);
}

export function invalidSourceGroups(group?: string | null): string[] {
  return splitSourceGroupTokens(group).filter((token) => INVALID_GROUP_TOKENS[token]);
}

export function invalidGroupLabel(_: TranslationFunc, token: string): string {
  const key = INVALID_GROUP_LABELS[token];
  return key ? _(key) : token;
}

/** Legado `BookSourcePart.getDisPlayNameGroup()`, without duplicated or machine-only groups. */
export function sourceDisplayName(source: {
  bookSourceName: string;
  bookSourceGroup?: string | null;
}): string {
  const name = source.bookSourceName.trim();
  const visible = visibleSourceGroups(source.bookSourceGroup).join(',');
  if (!visible || visible === name) return source.bookSourceName;
  return `${source.bookSourceName} (${visible})`;
}
