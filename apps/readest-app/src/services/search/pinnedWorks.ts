const pinnedWorkKeys = new Set<string>();

/**
 * Update the currently hovered/visible workKeys pinned by the viewport during
 * live streaming search so `IncrementalWorkGrouper` never rewrites an in-view workKey.
 */
export function setPinnedWorkKeys(keys: Iterable<string>): void {
  pinnedWorkKeys.clear();
  for (const key of keys) {
    if (key) pinnedWorkKeys.add(key);
  }
}

export function getPinnedWorkKeys(): ReadonlySet<string> {
  return pinnedWorkKeys;
}
