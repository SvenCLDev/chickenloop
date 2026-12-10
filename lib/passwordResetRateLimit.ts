/**
 * Hard, Mongo-backed rate limit for /api/auth/forgot-password.
 * Policy on storage failure: fail closed (deny) — never silently allow
 * unlimited critical transactional sends.
 *
 * Client IP trust (deployment assumption):
 * - On Vercel (`VERCEL` / `VERCEL_ENV` set), prefer `NextRequest.ip` when the
 *   runtime provides it (`platformIp`), then `x-real-ip`, then the **rightmost**
 *   hop in `x-forwarded-for`. Leftmost XFF is treated as client-spoofable and
 *   is never used. This matches a trusted-edge / platform-header model rather
 *   than assuming a specific append-vs-overwrite XFF behaviour.
 * - Off Vercel / unknown proxy: do **not** trust arbitrary XFF. Use a fixed
 *   `untrusted-client` IP bucket so callers cannot rotate forged identities
 *   to bypass the IP limit. Per-email limiting still applies.
 */

import crypto from 'crypto';
import connectDB from '@/lib/db';
import PasswordResetRateLimit from '@/models/PasswordResetRateLimit';
import { utcDayKey } from '@/lib/email/resendAccountQuota';

/** Max password-reset attempts per IP per UTC day. */
export const PASSWORD_RESET_MAX_PER_IP_PER_DAY = 10;

/** Max password-reset attempts per normalized email per UTC day. */
export const PASSWORD_RESET_MAX_PER_EMAIL_PER_DAY = 5;

/** Shared IP bucket when the deployment does not provide a trustworthy client IP. */
export const UNTRUSTED_CLIENT_IP_BUCKET = 'untrusted-client';

export type PasswordResetRateLimitResult =
  | { allowed: true }
  | { allowed: false; reason: 'rate_limited' | 'storage_unavailable' };

function hashIdentifier(value: string): string {
  return crypto.createHash('sha256').update(value).digest('hex').slice(0, 32);
}

function isPlausibleIp(value: string): boolean {
  const v = value.trim();
  if (!v || v.length > 64) return false;
  // Basic IPv4 / IPv6 shape check — not a full parser.
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(v)) return true;
  if (v.includes(':') && /^[0-9a-fA-F:.]+$/.test(v)) return true;
  return false;
}

function isVercelRuntime(): boolean {
  return Boolean(process.env.VERCEL || process.env.VERCEL_ENV);
}

export function buildPasswordResetRateLimitKey(
  kind: 'ip' | 'email',
  identifier: string,
  now: Date = new Date(),
): string {
  const day = utcDayKey(now);
  const hashed = hashIdentifier(identifier.trim().toLowerCase());
  return `${kind}:${hashed}:${day}`;
}

async function incrementBucket(params: {
  key: string;
  utcDay: string;
  max: number;
}): Promise<PasswordResetRateLimitResult> {
  try {
    await connectDB();

    try {
      const updated = await PasswordResetRateLimit.findOneAndUpdate(
        { key: params.key, count: { $lt: params.max } },
        {
          $inc: { count: 1 },
          $setOnInsert: { utcDay: params.utcDay, key: params.key },
        },
        { upsert: true, new: true },
      );

      if (!updated || updated.count > params.max) {
        return { allowed: false, reason: 'rate_limited' };
      }
      return { allowed: true };
    } catch (err: unknown) {
      // Concurrent upsert race on unique key — treat as rate-limit recheck.
      const code =
        err && typeof err === 'object' && 'code' in err
          ? (err as { code?: number }).code
          : undefined;
      if (code === 11000) {
        const retry = await PasswordResetRateLimit.findOneAndUpdate(
          { key: params.key, count: { $lt: params.max } },
          { $inc: { count: 1 } },
          { new: true },
        );
        if (!retry) {
          return { allowed: false, reason: 'rate_limited' };
        }
        return { allowed: true };
      }
      throw err;
    }
  } catch (error: unknown) {
    console.error(
      '[passwordResetRateLimit] storage failure — fail closed:',
      error instanceof Error ? error.message : error,
    );
    return { allowed: false, reason: 'storage_unavailable' };
  }
}

/**
 * Enforce IP + email hard limits. Both must succeed.
 * Response to the client must remain generic regardless of outcome.
 */
export async function enforcePasswordResetRateLimit(params: {
  ip: string;
  emailNormalized: string;
  now?: Date;
}): Promise<PasswordResetRateLimitResult> {
  const now = params.now ?? new Date();
  const utcDay = utcDayKey(now);
  const ipKey = buildPasswordResetRateLimitKey(
    'ip',
    params.ip || UNTRUSTED_CLIENT_IP_BUCKET,
    now,
  );
  const emailKey = buildPasswordResetRateLimitKey(
    'email',
    params.emailNormalized,
    now,
  );

  const ipResult = await incrementBucket({
    key: ipKey,
    utcDay,
    max: PASSWORD_RESET_MAX_PER_IP_PER_DAY,
  });
  if (!ipResult.allowed) return ipResult;

  return incrementBucket({
    key: emailKey,
    utcDay,
    max: PASSWORD_RESET_MAX_PER_EMAIL_PER_DAY,
  });
}

/**
 * Extract client IP for rate limiting (not for authentication).
 * @see module docblock for Vercel trust assumptions.
 */
export function clientIpFromRequest(
  headers: Headers,
  options?: { platformIp?: string | null },
): string {
  const platformIp = options?.platformIp?.trim();
  if (platformIp && isPlausibleIp(platformIp)) {
    return platformIp;
  }

  if (isVercelRuntime()) {
    const realIp = headers.get('x-real-ip')?.trim();
    if (realIp && isPlausibleIp(realIp)) {
      return realIp;
    }

    const forwarded = headers.get('x-forwarded-for');
    if (forwarded) {
      const parts = forwarded
        .split(',')
        .map((part) => part.trim())
        .filter(Boolean);
      // Rightmost hop is appended by the trusted edge; leftmost is spoofable.
      const rightmost = parts[parts.length - 1];
      if (rightmost && isPlausibleIp(rightmost)) {
        return rightmost;
      }
    }

    return 'unknown';
  }

  // Unknown / non-Vercel deployment: ignore client-controlled XFF entirely.
  return UNTRUSTED_CLIENT_IP_BUCKET;
}
