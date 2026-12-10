import type { NextRequest } from 'next/server';

/**
 * Same-origin guard for high-impact admin POST mutations.
 *
 * Expected origin is exactly `request.nextUrl.origin` (scheme + host + port as
 * resolved by Next.js for this request). On Vercel, the platform supplies the
 * external URL to Next; we do not re-derive scheme/host from client-controlled
 * `Host` / `x-forwarded-*` headers, and we never allow both http and https for
 * the same hostname.
 */
export function assertAdminSameOrigin(request: NextRequest): void {
  const secFetchSite = request.headers.get('sec-fetch-site')?.trim().toLowerCase();
  if (secFetchSite === 'cross-site' || secFetchSite === 'none') {
    throw new Error('INVALID_ORIGIN');
  }

  const originHeader = request.headers.get('origin')?.trim();
  if (!originHeader) {
    // Non-browser clients omit Origin; emergency-stop POSTs require it.
    throw new Error('INVALID_ORIGIN');
  }

  let originUrl: URL;
  try {
    originUrl = new URL(originHeader);
  } catch {
    throw new Error('INVALID_ORIGIN');
  }

  // Reject non-http(s) schemes (e.g. null, file) even if parseable.
  if (originUrl.protocol !== 'http:' && originUrl.protocol !== 'https:') {
    throw new Error('INVALID_ORIGIN');
  }

  const expectedOrigin = request.nextUrl.origin;
  if (originUrl.origin !== expectedOrigin) {
    throw new Error('INVALID_ORIGIN');
  }
}
