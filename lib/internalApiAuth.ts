/**
 * Shared auth for /api/internal/* server-to-server callers.
 * Uses INTERNAL_API_SECRET (preferred) or CRON_SECRET as Bearer token.
 * Production fails closed when neither secret is configured.
 */

import { timingSafeEqual } from 'crypto';
import type { NextRequest } from 'next/server';
import { NextResponse } from 'next/server';

export function getInternalApiSecret(): string | null {
  const secret =
    process.env.INTERNAL_API_SECRET?.trim() ||
    process.env.CRON_SECRET?.trim() ||
    '';
  return secret.length > 0 ? secret : null;
}

export function isProductionRuntime(): boolean {
  return (
    process.env.NODE_ENV === 'production' ||
    process.env.VERCEL_ENV === 'production'
  );
}

function safeEqualString(a: string, b: string): boolean {
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) {
    return false;
  }
  return timingSafeEqual(bufA, bufB);
}

/**
 * Validate Authorization: Bearer <secret>.
 * @returns null when authorized; NextResponse when rejected.
 */
export function rejectUnlessInternalAuthorized(
  request: NextRequest,
): NextResponse | null {
  const secret = getInternalApiSecret();
  if (!secret) {
    if (isProductionRuntime()) {
      console.error(
        '[internalApiAuth] INTERNAL_API_SECRET/CRON_SECRET missing in production — fail closed',
      );
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }
    // Non-production without secret: allow (matches historical talent-alert internal routes).
    return null;
  }

  const auth = request.headers.get('authorization') || '';
  const expected = `Bearer ${secret}`;
  if (!safeEqualString(auth, expected)) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }
  return null;
}

/** Headers for server-side fetch to internal routes. */
export function buildInternalAuthHeaders(): Record<string, string> {
  const secret = getInternalApiSecret();
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
  };
  if (secret) {
    headers.Authorization = `Bearer ${secret}`;
  }
  return headers;
}
