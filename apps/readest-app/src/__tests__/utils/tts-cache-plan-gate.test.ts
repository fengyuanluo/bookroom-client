// @vitest-environment node
import { describe, expect, test } from 'vitest';

import { TTS_CACHE_REQUIRES_PREMIUM, isTTSCacheAllowed, isTTSCacheInPlan } from '@/utils/access';

describe('BookRoom TTS cache plan gate (unrestricted)', () => {
  test('disables the commercial paywall for all plans', () => {
    expect(TTS_CACHE_REQUIRES_PREMIUM).toBe(false);
    expect(isTTSCacheInPlan('free', false)).toBe(true);
    expect(isTTSCacheInPlan('purchase', false)).toBe(true);
    expect(isTTSCacheAllowed('free', false)).toBe(true);
    expect(isTTSCacheAllowed('plus', false)).toBe(true);
    expect(isTTSCacheAllowed('pro', false)).toBe(true);
    expect(isTTSCacheAllowed('purchase', false)).toBe(true);
    expect(isTTSCacheAllowed()).toBe(true);
  });
});
