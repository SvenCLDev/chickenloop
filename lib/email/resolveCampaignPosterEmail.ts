/**
 * Authoritative campaign recipient resolution.
 *
 * The campaign recipient is the job poster identified by `job.recruiter`
 * (`recruiterId`). The email address is loaded only from that User record.
 *
 * Never trusts caller-supplied emails as the send target.
 * Never falls back to Company.ownerRecruiter, company contacts, Job.companyId,
 * or User.companyId.
 */

import mongoose from 'mongoose';
import connectDB from '@/lib/db';
import User from '@/models/User';
import { normalizeRecruiterEmail } from '@/models/RecruiterEmailHealth';

/** Same simple address shape used elsewhere in the email stack. */
const SIMPLE_EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export type CampaignPosterEmailFailureKind =
  | 'invalid_id'
  | 'userid_mismatch'
  | 'not_found'
  | 'missing_email'
  | 'invalid_email'
  | 'supplied_mismatch'
  | 'lookup_failed';

export type ResolveCampaignPosterEmailResult =
  | {
      ok: true;
      recruiterId: string;
      email: string;
    }
  | {
      ok: false;
      kind: CampaignPosterEmailFailureKind;
      /** Transient DB / infrastructure failure — safe to retry. */
      retryable: boolean;
      code:
        | 'POSTER_ID_INVALID'
        | 'POSTER_USERID_MISMATCH'
        | 'POSTER_USER_NOT_FOUND'
        | 'POSTER_EMAIL_MISSING'
        | 'POSTER_EMAIL_INVALID'
        | 'POSTER_EMAIL_MISMATCH'
        | 'POSTER_EMAIL_LOOKUP_FAILED';
      error: string;
    };

export function isValidCampaignPosterEmailAddress(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (!trimmed) return false;
  return SIMPLE_EMAIL_RE.test(trimmed);
}

export function normalizeCampaignPosterEmail(email: string): string {
  return normalizeRecruiterEmail(email);
}

/**
 * Resolve the campaign `to` address from the poster User (`recruiterId`).
 *
 * `suppliedEmail`, if present, is compared after normalization and must match.
 * It is never used as a send target or fallback.
 *
 * `userId`, if present, must equal `recruiterId` (no silent substitution).
 */
export async function resolveCampaignPosterEmail(params: {
  recruiterId: string;
  suppliedEmail?: string | null;
  userId?: string | null;
}): Promise<ResolveCampaignPosterEmailResult> {
  const recruiterId =
    typeof params.recruiterId === 'string' ? params.recruiterId.trim() : '';

  if (!recruiterId || !mongoose.Types.ObjectId.isValid(recruiterId)) {
    return {
      ok: false,
      kind: 'invalid_id',
      retryable: false,
      code: 'POSTER_ID_INVALID',
      error: 'Campaign poster recruiterId is missing or invalid',
    };
  }

  if (
    params.userId != null &&
    String(params.userId).trim() !== '' &&
    String(params.userId).trim() !== recruiterId
  ) {
    return {
      ok: false,
      kind: 'userid_mismatch',
      retryable: false,
      code: 'POSTER_USERID_MISMATCH',
      error: 'Campaign userId does not match poster recruiterId',
    };
  }

  try {
    await connectDB();
    const user = await User.findById(recruiterId).select('email').lean();

    if (!user) {
      return {
        ok: false,
        kind: 'not_found',
        retryable: false,
        code: 'POSTER_USER_NOT_FOUND',
        error: 'Campaign poster User not found for recruiterId',
      };
    }

    const rawEmail = user.email;
    if (rawEmail == null || String(rawEmail).trim() === '') {
      return {
        ok: false,
        kind: 'missing_email',
        retryable: false,
        code: 'POSTER_EMAIL_MISSING',
        error: 'Campaign poster User has no email',
      };
    }

    if (!isValidCampaignPosterEmailAddress(rawEmail)) {
      return {
        ok: false,
        kind: 'invalid_email',
        retryable: false,
        code: 'POSTER_EMAIL_INVALID',
        error: 'Campaign poster User email is invalid',
      };
    }

    const email = normalizeCampaignPosterEmail(String(rawEmail));

    if (
      params.suppliedEmail != null &&
      String(params.suppliedEmail).trim() !== ''
    ) {
      const supplied = normalizeCampaignPosterEmail(String(params.suppliedEmail));
      if (supplied !== email) {
        return {
          ok: false,
          kind: 'supplied_mismatch',
          retryable: false,
          code: 'POSTER_EMAIL_MISMATCH',
          error:
            'Caller-supplied recruiterEmail does not match poster User email',
        };
      }
    }

    return { ok: true, recruiterId, email };
  } catch {
    // Do not log error.message, raw errors, connection strings, emails, or User data.
    console.error(
      '[CampaignPosterEmail] POSTER_EMAIL_LOOKUP_FAILED for recruiterId:',
      recruiterId,
    );
    return {
      ok: false,
      kind: 'lookup_failed',
      retryable: true,
      code: 'POSTER_EMAIL_LOOKUP_FAILED',
      error: 'Failed to load campaign poster User email',
    };
  }
}
