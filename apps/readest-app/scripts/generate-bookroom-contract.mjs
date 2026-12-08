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
  const opts = { check: false, srv: '', brs: '' };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--check') opts.check = true;
    else if (arg === '--srv' && argv[i + 1]) opts.srv = argv[++i];
    else if (arg === '--brs' && argv[i + 1]) opts.brs = argv[++i];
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
  const py = 'import sys, yaml, json; print(json.dumps(yaml.safe_load(open(sys.argv[1], encoding="utf-8"))))';
  const raw = execFileSync('python3', ['-c', py, filePath], {
    encoding: 'utf-8',
    maxBuffer: 20 * 1024 * 1024,
  });
  return JSON.parse(raw);
}

function resolveParamKey(p, docA, docB) {
  if (p.$ref) {
    const name = p.$ref.split('/').pop();
    const target = docA?.components?.parameters?.[name] ?? docB?.components?.parameters?.[name];
    if (target?.name && target?.in) return `${target.in}:${target.name}`;
    return `$ref:${p.$ref}`;
  }
  return `${p.in}:${p.name}`;
}

function mergeParameters(srvParams = [], brsParams = [], srvDoc, brsDoc) {
  const seen = new Set();
  const out = [];
  for (const p of [...srvParams, ...brsParams]) {
    const k = resolveParamKey(p, srvDoc, brsDoc);
    if (!seen.has(k)) {
      seen.add(k);
      out.push(structuredClone(p));
    }
  }
  return out;
}

function mergeSpecs(srv, brs) {
  const paths = {};
  const usedOperationIds = new Set();
  const includePath = (p) => p === '/healthz' || p.startsWith('/api/v1/');

  for (const [p, item] of Object.entries(srv.paths ?? {})) {
    if (!includePath(p)) continue;
    const cloned = structuredClone(item);
    for (const op of Object.values(cloned)) {
      if (op && typeof op === 'object' && op.operationId) {
        usedOperationIds.add(op.operationId);
      }
    }
    paths[p] = cloned;
  }

  for (const [p, item] of Object.entries(brs.paths ?? {})) {
    if (!includePath(p)) continue;
    if (!paths[p]) {
      const cloned = structuredClone(item);
      for (const [method, op] of Object.entries(cloned)) {
        if (method === 'parameters') continue;
        if (op && typeof op === 'object' && op.operationId && usedOperationIds.has(op.operationId)) {
          op.operationId = `brs_${op.operationId}`;
        }
        if (op?.operationId) usedOperationIds.add(op.operationId);
      }
      paths[p] = cloned;
      continue;
    }
    const dst = paths[p];
    for (const [method, op] of Object.entries(item)) {
      if (method === 'parameters') {
        dst.parameters = mergeParameters(dst.parameters, op, srv, brs);
        continue;
      }
      if (!dst[method]) {
        const clonedOp = structuredClone(op);
        if (clonedOp.operationId && usedOperationIds.has(clonedOp.operationId)) {
          clonedOp.operationId = `brs_${clonedOp.operationId}`;
        }
        if (clonedOp.operationId) usedOperationIds.add(clonedOp.operationId);
        dst[method] = clonedOp;
        continue;
      }
      if (p === '/api/v1/books' && method === 'get') {
        dst[method].parameters = mergeParameters(dst[method].parameters, op.parameters, srv, brs);
        const dstContent = dst[method].responses?.['200']?.content;
        const srcContent = op.responses?.['200']?.content;
        if (dstContent && srcContent?.['application/x-ndjson']) {
          dstContent['application/x-ndjson'] = structuredClone(srcContent['application/x-ndjson']);
        }
      }
    }
  }

  const schemas = {
    ...(brs.components?.schemas ?? {}),
    ...(srv.components?.schemas ?? {}),
  };

  if (srv.components?.schemas?.User && brs.components?.schemas?.SearchUser) {
    schemas.TokenPair = {
      type: 'object',
      required: ['accessToken', 'refreshToken', 'tokenType', 'expiresIn', 'expiresAt', 'user'],
      properties: {
        accessToken: { type: 'string' },
        refreshToken: { type: 'string' },
        tokenType: { type: 'string', example: 'Bearer' },
        expiresIn: { type: 'integer' },
        expiresAt: { type: 'string', format: 'date-time' },
        user: {
          oneOf: [
            { $ref: '#/components/schemas/User' },
            { $ref: '#/components/schemas/SearchUser' },
          ],
        },
      },
    };
  }

  return {
    openapi: '3.0.3',
    info: {
      title: 'BookRoom Unified Client Contract (SRV + BRS)',
      version: srv.info?.version ?? '1.0.0',
    },
    paths,
    components: {
      securitySchemes: {
        ...(brs.components?.securitySchemes ?? {}),
        ...(srv.components?.securitySchemes ?? {}),
      },
      parameters: {
        ...(brs.components?.parameters ?? {}),
        ...(srv.components?.parameters ?? {}),
      },
      responses: {
        ...(brs.components?.responses ?? {}),
        ...(srv.components?.responses ?? {}),
      },
      schemas,
    },
  };
}

const EXPORTED_ALIASES = [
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
  'CandidateTier',
  'ChallengeKind',
  'DelegatedSearchTokenResponse',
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
  'LoginRequest',
  'MetadataField',
  'Problem',
  'ProblemCode',
  'QuotaInfo',
  'ReadingStatus',
  'RecommendedSearchSource',
  'RecommendedSearchSourceAuthMode',
  'RecommendedSearchSourceList',
  'RefreshRequest',
  'SearchUser',
  'SearchWarning',
  'SourceKind',
  'StreamFrame',
  'SubSource',
  'SubSourceKind',
  'SubSourceListResponse',
  'SubSourceStatus',
  'TokenPair',
  'User',
  'WebnovelInfo',
  'WorkId',
  'WorkType',
];

function main() {
  const opts = parseArgs(process.argv.slice(2));
  const srvSpec = resolveSpec(opts.srv, 'BOOKROOM_SRV_OPENAPI', [
    path.join(repoRoot, '../w0-srv/api/openapi.yaml'),
    path.join(repoRoot, '../BookRoom/api/openapi.yaml'),
  ]);
  const brsSpec = resolveSpec(opts.brs, 'BOOKROOM_BRS_OPENAPI', [
    path.join(repoRoot, '../w0-brs/api/openapi.yaml'),
    path.join(repoRoot, '../bookroom-search/api/openapi.yaml'),
  ]);

  const merged = mergeSpecs(loadYamlAsJson(srvSpec), loadYamlAsJson(brsSpec));
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bookroom-openapi-'));
  const mergedPath = path.join(tmpDir, 'merged.openapi.json');
  const rawTsPath = path.join(tmpDir, 'contract.raw.ts');

  try {
    fs.writeFileSync(mergedPath, JSON.stringify(merged, null, 2));
    execFileSync('npx', ['--yes', 'openapi-typescript', mergedPath, '-o', rawTsPath], {
      cwd: appRoot,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const rawTs = fs.readFileSync(rawTsPath, 'utf-8');
    const availableSchemas = new Set(Object.keys(merged.components.schemas));
    const aliasLines = EXPORTED_ALIASES.filter((name) => availableSchemas.has(name)).map(
      (name) => `export type ${name} = components['schemas']['${name}'];`,
    );
    const header =
      '// Generated by scripts/generate-bookroom-contract.mjs via openapi-typescript.\n' +
      '// Covers BookRoom SRV + BRS /api/v1/* endpoints and shared SDK schemas.\n\n';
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
