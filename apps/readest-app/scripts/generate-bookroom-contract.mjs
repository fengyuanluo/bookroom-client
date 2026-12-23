#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(__dirname, '..');
const repoRoot = path.resolve(appRoot, '../..');
const outFile = path.join(appRoot, 'src/services/bookroom/contract.gen.ts');

function parseArgs(argv) {
  const opts = { check: false, srv: '' };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--check') opts.check = true;
    else if (arg === '--srv' && argv[i + 1]) opts.srv = argv[++i];
  }
  return opts;
}

function resolveSpec(explicit, envName, candidates) {
  const all = [explicit, process.env[envName], ...candidates].filter(Boolean);
  for (const candidate of all) {
    const abs = path.resolve(appRoot, candidate);
    if (fs.existsSync(abs)) return abs;
  }
  throw new Error(`Could not locate OpenAPI spec (${envName}); tried: ${all.join(', ')}`);
}

function loadYamlAsJson(filePath) {
  const py =
    'import sys, yaml, json; print(json.dumps(yaml.safe_load(open(sys.argv[1], encoding="utf-8"))))';
  const raw = execFileSync('python3', ['-c', py, filePath], {
    encoding: 'utf-8',
    maxBuffer: 20 * 1024 * 1024,
  });
  return JSON.parse(raw);
}

function filterServerSpec(srv) {
  const paths = {};
  const includePath = (p) => p === '/healthz' || p.startsWith('/api/v1/');
  for (const [p, item] of Object.entries(srv.paths ?? {})) {
    if (!includePath(p)) continue;
    paths[p] = structuredClone(item);
  }
  return {
    openapi: '3.0.3',
    info: {
      title: 'BookRoom Server Client Contract',
      version: srv.info?.version ?? '1.0.0',
    },
    paths,
    components: {
      securitySchemes: structuredClone(srv.components?.securitySchemes ?? {}),
      parameters: structuredClone(srv.components?.parameters ?? {}),
      responses: structuredClone(srv.components?.responses ?? {}),
      schemas: structuredClone(srv.components?.schemas ?? {}),
    },
  };
}

const EXPORTED_ALIASES = [
  'AudioChapterPlayback',
  'Book',
  'BookAlternate',
  'BookFile',
  'BookFormat',
  'BookHash',
  'BookPage',
  'BookSource',
  'BookSourceLabel',
  'BookSourcesResponse',
  'BookState',
  'DiscoverBookInfo',
  'DiscoverBooksResponse',
  'DiscoverCatalogResponse',
  'DiscoverImportRequest',
  'DiscoverImportResponse',
  'DiscoverOriginHit',
  'DiscoverSource',
  'DiscoverSourceKindsResponse',
  'DiscoverWork',
  'ExploreActionRequest',
  'ExploreActionResponse',
  'ExploreCatalogResponse',
  'ExploreFilterGroup',
  'ExploreFilterOption',
  'ExploreKind',
  'ExploreKindType',
  'ExploreKindsResponse',
  'ExploreMode',
  'ExploreSource',
  'FieldError',
  'FlexChildStyle',
  'LegadoAffectedResponse',
  'LegadoBookSource',
  'LegadoExploreKind',
  'LegadoFlexChildStyle',
  'LegadoGroupCount',
  'LegadoGroupListResponse',
  'LegadoGroupRemoveRequest',
  'LegadoGroupRenameRequest',
  'LegadoIdList',
  'LegadoImportPreviewRequest',
  'LegadoImportStatus',
  'LegadoLoginActionRequest',
  'LegadoLoginActionResponse',
  'LegadoLoginUIResult',
  'LegadoReplaceRule',
  'LegadoReplaceRuleBatchRequest',
  'LegadoReplaceRuleImportCommitRequest',
  'LegadoReplaceRuleImportPreviewItem',
  'LegadoReplaceRuleImportPreviewResponse',
  'LegadoReplaceRuleImportResponse',
  'LegadoReplaceRuleListResponse',
  'LegadoRowUI',
  'LegadoRuleSub',
  'LegadoRuleSubListResponse',
  'LegadoRuleSubRefreshResponse',
  'LegadoSearchBook',
  'LegadoSkippedImport',
  'LegadoSourceBatchRequest',
  'LegadoSourceCheckDone',
  'LegadoSourceCheckProgress',
  'LegadoSourceCheckRequest',
  'LegadoSourceCheckResult',
  'LegadoSourceImportCommitRequest',
  'LegadoSourceImportPreviewItem',
  'LegadoSourceImportPreviewResponse',
  'LegadoSourceImportResponse',
  'LegadoSourceIDListResponse',
  'LegadoSourceListFilter',
  'LegadoSourceListResponse',
  'LegadoSourcePatch',
  'LegadoSourceSort',
  'LegadoSourceSummary',
  'LegadoSourceSummaryListResponse',
  'LegadoSourceTestRequest',
  'LegadoSourceTestResponse',
  'LoginRequest',
  'MetadataField',
  'Problem',
  'ProblemCode',
  'ReadingStatus',
  'RefreshRequest',
  'ResolveAudioChapterRequest',
  'SerialCheckUpdateResponse',
  'Shelf',
  'ShelfList',
  'ShelfVisibilityRequest',
  'ShelfVisibilityResult',
  'SwitchAudioSourceRequest',
  'TokenPair',
  'User',
  'WorkAudioChapter',
  'WorkAudioManifest',
  'WorkId',
  'WorkType',
];

function main() {
  const opts = parseArgs(process.argv.slice(2));
  const srvSpec = resolveSpec(opts.srv, 'BOOKROOM_SRV_OPENAPI', [
    path.join(repoRoot, '../BookRoom/api/openapi.yaml'),
  ]);

  const filtered = filterServerSpec(loadYamlAsJson(srvSpec));
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bookroom-openapi-'));
  const specPath = path.join(tmpDir, 'server.openapi.json');
  const rawTsPath = path.join(tmpDir, 'contract.raw.ts');

  try {
    fs.writeFileSync(specPath, JSON.stringify(filtered, null, 2));
    execFileSync('npx', ['--yes', 'openapi-typescript', specPath, '-o', rawTsPath], {
      cwd: appRoot,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const rawTs = fs.readFileSync(rawTsPath, 'utf-8');
    const availableSchemas = new Set(Object.keys(filtered.components.schemas));
    const aliasLines = EXPORTED_ALIASES.filter((name) => availableSchemas.has(name)).map(
      (name) => `export type ${name} = components['schemas']['${name}'];`,
    );
    const header =
      '// Generated by scripts/generate-bookroom-contract.mjs via openapi-typescript.\n' +
      '// Covers BookRoom Server /api/v1/* endpoints (single source of truth).\n\n';
    const finalContent =
      header +
      rawTs.trimEnd() +
      '\n\nexport type ApiPaths = paths;\nexport type ApiComponents = components;\nexport type ApiOperations = operations;\n\n' +
      aliasLines.join('\n') +
      '\n';

    if (opts.check) {
      const existing = fs.existsSync(outFile) ? fs.readFileSync(outFile, 'utf-8') : '';
      if (existing !== finalContent) {
        console.error(`Contract drift detected in ${outFile}; run pnpm generate:api`);
        process.exit(1);
      }
      console.log(`${outFile}: up to date`);
      return;
    }

    fs.mkdirSync(path.dirname(outFile), { recursive: true });
    fs.writeFileSync(outFile, finalContent);
    console.log(`Generated ${outFile} (${aliasLines.length} exported schema aliases)`);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

main();
