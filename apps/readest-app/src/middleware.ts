import { NextRequest, NextResponse } from 'next/server';
import { verifyBookRoomToken } from '@/utils/access.server';

const allowedOrigins = [
  'https://web.readest.com',
  'https://tauri.localhost',
  'http://tauri.localhost',
  'http://localhost:3000',
  'http://localhost:3001',
  'tauri://localhost',
  ...(process.env['NEXT_PUBLIC_APP_ORIGIN'] ? [process.env['NEXT_PUBLIC_APP_ORIGIN']] : []),
];

const THIRD_PARTY_LIBRARY_PROXY_PREFIXES = [
  '/api/opds/proxy',
  '/api/hardcover/graphql',
  '/api/bookorbit',
  '/api/grimmory',
  '/api/kosync',
];

const isThirdPartyLibraryProxyPath = (pathname: string): boolean =>
  THIRD_PARTY_LIBRARY_PROXY_PREFIXES.some(
    (prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`),
  );

const corsOptions = {
  'Access-Control-Allow-Methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
  'Access-Control-Max-Age': '86400',
};

export async function middleware(request: NextRequest) {
  const isApi = request.nextUrl.pathname.startsWith('/api/');

  if (isApi) {
    const origin = request.headers.get('origin') ?? '';
    const isAllowedOrigin = allowedOrigins.includes(origin) || origin === request.nextUrl.origin;

    if (request.method === 'OPTIONS') {
      if (origin && !isAllowedOrigin) {
        return new NextResponse(null, {
          status: 403,
          headers: { Vary: 'Origin, Access-Control-Request-Headers' },
        });
      }
      // Echo the requested headers rather than answering `*`: the Fetch spec
      // excludes `Authorization` from wildcard matching in the browser's
      // preflight cache, so a wildcard answer forces a fresh OPTIONS round
      // trip before every authenticated API call despite Max-Age.
      const requestedHeaders = request.headers.get('access-control-request-headers');
      const preflightHeaders = new Headers({
        ...corsOptions,
        'Access-Control-Allow-Headers': requestedHeaders || 'Authorization, Content-Type',
        Vary: 'Origin, Access-Control-Request-Headers',
        ...(isAllowedOrigin && { 'Access-Control-Allow-Origin': origin }),
      });

      return new NextResponse(null, {
        status: 200,
        headers: preflightHeaders,
      });
    }

    // BookRoom overlay: gate upstream third-party library CORS proxies behind
    // the single-source feature flag and same-origin HttpOnly `bookroom_access`
    // cookie so OPDS `Authorization` / `?auth=` credentials pass through intact.
    if (isThirdPartyLibraryProxyPath(request.nextUrl.pathname)) {
      if (process.env['NEXT_PUBLIC_ENABLE_UPSTREAM_THIRD_PARTY_LIBRARIES'] !== 'true') {
        return NextResponse.json(
          { error: 'Third-party library proxy is disabled' },
          { status: 404 },
        );
      }
      const cookieToken = request.cookies.get('bookroom_access')?.value;
      const verifiedUser = await verifyBookRoomToken(cookieToken);
      if (!verifiedUser) {
        return NextResponse.json({ error: 'Not authenticated' }, { status: 401 });
      }
    }

    const response = NextResponse.next();

    const existingVary = response.headers.get('Vary');
    if (!existingVary) {
      response.headers.set('Vary', 'Origin');
    } else if (!existingVary.split(',').some((v) => v.trim().toLowerCase() === 'origin')) {
      response.headers.set('Vary', `${existingVary}, Origin`);
    }

    if (isAllowedOrigin) {
      response.headers.set('Access-Control-Allow-Origin', origin);
    }

    Object.entries(corsOptions).forEach(([key, value]) => {
      response.headers.set(key, value);
    });

    return response;
  }

  // Cross-origin isolation enables SharedArrayBuffer, which the Turso WASM
  // thread pool requires (initThreadPool hangs without it). Set on every
  // document response, not just /api/* — `crossOriginIsolated` is a property
  // of the top-level browsing context, determined by the document's headers.
  const response = NextResponse.next();
  response.headers.set('Cross-Origin-Opener-Policy', 'same-origin');
  // The /s share landing embeds the book cover via an <img> that redirects to a
  // cross-origin R2 presigned URL. Under COEP: require-corp the browser blocks
  // that image, because R2 can't attach a Cross-Origin-Resource-Policy header to
  // a presigned GET. `credentialless` keeps the page cross-origin isolated — so
  // EnvContext can still boot the Turso replica (SharedArrayBuffer) here when the
  // user has sync enabled — while dropping the CORP requirement for no-cors
  // subresources, letting the cover load with no client-side change. Every other
  // route keeps the stricter require-corp.
  const path = request.nextUrl.pathname;
  const coep = path === '/s' || path.startsWith('/s/') ? 'credentialless' : 'require-corp';
  response.headers.set('Cross-Origin-Embedder-Policy', coep);
  return response;
}

export const config = {
  matcher: ['/((?!_next/static|_next/image|favicon.ico|sw.js|manifest.json).*)'],
};
