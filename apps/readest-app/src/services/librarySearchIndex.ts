import type { Book } from '@/types/book';
import type { DatabaseRow, DatabaseService } from '@/types/database';
import type { AppService } from '@/types/system';
import { foldValue } from '@/utils/containsSearch';

/**
 * Consolidated search index/cache: `<Books>/library_search.db`.
 * Holds per-book section text, folded text, 4096-bit 2-gram Bloom prefilter
 * blobs, and TOC node spans keyed by `book_hash` so subsequent searches
 * never open book archives or open N per-book SQLite files.
 *
 * Bump SEARCH_INDEX_VERSION whenever text extraction, folding, or Bloom
 * layout changes so stale entries rebuild on the next search.
 */
export const LIBRARY_SEARCH_DB_PATH = 'library_search.db';
export const SEARCH_INDEX_VERSION = 4;

export const BLOOM_CHUNK_CHARS = 2048;
export const BLOOM_BYTES_PER_CHUNK = 512;
export const BLOOM_BITS_PER_CHUNK = BLOOM_BYTES_PER_CHUNK * 8; // 4096 bits
export const BLOOM_HASH_COUNT = 3;

// Maximal folding (caseless + diacriticless) with the default locale: any
// occurrence under any stricter search config folds into an occurrence in
// this form, so Bloom + LIKE over the folded needle is a superset prefilter
// for contains/whole-words. The production matcher on original text remains
// the final arbiter of matches and offsets. Turkish and Azerbaijani lowercase
// I to ı, which the default locale leaves apart from i, so ı folds to i too
// (#8393).
const FOLD_OPTIONS = { matchCase: false, matchDiacritics: false };
const foldForPrefilter = (value: string) => foldValue(value, FOLD_OPTIONS).replace(/ı/g, 'i');

type IndexAppService = Pick<AppService, 'openDatabase'>;

export interface SearchIndexMeta {
  // Size of the book file the index was built from, kept in the `updated_at`
  // column, which held book.updatedAt until every progress save made it stale
  // (#7584).
  fileSize: number;
  version: number;
  totalSections: number;
  complete: boolean;
  // Hash of the TOC the node tree was built from.
  navHash: string;
}

export type SearchIndexSection = {
  idx: number;
  label: string;
  text: string;
};

interface MetaRow extends DatabaseRow {
  updated_at: number;
  version: number;
  total_sections: number;
  complete: number;
  nav_hash: string;
}

interface SectionRow extends DatabaseRow {
  idx: number;
  label: string;
  text: string;
}

interface BloomRow extends DatabaseRow {
  idx: number;
  ngram_bloom: Uint8Array | ArrayBuffer | null;
}

// Per-DB write queue mutex so concurrent book indexing / cleanup never
// interleaves BEGIN/COMMIT transactions on the shared library_search.db handle.
const dbWriteQueues = new WeakMap<DatabaseService, Promise<void>>();

export const runSerializedDbWrite = <T>(db: DatabaseService, op: () => Promise<T>): Promise<T> => {
  const prev = dbWriteQueues.get(db) ?? Promise.resolve();
  const next = prev.catch(() => {}).then(op);
  const tail = next.then(
    () => undefined,
    () => undefined,
  );
  dbWriteQueues.set(db, tail);
  return next;
};

const runInTransaction = async (db: DatabaseService, op: () => Promise<void>): Promise<void> => {
  await db.execute('BEGIN');
  try {
    await op();
    await db.execute('COMMIT');
  } catch (error) {
    await db.execute('ROLLBACK').catch(() => {});
    throw error;
  }
};

const bigramBitOffsets = (
  c0: number,
  c1: number,
): [number, number, number, number, number, number] => {
  let x = ((c0 & 0xffff) | ((c1 & 0xffff) << 16)) >>> 0;
  x = Math.imul(x ^ (x >>> 16), 0x85ebca6b) >>> 0;
  x = Math.imul(x ^ (x >>> 13), 0xc2b2ae35) >>> 0;
  const h1 = (x ^ (x >>> 16)) >>> 0;

  let y = (((c1 & 0xffff) | ((c0 & 0xffff) << 16)) ^ 0x9e3779b9) >>> 0;
  y = Math.imul(y ^ (y >>> 15), 0x27d4eb2f) >>> 0;
  const h2 = ((y ^ (y >>> 15)) | 1) >>> 0;

  const b0 = h1 & 4095;
  const b1 = (h1 + h2) & 4095;
  const b2 = (h1 + Math.imul(2, h2)) & 4095;
  return [b0 >>> 3, 1 << (b0 & 7), b1 >>> 3, 1 << (b1 & 7), b2 >>> 3, 1 << (b2 & 7)];
};

