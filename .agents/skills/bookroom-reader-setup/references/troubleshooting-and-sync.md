# Troubleshooting, Caching & Sync Reference

Detailed operational reference for diagnosing runtime behavior across **BookRoom-Reader** (`apps/readest-app`) and **KOReader** (`apps/readest.koplugin`).

## 1. Upload & Sync Error Playbook

| Symptom / Status | Root Cause | Client Behavior & Resolution | Source |
| --- | --- | --- | --- |
| **HTTP `409 Conflict` (`partial md5 collision` / `full_sha256` integrity conflict)** | Server rejected upload because `partialMD5` matches an existing book with a different `full_sha256` (`INV-2.1`) | Non-retryable across `UploadHttpError`, `transferManager`, and `readest.koplugin` (`readest_syncerror.lua`); surfaces formatted conflict message immediately without retry loops. Re-check duplicate/corrupted book copy instead of retrying | `src/utils/uploadErrors.ts`, `src/libs/storage.ts`, `apps/readest.koplugin/readest_syncerror.lua` |
| **Unexpected logout across multiple open Web tabs** | Single-use `refreshToken` rotated in Tab A while Tab B refreshed concurrently | Tab B catches `BookRoomAuthError` `401`, inspects `getSession()`, and adopts Tab A's newer stored `refreshToken` without wiping the session unless truly revoked | `src/services/bookroom/session.ts` |
| **External connector 401/CORS failures on Web** | Hardcover/OPDS/KOSync/BookOrbit/Grimmory/Notion requests blocked cross-origin | Web routes connectors through BookRoom proxy endpoints (`/api/opds/proxy`, `/api/kosync`, `/api/bookorbit`, `/api/grimmory`, `/api/hardcover/graphql` with `X-Upstream-Authorization`, `/api/notion/*`) | `BOOKROOM.md` |
| **Google Drive / OneDrive OAuth disabled or `redirect_uri_mismatch`** | Self-hosted Web origin missing custom client IDs | Set `NEXT_PUBLIC_GOOGLE_WEB_CLIENT_ID` / `NEXT_PUBLIC_MICROSOFT_CLIENT_ID` at build time and register `<origin>/gdrive-callback` / `<origin>/onedrive-callback` in cloud consoles | `apps/readest-app/.env.local.example` |

## 2. Local Databases, Caches & Backup Exclusions

| Artifact | Location / Store | Purpose & Invalidation | Included in Backup ZIP? |
| --- | --- | --- | --- |
| **`library_search.db`** (+ `-wal`, `-shm`, `-journal`) | `<Books>/library_search.db` (OPFS SQLite WASM on Web, native Turso on Tauri) | Consolidated full-text search index across all books (`SEARCH_INDEX_VERSION = 3`, keyed by `book_hash`, `ngram_bloom` prefilter). Rebuilt on demand | **No** — explicitly excluded by `backupService.ts` (`isRebuildableIndex`) |
| **Legacy `<hash>/search.db*`** | `<Books>/<hash>/search.db` | Retired automatically when a book is indexed into `library_search.db` or marked missing | Excluded when book file is present in backup |
| **Stage-1 TXT→EPUB cache** | Web OPFS `txt-epub-cache/` (`txt-epub-v1-<hash>.epub`) or Tauri `appCacheDir/txt-epub-cache/` | Skips repeated TXT→EPUB conversion (`TXT_CONVERTER_VERSION = 1`) and enables `tryNativePrefetchEpub` on Tauri | **No** — cache directory outside `<Books>/` |
| **Cover cache (`readest-covers-v1`)** | In-memory Blob URL LRU (`2,000` max) + persistent `CacheStorage` `readest-covers-v1` (`2,000` shared cap, entries namespaced by `accountScope` = `${userId}@${baseUrl}`) | Fetches `/api/v1/books/<hash>/cover?v=<coverHash>&w=320` (`w=0` full-res in `BookCoverViewer`); `onAccountReset` calls `clearServerBookCoverCache()` to clear in-memory Blob URLs/meta/queue while persistent `CacheStorage` entries remain isolated per `accountScope` | **No** — separate CacheStorage/LRU layer |

## 3. Reverse Proxy & COOP/COEP Verification

Full-text library search on Web relies on Turso SQLite WASM (`SharedArrayBuffer`), and local offline caching relies on OPFS + `/sw.js`:

1. Confirm response headers on `/library` and `/reader`:
   - `Cross-Origin-Opener-Policy: same-origin`
   - `Cross-Origin-Embedder-Policy: require-corp`
2. If search inside Web opens no local DB or logs `SharedArrayBuffer is not defined`, check reverse proxy/CDN header stripping: the app's own `src/middleware.ts` sets COOP/COEP on every document response, so a proxy or CDN that overrides them (or serves HTML from a different origin) breaks the isolation the Turso WASM index needs.
3. Confirm `/sw.js` resolves with `200 OK` and `Content-Type: text/javascript` (emitted only by `next build --webpack`; Turbopack production builds do not emit `@serwist/next` service workers).
