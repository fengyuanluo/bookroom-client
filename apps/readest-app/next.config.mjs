import withSerwistInit from '@serwist/next';
import withBundleAnalyzer from '@next/bundle-analyzer';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const isDev = process.env['NODE_ENV'] === 'development';
const appPlatform = process.env['NEXT_PUBLIC_APP_PLATFORM'];

const exportOutput = appPlatform !== 'web' && !isDev;
// Opt-in standalone output for the self-hosted Web Docker container
// (Dockerfile). Tauri/Android builds continue to emit static `out/` export
// while web builds emit the Next.js server with API routes + middleware.
const standaloneOutput = !exportOutput && process.env['BUILD_STANDALONE'] === 'true';

/** @type {import('next').NextConfig} */
const nextConfig = {
  output: exportOutput ? 'export' : standaloneOutput ? 'standalone' : undefined,
  outputFileTracingRoot: standaloneOutput ? path.join(__dirname, '../../') : undefined,
  pageExtensions: exportOutput ? ['jsx', 'tsx'] : ['js', 'jsx', 'ts', 'tsx'],
  images: {
    unoptimized: true,
  },
  devIndicators: false,
  experimental: {
    turbopackFileSystemCacheForDev: true,
    turbopackFileSystemCacheForBuild: false,
    webpackMemoryOptimizations: true,
    proxyClientMaxBodySize: standaloneOutput ? 1024 * 1024 * 1024 : 32 * 1024 * 1024,
  },
  assetPrefix: '',
  reactStrictMode: true,
  serverExternalPackages: ['isows'],
  webpack: (config, { isServer }) => {
    config.resolve.alias = {
      ...config.resolve.alias,
      nunjucks: 'nunjucks/browser/nunjucks.js',
      fflate: path.resolve(__dirname, 'node_modules/fflate'),
      ...(appPlatform !== 'web' ? { '@readest/turso-database-wasm/webpack': false } : {}),
      // music-metadata only parses user-picked files in the browser, so keep
      // it out of the server bundle. Its 12.x file-type dependency left an
      // `import('strtok3')` there that the OpenNext esbuild pass couldn't
      // resolve (#6699). The Notebook editor (overtype) only loads in the
      // browser too, and would add ~44 KB gzipped to the worker.
      ...(isServer && appPlatform === 'web'
        ? {
            '@readest/turso-database-wasm/webpack': false,
            'jieba-wasm': false,
            'music-metadata': false,
            overtype: false,
          }
        : {}),
    };
    return config;
  },
  turbopack: {
    resolveAlias: {
      nunjucks: 'nunjucks/browser/nunjucks.js',
      fflate: './node_modules/fflate',
      ...(appPlatform !== 'web'
        ? { '@readest/turso-database-wasm/webpack': './src/utils/stub.ts' }
        : {}),
    },
  },
  transpilePackages: [
    'ai',
    'ai-sdk-ollama',
    '@ai-sdk/react',
    '@assistant-ui/react',
    '@assistant-ui/react-ai-sdk',
    '@assistant-ui/react-markdown',
    'streamdown',
    ...(isDev
      ? []
      : [
          'i18next-browser-languagedetector',
          'react-i18next',
          'i18next',
          '@tauri-apps',
          'highlight.js',
          'foliate-js',
          'marked',
        ]),
  ],
  ...(!exportOutput
    ? {
        async rewrites() {
          return [
            {
              source: '/reader/:ids',
              destination: '/reader?ids=:ids',
            },
            {
              source: '/o/book/:hash/annotation/:id',
              destination: '/o?book=:hash&note=:id',
            },
            {
              source: '/s/:token',
              destination: '/s?token=:token',
            },
          ];
        },
        async headers() {
          return [
            {
              source: '/.well-known/apple-app-site-association',
              headers: [
                {
                  key: 'Content-Type',
                  value: 'application/json',
                },
              ],
            },
            {
              source: '/_next/static/:path*',
              headers: [
                {
                  key: 'Cross-Origin-Embedder-Policy',
                  value: 'require-corp',
                },
                {
                  key: 'Cache-Control',
                  value: isDev
                    ? 'public, max-age=0, must-revalidate'
                    : 'public, max-age=31536000, immutable',
                },
              ],
            },
          ];
        },
      }
    : {}),
};

const pwaDisabled = isDev || appPlatform !== 'web';

if (!pwaDisabled && process.env['TURBOPACK']) {
  process.env['SERWIST_SUPPRESS_TURBOPACK_WARNING'] ??= '1';
}

const withPWA = pwaDisabled
  ? (config) => config
  : withSerwistInit({
      swSrc: 'src/sw.ts',
      swDest: 'public/sw.js',
      manifestTransforms: [
        async (manifest) => ({
          manifest: [...manifest, { url: '/offline', revision: randomUUID(), size: 0 }],
          warnings: [],
        }),
      ],
      cacheOnNavigation: true,
      reloadOnOnline: true,
      disable: false,
      register: true,
      scope: '/',
    });

const withAnalyzer = withBundleAnalyzer({
  enabled: process.env.ANALYZE === 'true',
});

export default withPWA(withAnalyzer(nextConfig));