/**
 * Build packed 512-byte (4,096-bit, k=3) 2-gram Bloom filters across 2,048-char
 * chunks of `foldedText`. Each bigram `(pos, pos + 1)` lands in chunk
 * `Math.floor(pos / 2048)`, guaranteeing zero false negatives across chunk boundaries.
 */
export const buildSectionNgramBloom = (foldedText: string): Uint8Array | null => {
  if (foldedText.length < 2) return null;
  const chunkCount = Math.ceil(foldedText.length / BLOOM_CHUNK_CHARS);
  const bloom = new Uint8Array(chunkCount * BLOOM_BYTES_PER_CHUNK);

  for (let pos = 0; pos < foldedText.length - 1; pos++) {
    const chunkBase = Math.floor(pos / BLOOM_CHUNK_CHARS) * BLOOM_BYTES_PER_CHUNK;
    const [o0, m0, o1, m1, o2, m2] = bigramBitOffsets(
      foldedText.charCodeAt(pos),
      foldedText.charCodeAt(pos + 1),
    );
    bloom[chunkBase + o0]! |= m0;
    bloom[chunkBase + o1]! |= m1;
    bloom[chunkBase + o2]! |= m2;
  }

  return bloom;
};

const toBloomUint8Array = (raw: unknown): Uint8Array | null => {
  if (raw == null) return null;
  if (raw instanceof Uint8Array) return raw;
  if (raw instanceof ArrayBuffer) return new Uint8Array(raw);
  if (ArrayBuffer.isView(raw)) {
    return new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
  }
  return null;
};

interface QueryBigramCheck {
  chunkDelta: number;
  o0: number;
  m0: number;
  o1: number;
  m1: number;
  o2: number;
  m2: number;
}

const compileQueryBloomChecks = (foldedQuery: string): QueryBigramCheck[] => {
  const checks: QueryBigramCheck[] = [];
  for (let j = 0; j < foldedQuery.length - 1; j++) {
    const [o0, m0, o1, m1, o2, m2] = bigramBitOffsets(
      foldedQuery.charCodeAt(j),
      foldedQuery.charCodeAt(j + 1),
    );
    checks.push({
      chunkDelta: Math.floor(j / BLOOM_CHUNK_CHARS),
      o0,
      m0,
      o1,
      m1,
      o2,
      m2,
    });
  }
  return checks;
};

const chunkMatchesBigram = (
  bytes: Uint8Array,
  chunkIdx: number,
  check: QueryBigramCheck,
): boolean => {
  const base = chunkIdx * BLOOM_BYTES_PER_CHUNK;
  return (
    (bytes[base + check.o0]! & check.m0) !== 0 &&
    (bytes[base + check.o1]! & check.m1) !== 0 &&
    (bytes[base + check.o2]! & check.m2) !== 0
  );
};

/**
 * Superset Bloom filter check for folded `contains`/`whole-words` queries with
 * length >= 2. Fail-open on null or non-aligned blobs and 1-char queries.
 */
export const sectionBloomMatchesQuery = (
  rawBloom: unknown,
  foldedQuery: string,
  precompiledChecks?: QueryBigramCheck[],
): boolean => {
  if (foldedQuery.length < 2) return true;
  const bytes = toBloomUint8Array(rawBloom);
  if (!bytes || bytes.byteLength === 0 || bytes.byteLength % BLOOM_BYTES_PER_CHUNK !== 0) {
    return true;
  }
  const numChunks = bytes.byteLength / BLOOM_BYTES_PER_CHUNK;
  const checks = precompiledChecks ?? compileQueryBloomChecks(foldedQuery);
  if (checks.length === 0) return true;

  const maxChunkDelta = checks[checks.length - 1]!.chunkDelta;
  for (let startChunk = 0; startChunk + maxChunkDelta < numChunks; startChunk++) {
    if (!chunkMatchesBigram(bytes, startChunk, checks[0]!)) {
      continue;
    }
    let allMatched = true;
    for (let i = 1; i < checks.length; i++) {
      const check = checks[i]!;
      const cLow = startChunk + check.chunkDelta;
      const cHigh = cLow + 1;
      const hitLow = chunkMatchesBigram(bytes, cLow, check);
      const hitHigh = cHigh < numChunks && chunkMatchesBigram(bytes, cHigh, check);
      if (!hitLow && !hitHigh) {
        allMatched = false;
        break;
      }
    }
    if (allMatched) return true;
  }
  return false;
};

