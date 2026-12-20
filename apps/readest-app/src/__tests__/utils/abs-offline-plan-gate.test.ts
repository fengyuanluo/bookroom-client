// @vitest-environment node
import { describe, expect, test } from 'vitest';

import {
  ABS_OFFLINE_REQUIRES_PREMIUM,
  isAbsOfflineAllowed,
  isAbsOfflineInPlan,
} from '@/utils/access';

describe('BookRoom ABS offline plan gate (unrestricted)', () => {
  test('disables the commercial paywall for all plans', () => {
    expect(ABS_OFFLINE_REQUIRES_PREMIUM).toBe(false);
    expect(isAbsOfflineInPlan('free', false)).toBe(true);
    expect(isAbsOfflineInPlan('purchase', false)).toBe(true);
    expect(isAbsOfflineAllowed('free', false)).toBe(true);
    expect(isAbsOfflineAllowed('plus', false)).toBe(true);
    expect(isAbsOfflineAllowed('pro', false)).toBe(true);
    expect(isAbsOfflineAllowed('purchase', false)).toBe(true);
    expect(isAbsOfflineAllowed()).toBe(true);
  });
});
