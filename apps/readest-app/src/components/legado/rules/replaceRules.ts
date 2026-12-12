// Ported from 阅读Sigma (legado-E) `data/entities/ReplaceRule.kt` (getDisplayNameGroup, isValid),
// `data/dao/ReplaceRuleDao.kt` search queries and `ui/replace/ReplaceRuleActivity.kt`
// (https://github.com/Luoyacheng/legado-E, GPL-3.0).

import type { LegadoReplaceRule } from '@/services/bookroom/discoverApi';

/** Legado `AppPattern.splitGroupRegex`. */
const GROUP_SPLIT = /[,;，；]/;

export const GROUP_QUERY_PREFIX = 'group:';

export function splitGroups(group: string | undefined): string[] {
  if (!group) return [];
  return group
    .split(GROUP_SPLIT)
    .map((g) => g.trim())
    .filter(Boolean);
}

/** Legado `ReplaceRule.getDisplayNameGroup`: `name (group)` when grouped. */
export function displayNameGroup(rule: LegadoReplaceRule): string {
  const name = rule.name ?? '';
  return rule.group?.trim() ? `${name} (${rule.group})` : name;
}

/** Search keys the group menu writes into the search box (Legado sets the SearchView query). */
export interface ReplaceRuleQueryKeys {
  enabled: string;
  disabled: string;
  noGroup: string;
}

/**
 * Local equivalent of `ReplaceRuleActivity.observeReplaceRuleData`: the query is either a
 * menu keyword (enabled / disabled / ungrouped / `group:<name>`) or free text matched against
 * name and group.
 */
export function filterReplaceRules<T extends LegadoReplaceRule>(
  rules: T[],
  query: string,
  keys: ReplaceRuleQueryKeys,
): T[] {
  const q = query.trim();
  if (!q) return rules;
  if (q === keys.enabled) return rules.filter((r) => r.isEnabled);
  if (q === keys.disabled) return rules.filter((r) => !r.isEnabled);
  if (q === keys.noGroup) return rules.filter((r) => splitGroups(r.group).length === 0);
  if (q.startsWith(GROUP_QUERY_PREFIX)) {
    const group = q.slice(GROUP_QUERY_PREFIX.length).trim();
    return rules.filter((r) => splitGroups(r.group).includes(group));
  }
  const needle = q.toLowerCase();
  return rules.filter(
    (r) =>
      (r.name ?? '').toLowerCase().includes(needle) ||
      (r.group ?? '').toLowerCase().includes(needle),
  );
}

// Java inline flags at the very start (`(?i)`, `(?s)`, …) are common in Legado rules but are
// not JavaScript syntax; they do not change whether the rest of the pattern is well formed.
const LEADING_INLINE_FLAGS = /^(?:\(\?[imsux]+\))+/;

/** Legado `ReplaceRule.isValid`. */
export function isValidReplacePattern(pattern: string, isRegex: boolean): boolean {
  if (!pattern) return false;
  if (!isRegex) return true;
  try {
    new RegExp(pattern.replace(LEADING_INLINE_FLAGS, ''));
  } catch {
    return false;
  }
  // Compiles, but a dangling `|` matches the empty string everywhere and stalls replacement.
  return !(pattern.endsWith('|') && !pattern.endsWith('\\|'));
}