export const openLibrarySearchDb = (
  appService: IndexAppService,
  _book?: Book,
): Promise<DatabaseService> =>
  appService.openDatabase('library-search', LIBRARY_SEARCH_DB_PATH, 'Books');

export const readSearchIndexMeta = async (
  db: DatabaseService,
  bookHash: string,
): Promise<SearchIndexMeta | null> => {
  const rows = await db.select<MetaRow>(
    'SELECT updated_at, version, total_sections, complete, nav_hash FROM search_meta WHERE book_hash = ?',
    [bookHash],
  );
  const row = rows[0];
  if (!row) return null;
  return {
    fileSize: row.updated_at,
    version: row.version,
    totalSections: row.total_sections,
    complete: row.complete === 1,
    navHash: row.nav_hash,
  };
};

// Not keyed on book.updatedAt: every progress save restamps it (#7584). The
// book directory is named by the file's content hash, but a book imported in
// place is read from the user's own file, which can be edited without a new
// hash, so the file size must still match. With no local file to compare
// (`fileSize` null), the index is all there is.
export const isSearchIndexFresh = (
  meta: SearchIndexMeta | null,
  fileSize: number | null,
): boolean =>
  !!meta &&
  meta.complete &&
  meta.version === SEARCH_INDEX_VERSION &&
  (fileSize == null || meta.fileSize === fileSize);

export const deleteSearchIndexBook = async (
  db: DatabaseService,
  bookHash: string,
): Promise<void> => {
  await runSerializedDbWrite(db, () =>
    runInTransaction(db, async () => {
      await db.execute('DELETE FROM search_sections WHERE book_hash = ?', [bookHash]);
      await db.execute('DELETE FROM search_nodes WHERE book_hash = ?', [bookHash]);
      await db.execute('DELETE FROM search_meta WHERE book_hash = ?', [bookHash]);
    }),
  );
};

export interface StoredSearchIndex {
  sections: Set<number>;
  nodes: number;
}

// Returns what an earlier build of the same book file, version and TOC stored
// before it was interrupted (#8114): the build only needs the rest. Anything
// else starts over.
export const beginSearchIndex = async (
  db: DatabaseService,
  bookHash: string,
  fileSize: number,
  totalSections: number,
  navHash: string,
): Promise<StoredSearchIndex> => {
  return runSerializedDbWrite(db, async () => {
    const meta = await readSearchIndexMeta(db, bookHash);
    if (
      meta?.version === SEARCH_INDEX_VERSION &&
      meta.fileSize === fileSize &&
      meta.totalSections === totalSections &&
      meta.navHash === navHash
    ) {
      const rows = await db.select<{ idx: number }>(
        'SELECT idx FROM search_sections WHERE book_hash = ?',
        [bookHash],
      );
      const [nodes] = await db.select<{ count: number }>(
        'SELECT COUNT(*) AS count FROM search_nodes WHERE book_hash = ?',
        [bookHash],
      );
      return {
        sections: new Set(rows.map(({ idx }) => idx)),
        nodes: Number(nodes?.count ?? 0),
      };
    }
    await runInTransaction(db, async () => {
      await db.execute('DELETE FROM search_sections WHERE book_hash = ?', [bookHash]);
      await db.execute('DELETE FROM search_nodes WHERE book_hash = ?', [bookHash]);
      await db.execute('DELETE FROM search_meta WHERE book_hash = ?', [bookHash]);
      await db.execute(
        'INSERT INTO search_meta (book_hash, updated_at, version, total_sections, complete, nav_hash) VALUES (?, ?, ?, ?, 0, ?)',
        [bookHash, fileSize, SEARCH_INDEX_VERSION, totalSections, navHash],
      );
    });
    return { sections: new Set(), nodes: 0 };
  });
};

export const writeSearchIndexSectionsBatch = async (
  db: DatabaseService,
  bookHash: string,
  sections: SearchIndexSection[],
): Promise<void> => {
  if (sections.length === 0) return;
  const prepared = sections.map((section) => {
    const folded = foldForPrefilter(section.text);
    const bloom = buildSectionNgramBloom(folded);
    return {
      idx: section.idx,
      label: section.label,
      text: section.text,
      folded: folded === section.text ? null : folded,
      bloom,
    };
  });
  await runSerializedDbWrite(db, () =>
    runInTransaction(db, async () => {
      for (const item of prepared) {
        await db.execute(
          'INSERT OR REPLACE INTO search_sections (book_hash, idx, label, text, folded, ngram_bloom) VALUES (?, ?, ?, ?, ?, ?)',
          [bookHash, item.idx, item.label, item.text, item.folded, item.bloom],
        );
      }
    }),
  );
};

