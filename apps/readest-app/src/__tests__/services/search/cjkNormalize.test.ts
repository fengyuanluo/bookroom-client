// @vitest-environment node
import { describe, expect, test } from 'vitest';
import { CJK_NORMALIZE_PAIR_COUNT, toSimplifiedCJK } from '@/services/search/cjkNormalize';

describe('cjkNormalize', () => {
  test('contains a compact, high-frequency T2S lookup map with zero external deps', () => {
    expect(CJK_NORMALIZE_PAIR_COUNT).toBeGreaterThanOrEqual(1500);
    expect(CJK_NORMALIZE_PAIR_COUNT).toBeLessThanOrEqual(3000);
  });

  test('normalizes high-frequency Traditional book titles, authors, and publishing terms', () => {
    expect(toSimplifiedCJK('《三體》')).toBe('《三体》');
    expect(toSimplifiedCJK('劉慈欣')).toBe('刘慈欣');
    expect(toSimplifiedCJK('紅樓夢')).toBe('红楼梦');
    expect(toSimplifiedCJK('臺灣歷史哲學經濟關係戰爭')).toBe('台湾历史哲学经济关系战争');
    expect(toSimplifiedCJK('系統設定與開發實戰')).toBe('系统设定与开发实战');
    expect(toSimplifiedCJK('產産說説沒没戶户淨凈裏裡為爲僞偽衆眾羣群啓啟閲閱衞衛')).toBe(
      '产产说说没没户户净净里里为为伪伪众众群群启启阅阅卫卫',
    );
    expect(toSimplifiedCJK('詭秘之主·愛潛水的烏賊')).toBe('诡秘之主·爱潜水的乌贼');
    expect(toSimplifiedCJK('慶餘年 貓膩 著')).toBe('庆余年 猫腻 著');
  });

  test('handles context-sensitive phrases (乾/覆/鍊/藉/瞭) and keeps 著 intact', () => {
    expect(toSimplifiedCJK('乾坤大挪移')).toBe('乾坤大挪移');
    expect(toSimplifiedCJK('乾淨乾燥乾杯餅乾乾脆')).toBe('干净干燥干杯饼干干脆');
    expect(toSimplifiedCJK('覆蓋範圍')).toBe('覆盖范围');
    expect(toSimplifiedCJK('反覆回覆答覆')).toBe('反复回复答复');
    expect(toSimplifiedCJK('珍珠項鍊與修鍊')).toBe('珍珠项链与修炼');
    expect(toSimplifiedCJK('藉口與憑藉')).toBe('借口与凭借');
    expect(toSimplifiedCJK('一目瞭然與瞭望')).toBe('一目了然与瞭望');
    expect(toSimplifiedCJK('金庸著')).toBe('金庸著');
  });

  test('is idempotent and preserves ASCII, Latin case, and surrogate pairs', () => {
    const samples = [
      'Dune (Vol. 1) - Frank Herbert',
      '《三體》【精校版】',
      '📚 臺灣文學史 1984',
      '乾坤與乾淨',
      '',
    ];
    for (const s of samples) {
      const once = toSimplifiedCJK(s);
      const twice = toSimplifiedCJK(once);
      expect(twice).toBe(once);
    }
    expect(toSimplifiedCJK('Harry Potter')).toBe('Harry Potter');
    expect(toSimplifiedCJK(null)).toBe('');
    expect(toSimplifiedCJK(undefined)).toBe('');
  });
});
