import { beforeEach, describe, expect, it, vi } from 'vitest';

const convertSpy = vi.hoisted(() => vi.fn());

vi.mock('@/utils/txt-worker', () => ({
  convertTxtToEpubWithFallback: convertSpy,
}));

vi.mock('foliate-js/paginator.js', () => ({}));

import { DocumentLoader } from '@/libs/document';

describe('DocumentLoader.openForImport TXT fast path (PERF-P2-3)', () => {
  beforeEach(() => {
    convertSpy.mockReset();
  });

  it('extracts TXT metadata without invoking full TXT-to-EPUB conversion', async () => {
    const content = '作者：刘慈欣\n\n第一章 科学边界\n\n这是一段用于语言检测的中文正文内容。';
    const file = new File([content], '《三体》.txt', { type: 'text/plain' });

    const { book, format } = await new DocumentLoader(file).openForImport();

    expect(format).toBe('TXT');
    expect(book.metadata.title).toBe('三体');
    expect(book.metadata.author).toBe('刘慈欣');
    expect(book.metadata.identifier).toBeTruthy();
    expect(book.sections).toHaveLength(1);
    expect(book.sections[0]?.size).toBe(file.size);
    expect(convertSpy).not.toHaveBeenCalled();
  });

  it('extracts filename author fallback when header has no author line', async () => {
    const content = 'Chapter 1\n\nCall me Ishmael. Some years ago, never mind how long precisely.';
    const file = new File([content], '《Moby Dick》[Herman Melville].txt', {
      type: 'text/plain',
    });

    const { book, format } = await new DocumentLoader(file).openForImport();

    expect(format).toBe('TXT');
    expect(book.metadata.title).toBe('Moby Dick');
    expect(book.metadata.author).toBe('Herman Melville');
    expect(convertSpy).not.toHaveBeenCalled();
  });
});