export const writeSearchIndexSection = async (
  db: DatabaseService,
  bookHash: string,
  idx: number,
  label: string,
  text: string,
): Promise<void> => {
  await writeSearchIndexSectionsBatch(db, bookHash, [{ idx, label, text }]);
};

// Turso is WAL-only (PRAGMA journal_mode = DELETE is ignored) and implements
// no auto-checkpoint (see statisticsDb), so without an explicit checkpoint
// every indexed byte stays in library_search.db-wal. Fold the WAL after the
// build burst so the main file stays consolidated on disk.
export const checkpointSearchIndex = async (db: DatabaseService): Promise<void> => {
  await runSerializedDbWrite(db, () =>
    db.execute('PRAGMA wal_checkpoint(TRUNCATE)').then(
      () => {},
      () => {},
    ),
  );
};

export const completeSearchIndex = async (db: DatabaseService, bookHash: string): Promise<void> => {
  await runSerializedDbWrite(db, () =>
    db.execute('UPDATE search_meta SET complete = 1 WHERE book_hash = ?', [bookHash]),
  );
  await checkpointSearchIndex(db);
};

export interface SearchIndexNode {
  nodeId: number;
  parentId: number | null;
  ord: number;
  depth: number;
  label: string;
  sectionStart: number;
  sectionEnd: number;
}

interface TocLikeItem {
  label: string;
  href: string;
  subitems?: TocLikeItem[];
}

// FNV-1a over the structural TOC content (labels, hrefs, nesting). Stable
// across runs; used to detect TOC changes that leave the book file untouched.
export const hashSearchToc = (toc: TocLikeItem[] | undefined): string => {
  let hash = 0x811c9dc5;
  const mix = (value: string) => {
    for (let index = 0; index < value.length; index++) {
      hash ^= value.charCodeAt(index);
      hash = Math.imul(hash, 0x01000193) >>> 0;
    }
  };
  const walk = (items: TocLikeItem[]) => {
    for (const item of items) {
      mix(item.label ?? '');
      mix('\u0001');
      mix(item.href ?? '');
      mix('\u0002');
      if (item.subitems?.length) {
        mix('[');
        walk(item.subitems);
        mix(']');
      }
    }
  };
  walk(toc ?? []);
  return hash.toString(16);
};

/**
 * Flatten a book TOC into pre-order node rows with section-level spans: a
 * node spans from its own resolved section to just before the next node at
 * the same or shallower depth. Unresolvable hrefs inherit the preceding
 * node's start so the tree stays contiguous.
 */
export const buildSearchIndexNodes = (
  toc: TocLikeItem[] | undefined,
  resolveSection: (href: string) => number | undefined,
  totalSections: number,
): SearchIndexNode[] => {
  if (!toc?.length || totalSections <= 0) return [];
  const nodes: SearchIndexNode[] = [];
  const walk = (items: TocLikeItem[], parentId: number | null, depth: number) => {
    for (const [ord, item] of items.entries()) {
      const nodeId = nodes.length;
      const resolved = resolveSection(item.href);
      const previousStart = nodes.at(-1)?.sectionStart ?? 0;
      const sectionStart = Math.min(
        Math.max(resolved ?? previousStart, previousStart),
        totalSections - 1,
      );
      nodes.push({
        nodeId,
        parentId,
        ord,
        depth,
        label: item.label ?? '',
        sectionStart,
        sectionEnd: totalSections - 1,
      });
      if (item.subitems?.length) walk(item.subitems, nodeId, depth + 1);
    }
  };
  walk(toc, null, 0);
  for (const [index, node] of nodes.entries()) {
    for (let next = index + 1; next < nodes.length; next++) {
      if (nodes[next]!.depth <= node.depth) {
        node.sectionEnd = Math.max(node.sectionStart, nodes[next]!.sectionStart - 1);
        break;
      }
    }
  }
  return nodes;
};

// Rows per INSERT: each statement is a round trip, which a 6,020-entry TOC
// paid one entry at a time (#8398). 100 rows bind 800 parameters (with
// book_hash), under SQLite's historical limit of 999.
const NODES_PER_INSERT = 100;

