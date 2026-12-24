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

function countTrailingBackslashes(str: string, beforeIndex: number): number {
  let count = 0;
  for (let i = beforeIndex - 1; i >= 0 && str[i] === '\\'; i -= 1) {
    count += 1;
  }
  return count;
}

/**
 * Checks whether a regex body contains an unescaped empty alternation branch
 * (such as `|foo`, `foo|`, `foo\\|`, `foo||bar`, `(|foo)`, `(foo|)`, `(?:bar|)`),
 * or nested unbounded quantifiers that risk catastrophic backtracking (ReDoS),
 * without using lookbehind syntax.
 */
function hasUnsafeAlternationOrQuantifier(body: string): boolean {
  interface GroupFrame {
    sawPipe: boolean;
    branchEmpty: boolean;
    hasRepetition: boolean;
  }

  const stack: GroupFrame[] = [{ sawPipe: false, branchEmpty: true, hasRepetition: false }];
  let inCharClass = false;
  let lastAtomWasGroupWithRepetition = false;

  const parseBraceQuantifier = (start: number): { end: number; repeating: boolean } | null => {
    const rest = body.slice(start);
    const match = /^\{(\d+)(?:,(\d*))?\}/.exec(rest);
    if (!match) return null;
    const min = Number.parseInt(match[1]!, 10);
    const maxRaw = match[2];
    const repeating =
      maxRaw === '' ? true : maxRaw !== undefined ? Number.parseInt(maxRaw, 10) > 1 : min > 1;
    return { end: start + match[0].length - 1, repeating };
  };

  for (let i = 0; i < body.length; i += 1) {
    const ch = body[i]!;
    if (ch === '\\') {
      // Skip the escaped character.
      i += 1;
      if (!inCharClass) {
        stack[stack.length - 1]!.branchEmpty = false;
        lastAtomWasGroupWithRepetition = false;
      }
      continue;
    }

    if (inCharClass) {
      if (ch === ']') {
        inCharClass = false;
        stack[stack.length - 1]!.branchEmpty = false;
        lastAtomWasGroupWithRepetition = false;
      }
      continue;
    }

    if (ch === '[') {
      inCharClass = true;
      lastAtomWasGroupWithRepetition = false;
      continue;
    }

    if (ch === '(') {
      stack.push({ sawPipe: false, branchEmpty: true, hasRepetition: false });
      lastAtomWasGroupWithRepetition = false;
      // Skip non-capturing / lookahead / named-group header so `?` is not treated as a quantifier.
      if (body[i + 1] === '?') {
        const next = body[i + 2];
        if (next === ':' || next === '=' || next === '!') {
          i += 2;
        } else if (next === '<') {
          const closeAngle = body.indexOf('>', i + 3);
          if (closeAngle !== -1) i = closeAngle;
        }
      }
      continue;
    }

    if (ch === ')') {
      const closed = stack.pop();
      if (!closed || stack.length === 0) return true;
      if (closed.sawPipe && closed.branchEmpty) return true;
      const parent = stack[stack.length - 1]!;
      parent.branchEmpty = false;
      if (closed.hasRepetition) parent.hasRepetition = true;
      lastAtomWasGroupWithRepetition = closed.hasRepetition;
      continue;
    }

    if (ch === '|') {
      const frame = stack[stack.length - 1]!;
      if (frame.branchEmpty) return true;
      frame.sawPipe = true;
      frame.branchEmpty = true;
      lastAtomWasGroupWithRepetition = false;
      continue;
    }

    if (ch === '+' || ch === '*') {
      if (lastAtomWasGroupWithRepetition) return true;
      stack[stack.length - 1]!.hasRepetition = true;
      lastAtomWasGroupWithRepetition = false;
      if (body[i + 1] === '?') i += 1;
      continue;
    }

    if (ch === '?') {
      lastAtomWasGroupWithRepetition = false;
      continue;
    }

    if (ch === '{') {
      const quant = parseBraceQuantifier(i);
      if (quant) {
        if (quant.repeating) {
          if (lastAtomWasGroupWithRepetition) return true;
          stack[stack.length - 1]!.hasRepetition = true;
        }
        lastAtomWasGroupWithRepetition = false;
        i = quant.end;
        if (body[i + 1] === '?') i += 1;
        continue;
      }
    }

    stack[stack.length - 1]!.branchEmpty = false;
    lastAtomWasGroupWithRepetition = false;
  }

  const root = stack[0]!;
  if (root.sawPipe && root.branchEmpty) return true;
  if (body.endsWith('|') && countTrailingBackslashes(body, body.length - 1) % 2 === 0) {
    return true;
  }
  return false;
}

/** Legado `ReplaceRule.isValid` with empty-match and nested-quantifier guards. */
export function isValidReplacePattern(pattern: string, isRegex: boolean): boolean {
  if (!pattern) return false;
  if (!isRegex) return true;
  const body = pattern.replace(LEADING_INLINE_FLAGS, '');
  if (!body) return false;
  let compiled: RegExp;
  try {
    compiled = new RegExp(body);
  } catch {
    return false;
  }
  if (hasUnsafeAlternationOrQuantifier(body)) return false;
  // Reject patterns that match the empty string everywhere and stall replacement.
  if (compiled.test('')) return false;
  return true;
}
