export interface BalancedRowPlan {
  /** Ordered child index lists per visual row. For >= 2 items, every row has >= 2 items. */
  rows: number[][];
  /** True for any row whose items exceed containerWidth and therefore need flex-nowrap gentle shrink. */
  compactRows: boolean[];
}

function measureRowWidth(
  indices: readonly number[],
  widths: readonly number[],
  gap: number,
): number {
  if (indices.length === 0) return 0;
  let total = 0;
  for (let i = 0; i < indices.length; i++) {
    total += widths[indices[i]!] ?? 0;
  }
  return total + gap * (indices.length - 1);
}

/**
 * Computes balanced horizontal rows from measured natural chip widths so that NO row
 * (including the final row) ever contains a solitary orphan chip whenever `widths.length >= 2`.
 *
 * Strategy:
 * 1. Greedy natural line-packing using a small safety margin (`fitWidth = containerWidth - 2`).
 * 2. Whenever any row has length 1, cascade-borrow 1 item from the nearest earlier (or later)
 *    row with >= 3 items so every affected row stays within `fitWidth` at natural pill widths
 *    (e.g. `[4, 4, 4, 1]` -> `[4, 4, 3, 2]`, `[4, 1]` -> `[3, 2]`, `[3, 2, 1]` -> `[2, 2, 2]`).
 * 3. If no valid donor cascade exists (e.g. 3 wide chips wrapping `[2, 1]` or `[2, 2, 1]`),
 *    merge the orphan into its adjacent row and mark that row `compactRows[r] = true` so
 *    it uses `flex-nowrap` + gentle text truncation with zero horizontal overflow.
 */
export function computeBalancedRows(
  widths: readonly number[],
  containerWidth: number,
  gap: number,
): BalancedRowPlan {
  const n = widths.length;
  if (n === 0) return { rows: [], compactRows: [] };
  if (n === 1 || containerWidth <= 0) {
    return {
      rows: [Array.from({ length: n }, (_, i) => i)],
      compactRows: [false],
    };
  }

  const safeGap = Math.max(0, gap);
  const fitWidth = Math.max(1, containerWidth - 2);

  // 1. Greedy natural wrap
  const rows: number[][] = [];
  let cur: number[] = [];
  let curW = 0;

  for (let i = 0; i < n; i++) {
    const w = Math.max(0, widths[i] ?? 0);
    const addW = cur.length === 0 ? w : safeGap + w;
    if (cur.length > 0 && curW + addW > fitWidth) {
      rows.push(cur);
      cur = [i];
      curW = w;
    } else {
      cur.push(i);
      curW += addW;
    }
  }
  if (cur.length > 0) rows.push(cur);

  const compactRows: boolean[] = rows.map(() => false);

  // 2. Eliminate every single-chip row while preserving natural widths whenever possible
  let guard = n * 2 + 4;
  while (rows.length >= 2 && guard-- > 0) {
    let orphanIdx = -1;
    for (let r = rows.length - 1; r >= 0; r--) {
      if (rows[r]!.length === 1) {
        orphanIdx = r;
        break;
      }
    }
    if (orphanIdx === -1) break;

    let rebalanced = false;

    // 2a. Try cascading a steal downward from nearest earlier row with >= 3 items
    for (let donor = orphanIdx - 1; donor >= 0; donor--) {
      if (rows[donor]!.length < 3) continue;
      const candidate = rows.map((r) => [...r]);
      for (let k = orphanIdx; k >= donor + 1; k--) {
        const moved = candidate[k - 1]!.pop()!;
        candidate[k]!.unshift(moved);
      }
      let allFit = true;
      for (let k = donor + 1; k <= orphanIdx; k++) {
        if (measureRowWidth(candidate[k]!, widths, safeGap) > fitWidth) {
          allFit = false;
          break;
        }
      }
      if (allFit) {
        for (let k = donor; k <= orphanIdx; k++) {
          rows[k] = candidate[k]!;
          compactRows[k] = false;
        }
        rebalanced = true;
        break;
      }
    }

    if (rebalanced) continue;

    // 2b. Try cascading a steal upward from nearest later row with >= 3 items
    for (let donor = orphanIdx + 1; donor < rows.length; donor++) {
      if (rows[donor]!.length < 3) continue;
      const candidate = rows.map((r) => [...r]);
      for (let k = orphanIdx; k < donor; k++) {
        const moved = candidate[k + 1]!.shift()!;
        candidate[k]!.push(moved);
      }
      let allFit = true;
      for (let k = orphanIdx; k < donor; k++) {
        if (measureRowWidth(candidate[k]!, widths, safeGap) > fitWidth) {
          allFit = false;
          break;
        }
      }
      if (allFit) {
        for (let k = orphanIdx; k <= donor; k++) {
          rows[k] = candidate[k]!;
          compactRows[k] = false;
        }
        rebalanced = true;
        break;
      }
    }

    if (rebalanced) continue;

    // 2c. Fallback: merge orphan into adjacent row (compact flex-nowrap with gentle shrink if needed)
    if (orphanIdx > 0) {
      const merged = [...rows[orphanIdx - 1]!, ...rows[orphanIdx]!];
      rows.splice(orphanIdx - 1, 2, merged);
      const isCompact = measureRowWidth(merged, widths, safeGap) > fitWidth;
      compactRows.splice(orphanIdx - 1, 2, isCompact);
    } else {
      const merged = [...rows[0]!, ...rows[1]!];
      rows.splice(0, 2, merged);
      const isCompact = measureRowWidth(merged, widths, safeGap) > fitWidth;
      compactRows.splice(0, 2, isCompact);
    }
  }

  return { rows, compactRows };
}