export const writeSearchIndexNodes = async (
  db: DatabaseService,
  bookHash: string,
  nodes: SearchIndexNode[],
): Promise<void> => {
  await runSerializedDbWrite(db, () =>
    runInTransaction(db, async () => {
      await db.execute('DELETE FROM search_nodes WHERE book_hash = ?', [bookHash]);
      for (let start = 0; start < nodes.length; start += NODES_PER_INSERT) {
        const chunk = nodes.slice(start, start + NODES_PER_INSERT);
        await db.execute(
          `INSERT INTO search_nodes (book_hash, node_id, parent_id, ord, depth, label, section_start, section_end) VALUES ${chunk.map(() => '(?, ?, ?, ?, ?, ?, ?, ?)').join(', ')}`,
          chunk.flatMap((node) => [
            bookHash,
            node.nodeId,
            node.parentId,
            node.ord,
            node.depth,
            node.label,
            node.sectionStart,
            node.sectionEnd,
          ]),
        );
      }
    }),
  );
};

const escapeLike = (value: string) => value.replace(/[\\%_]/g, (char) => `\\${char}`);

export const loadSearchIndexSections = (
  db: DatabaseService,
  bookHash: string,
  sectionIndex?: number,
): Promise<SearchIndexSection[]> =>
  sectionIndex != null
    ? db.select<SectionRow>(
        'SELECT idx, label, text FROM search_sections WHERE book_hash = ? AND idx = ? ORDER BY idx',
        [bookHash, sectionIndex],
      )
    : db.select<SectionRow>(
        'SELECT idx, label, text FROM search_sections WHERE book_hash = ? ORDER BY idx',
        [bookHash],
      );

/**
 * Superset prefilter for contains/whole-words:
 * - When `sectionIndex` is specified, reads only that single row directly by
 *   composite PK `(book_hash, idx)` with optional SQL `LIKE` filtering.
 * - For folded queries with length >= 2, runs 4096-bit 2-gram Bloom filtering
 *   over `ngram_bloom` first (zero text/folded body I/O on non-matching sections),
 *   then verifies candidate sections via SQL `LIKE` before exact matching.
 * - Strictly skips Bloom on 1-char folded queries (and never runs for regex/fuzzy/nearby-words).
 */
export const loadSearchIndexCandidates = async (
  db: DatabaseService,
  bookHash: string,
  query: string,
  sectionIndex?: number,
): Promise<SearchIndexSection[]> => {
  const folded = foldForPrefilter(query);
  if (!folded) return loadSearchIndexSections(db, bookHash, sectionIndex);
  const likePattern = `%${escapeLike(folded)}%`;

  if (sectionIndex != null) {
    return db.select<SectionRow>(
      "SELECT idx, label, text FROM search_sections WHERE book_hash = ? AND idx = ? AND COALESCE(folded, text) LIKE ? ESCAPE '\\' ORDER BY idx",
      [bookHash, sectionIndex, likePattern],
    );
  }

  if (folded.length < 2) {
    return db.select<SectionRow>(
      "SELECT idx, label, text FROM search_sections WHERE book_hash = ? AND COALESCE(folded, text) LIKE ? ESCAPE '\\' ORDER BY idx",
      [bookHash, likePattern],
    );
  }

  const bloomRows = await db.select<BloomRow>(
    'SELECT idx, ngram_bloom FROM search_sections WHERE book_hash = ? ORDER BY idx',
    [bookHash],
  );
  if (bloomRows.length === 0) return [];

  const checks = compileQueryBloomChecks(folded);
  const candidateIdxs: number[] = [];
  for (const row of bloomRows) {
    if (sectionBloomMatchesQuery(row.ngram_bloom, folded, checks)) {
      candidateIdxs.push(row.idx);
    }
  }
  if (candidateIdxs.length === 0) return [];

  // Query in chunks to respect SQLite max host parameter limit (~999)
  const SQL_PARAM_CHUNK = 400;
  const results: SearchIndexSection[] = [];
  for (let start = 0; start < candidateIdxs.length; start += SQL_PARAM_CHUNK) {
    const slice = candidateIdxs.slice(start, start + SQL_PARAM_CHUNK);
    const placeholders = slice.map(() => '?').join(',');
    const rows = await db.select<SectionRow>(
      `SELECT idx, label, text FROM search_sections WHERE book_hash = ? AND idx IN (${placeholders}) AND COALESCE(folded, text) LIKE ? ESCAPE '\\' ORDER BY idx`,
      [bookHash, ...slice, likePattern],
    );
    results.push(...rows);
  }
  return results;
};
