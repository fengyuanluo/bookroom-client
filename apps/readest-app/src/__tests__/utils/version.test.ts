// @vitest-environment node
import { describe, test, expect, vi, afterEach } from 'vitest';
import { parseUpdateVersion, isUpdateNewer, getDefaultUpdateChannel } from '@/utils/version';
import * as versionUtils from '@/utils/version';

afterEach(() => {
  vi.restoreAllMocks();
  vi.resetModules();
});

describe('parseUpdateVersion', () => {
  test('parses a stable version', () => {
    expect(parseUpdateVersion('0.11.4')).toEqual({ base: '0.11.4', stamp: null, isNightly: false });
  });
  test('parses a legacy 10-digit nightly stamp normalized to 12 digits', () => {
    expect(parseUpdateVersion('0.11.4-2026061406')).toEqual({
      base: '0.11.4',
      stamp: 202606140600,
      isNightly: true,
    });
  });
  test('parses a 12-digit nightly stamp', () => {
    expect(parseUpdateVersion('0.12.26-202612062030')).toEqual({
      base: '0.12.26',
      stamp: 202612062030,
      isNightly: true,
    });
  });
  test('non-10/12-digit prerelease is not a nightly stamp', () => {
    expect(parseUpdateVersion('0.11.4-rc.1')).toEqual({
      base: '0.11.4',
      stamp: null,
      isNightly: false,
    });
    expect(parseUpdateVersion('0.11.4-2026')).toEqual({
      base: '0.11.4',
      stamp: null,
      isNightly: false,
    });
    expect(parseUpdateVersion('0.12.26-20261206201')).toEqual({
      base: '0.12.26',
      stamp: null,
      isNightly: false,
    });
  });
  test('returns null for malformed input', () => {
    expect(parseUpdateVersion('')).toBeNull();
    expect(parseUpdateVersion('not-a-version')).toBeNull();
  });
});

describe('isUpdateNewer', () => {
  const cases: Array<[string, string, boolean]> = [
    ['0.11.5', '0.11.4-2026061406', true],
    ['0.11.4-2026061506', '0.11.4-2026061406', true],
    ['0.11.4-2026061406', '0.11.4-2026061506', false],
    ['0.11.4', '0.11.4-2026061406', false],
    ['0.11.4-2026061406', '0.11.4', true],
    ['0.11.5-2026070106', '0.11.4', true],
    ['0.11.4', '0.11.4', false],
    ['0.11.4-2026061406', '0.11.4-2026061406', false],
    ['0.11.4-rc.1', '0.11.4', false],
    ['', '0.11.4', false],
    ['0.11.4', '', false],
    // 12-digit stamps and 10-digit <-> 12-digit parity
    ['0.12.26-202612062030', '0.12.26-2026120620', true],
    ['0.12.26-2026120620', '0.12.26-202612062030', false],
    ['0.12.26-202612062100', '0.12.26-202612062059', true],
    ['0.12.26-202612062059', '0.12.26-202612062100', false],
    ['0.12.26-2026120621', '0.12.26-202612062059', true],
    ['0.12.26-202612062059', '0.12.26-2026120621', false],
    ['0.12.26-202612062000', '0.12.26-2026120620', false],
    ['0.12.26-2026120620', '0.12.26-202612062000', false],
    ['0.12.26-202612062030', '0.12.26', true],
    ['0.12.26', '0.12.26-202612062030', false],
    ['0.12.27', '0.12.26-202612062030', true],
    ['0.12.26-20261206201', '0.12.26', false],
  ];
  test.each(cases)('isUpdateNewer(%s, %s) === %s', (candidate, current, expected) => {
    expect(isUpdateNewer(candidate, current)).toBe(expected);
  });
});

describe('getDefaultUpdateChannel', () => {
  test('returns stable for the stable package.json version', () => {
    expect(getDefaultUpdateChannel()).toBe('stable');
  });

  test('returns nightly when app version has a 12-digit or 10-digit nightly stamp', async () => {
    vi.resetModules();
    vi.doMock('../../../package.json', () => ({
      default: { version: '0.12.26-202612062030' },
      version: '0.12.26-202612062030',
    }));
    const mod = await import('@/utils/version');
    expect(mod.getDefaultUpdateChannel()).toBe('nightly');
    const constants = await import('@/services/constants');
    expect(constants.DEFAULT_SYSTEM_SETTINGS.updateChannel).toBe('nightly');
    vi.doUnmock('../../../package.json');
  });

  test('returns stable for non-nightly prerelease like rc.1', async () => {
    vi.resetModules();
    vi.doMock('../../../package.json', () => ({
      default: { version: '0.12.26-rc.1' },
      version: '0.12.26-rc.1',
    }));
    const mod = await import('@/utils/version');
    expect(mod.getDefaultUpdateChannel()).toBe('stable');
    vi.doUnmock('../../../package.json');
    void versionUtils;
  });
});
