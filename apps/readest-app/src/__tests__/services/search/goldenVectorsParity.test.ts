// @vitest-environment node
// regression: SRV-QA-005 cross-language parity with bookroom-sdk/testdata/golden_vectors.json
import { readFileSync } from 'node:fs';
import { describe, expect, test } from 'vitest';
import { toSimplifiedCJK } from '@/services/search/cjkNormalize';
import { computeWorkKey } from '@/services/search/workGrouping';
import { partialMD5 } from '@/utils/md5';

interface WorkKeyGoldenVector {
  name: string;
  title: string;
  authors: string[];
  isbn?: string;
  seriesIndex?: number;
  fallbackId?: string;
  sdkOnly?: boolean;
  expectedWorkKey: string;
}

interface CJKGoldenVector {
  name: string;
  input: string;
  expected: string;
}

interface PartialMD5GoldenVector {
  name: string;
  pattern: string;
  size: number;
  expected: string;
}

interface GoldenVectorBundle {
  workKey: WorkKeyGoldenVector[];
  cjkNormalize: CJKGoldenVector[];
  partialMd5: PartialMD5GoldenVector[];
}

const vectors = JSON.parse(
  readFileSync(new URL('./golden_vectors.json', import.meta.url), 'utf8'),
) as GoldenVectorBundle;

const buildPatternBytes = (size: number): Uint8Array => {
  const bytes = new Uint8Array(size);
  for (let i = 0; i < size; i++) {
    bytes[i] = (i * 31 + (i >> 8)) & 0xff;
  }
  return bytes;
};

const bytesAsFile = (bytes: Uint8Array): File =>
  ({
    size: bytes.byteLength,
    slice(start?: number, end?: number) {
      const sliced = bytes.subarray(start ?? 0, end ?? bytes.byteLength);
      return {
        async arrayBuffer() {
          return sliced.buffer.slice(sliced.byteOffset, sliced.byteOffset + sliced.byteLength);
        },
      };
    },
  }) as unknown as File;

describe('cross-language golden vector parity with bookroom-sdk (SRV-QA-005)', () => {
  const cliWorkKeyVectors = vectors.workKey.filter((v) => !v.sdkOnly);

  test('includes at least 20 cross-language workKey vectors', () => {
    expect(cliWorkKeyVectors.length).toBeGreaterThanOrEqual(20);
  });

  for (const tc of cliWorkKeyVectors) {
    test(`workKey parity: ${tc.name}`, () => {
      const got = computeWorkKey({
        title: tc.title,
        authors: tc.authors,
        isbn: tc.isbn,
        seriesIndex: tc.seriesIndex,
      });
      expect(got).toBe(tc.expectedWorkKey);
    });
  }

  for (const tc of vectors.cjkNormalize) {
    test(`cjkNormalize parity: ${tc.name}`, () => {
      expect(toSimplifiedCJK(tc.input)).toBe(tc.expected);
    });
  }

  for (const tc of vectors.partialMd5) {
    test(`partialMD5 parity: ${tc.name} (${tc.size}B)`, async () => {
      expect(tc.pattern).toBe('i*31+(i>>8)');
      const got = await partialMD5(bytesAsFile(buildPatternBytes(tc.size)));
      expect(got).toBe(tc.expected);
    });
  }
});
