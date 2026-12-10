/**
 * Email job-confirmation tokens (Phase 2).
 * Raw tokens are never persisted or logged — only SHA-256 hashes.
 */

import crypto from 'crypto';
import mongoose, { type ClientSession } from 'mongoose';
import { getBaseUrlForAuthEmails } from '@/lib/baseUrlForAuthEmails';
import { confirmJobOwnedByRecruiter } from '@/lib/jobs/confirmJob';
import {
  CLOSING_DATE_PASSED_CODE,
  getEffectiveExpiry,
  hasClosingDatePassed,
  JOB_VALIDITY_DAYS,
} from '@/lib/jobs/jobValidity';
import JobConfirmToken, {
  JOB_CONFIRM_TOKEN_PURPOSE,
} from '@/models/JobConfirmToken';
import Job from '@/models/Job';

export const JOB_CONFIRM_TOKEN_TTL_DAYS = 14;

/** Standalone-fallback claim lease duration (deterministic; no sleeps in tests). */
export const JOB_CONFIRM_CLAIM_LEASE_MS = 60_000;

export type ConfirmedJobSnapshot = {
  _id: string;
  datePosted: Date | null;
  validThrough: Date | null;
  closesAt: Date | null;
  lastConfirmedAt: Date | null;
  published: boolean;
  status: string | null;
  expiredAt: Date | null;
};

export type JobConfirmTokenPeekSuccess = {
  status: 'valid' | 'used' | 'closing_date_passed';
  jobId: string;
  recruiterId: string;
  jobTitle: string;
  closesAt: Date | null;
  validThrough: Date | null;
  effectiveExpiry: Date | null;
  published: boolean;
  datePosted: Date | null;
  alreadyConfirmed: boolean;
};

export type JobConfirmTokenPeekFailure = {
  status: 'expired' | 'not_found' | 'job_missing';
  error: string;
  code: string;
};

export type JobConfirmTokenPeekResult =
  | JobConfirmTokenPeekSuccess
  | JobConfirmTokenPeekFailure;

export type ConsumeJobConfirmTokenResult =
  | {
      ok: true;
      job: ConfirmedJobSnapshot;
      alreadyConfirmed?: boolean;
    }
  | {
      ok: false;
      status: 400 | 404 | 409 | 500;
      error: string;
      code: string;
    };

/** Cryptographically secure raw token (hex). Caller must not log this value. */
export function generateJobConfirmRawToken(): string {
  return crypto.randomBytes(32).toString('hex');
}

/** SHA-256 hex digest of a raw token. */
export function hashJobConfirmToken(rawToken: string): string {
  return crypto.createHash('sha256').update(rawToken, 'utf8').digest('hex');
}

export function generateJobConfirmClaimId(): string {
  return crypto.randomBytes(16).toString('hex');
}

export function buildJobConfirmPageUrl(rawToken: string, locale = 'en'): string {
  const base = getBaseUrlForAuthEmails();
  return `${base}/${locale}/jobs/confirm/${rawToken}`;
}

/** Mongo filter: no active lease, or lease expired (reclaimable). */
export function standaloneClaimAvailableFilter(now: Date): Record<string, unknown> {
  return {
    $or: [
      { claimId: null },
      { claimExpiresAt: null },
      { claimExpiresAt: { $lte: now } },
    ],
  };
}

export async function createJobConfirmToken(params: {
  jobId: string;
  recruiterId: string;
  now?: Date;
  /**
   * Relative TTL from `now`. Used only when `expiresAt` is omitted.
   * Defaults to JOB_CONFIRM_TOKEN_TTL_DAYS.
   */
  ttlDays?: number;
  /**
   * Absolute expiry instant. When provided, stored exactly (no ttlDays math).
   * Invalid / non-Date values throw — never silently fall back to ttlDays.
   * Peek/consume treat tokens as invalid when `now >= expiresAt` (exclusive end).
   */
  expiresAt?: Date;
  session?: ClientSession;
}): Promise<{ rawToken: string; expiresAt: Date; tokenId: string }> {
  const now = params.now ?? new Date();

  if (!mongoose.Types.ObjectId.isValid(params.jobId)) {
    throw new Error('Invalid job id');
  }
  if (!mongoose.Types.ObjectId.isValid(params.recruiterId)) {
    throw new Error('Invalid recruiter id');
  }

  let expiresAt: Date;
  if (params.expiresAt !== undefined) {
    if (!(params.expiresAt instanceof Date) || Number.isNaN(params.expiresAt.getTime())) {
      throw new Error('Invalid expiresAt: must be a valid Date');
    }
    expiresAt = params.expiresAt;
  } else {
    const ttlDays = params.ttlDays ?? JOB_CONFIRM_TOKEN_TTL_DAYS;
    if (!Number.isFinite(ttlDays) || ttlDays <= 0) {
      throw new Error('Invalid ttlDays');
    }
    expiresAt = new Date(now.getTime() + ttlDays * 24 * 60 * 60 * 1000);
  }

  const rawToken = generateJobConfirmRawToken();
  const tokenHash = hashJobConfirmToken(rawToken);

  const docs = await JobConfirmToken.create(
    [
      {
        tokenHash,
        jobId: new mongoose.Types.ObjectId(params.jobId),
        recruiterId: new mongoose.Types.ObjectId(params.recruiterId),
        purpose: JOB_CONFIRM_TOKEN_PURPOSE,
        expiresAt,
        usedAt: null,
        claimId: null,
        claimExpiresAt: null,
        confirmSucceeded: null,
      },
    ],
    params.session ? { session: params.session } : undefined,
  );

  const created = Array.isArray(docs) ? docs[0] : docs;
  return {
    rawToken,
    expiresAt,
    tokenId: String(created._id),
  };
}

/**
 * Validate a raw token for the landing page. Does not consume the token.
 * Safe for email link scanners (GET).
 */
export async function peekJobConfirmToken(
  rawToken: string,
  now: Date = new Date(),
): Promise<JobConfirmTokenPeekResult> {
  if (!rawToken || typeof rawToken !== 'string') {
    return { status: 'not_found', error: 'Invalid confirmation link', code: 'TOKEN_NOT_FOUND' };
  }

  const tokenHash = hashJobConfirmToken(rawToken);
  const record = await JobConfirmToken.findOne({
    tokenHash,
    purpose: JOB_CONFIRM_TOKEN_PURPOSE,
  })
    .select('jobId recruiterId expiresAt usedAt confirmSucceeded')
    .lean();

  if (!record) {
    return { status: 'not_found', error: 'Invalid confirmation link', code: 'TOKEN_NOT_FOUND' };
  }

  if (record.expiresAt.getTime() <= now.getTime()) {
    return { status: 'expired', error: 'This confirmation link has expired', code: 'TOKEN_EXPIRED' };
  }

  const job = await Job.findById(record.jobId)
    .select('title closesAt validThrough published datePosted recruiter')
    .lean();

  if (!job) {
    return { status: 'job_missing', error: 'Job not found', code: 'JOB_NOT_FOUND' };
  }

  if (String(job.recruiter) !== String(record.recruiterId)) {
    return { status: 'job_missing', error: 'Job not found', code: 'JOB_NOT_FOUND' };
  }

  const closesAt = (job as { closesAt?: Date | null }).closesAt ?? null;
  const validThrough = (job as { validThrough?: Date | null }).validThrough ?? null;
  const base = {
    jobId: String(record.jobId),
    recruiterId: String(record.recruiterId),
    jobTitle: job.title,
    closesAt,
    validThrough,
    effectiveExpiry: getEffectiveExpiry({ validThrough, closesAt }),
    published: job.published === true,
    datePosted: job.datePosted ?? null,
  };

  if (record.usedAt != null || record.confirmSucceeded === true) {
    return {
      ...base,
      status: 'used',
      alreadyConfirmed: record.confirmSucceeded === true,
    };
  }

  if (hasClosingDatePassed(closesAt, now)) {
    return {
      ...base,
      status: 'closing_date_passed',
      alreadyConfirmed: false,
    };
  }

  return {
    ...base,
    status: 'valid',
    alreadyConfirmed: false,
  };
}

/** Transaction-path only: mark success after in-txn usedAt claim. */
async function markTokenOutcomeInSession(
  tokenId: mongoose.Types.ObjectId,
  outcome: {
    confirmSucceeded: boolean;
    lastErrorCode?: string | null;
    lastErrorMessage?: string | null;
  },
  session: ClientSession,
): Promise<void> {
  await JobConfirmToken.updateOne(
    { _id: tokenId },
    {
      $set: {
        confirmSucceeded: outcome.confirmSucceeded,
        lastErrorCode: outcome.lastErrorCode ?? null,
        lastErrorMessage: outcome.lastErrorMessage ?? null,
      },
    },
    { session },
  );
}

/**
 * Complete a leased claim as permanently consumed (success or permanent failure).
 * Only succeeds when claimId still matches (ownership).
 */
export async function completeStandaloneClaim(params: {
  tokenId: mongoose.Types.ObjectId;
  claimId: string;
  now: Date;
  confirmSucceeded: boolean;
  lastErrorCode?: string | null;
  lastErrorMessage?: string | null;
}): Promise<boolean> {
  const updated = await JobConfirmToken.findOneAndUpdate(
    {
      _id: params.tokenId,
      claimId: params.claimId,
      usedAt: null,
    },
    {
      $set: {
        usedAt: params.now,
        confirmSucceeded: params.confirmSucceeded,
        claimId: null,
        claimExpiresAt: null,
        lastErrorCode: params.lastErrorCode ?? null,
        lastErrorMessage: params.lastErrorMessage ?? null,
      },
    },
    { new: true },
  )
    .select('_id')
    .lean();

  return !!updated;
}

/**
 * Release an in-progress lease without permanent consumption (transient failure / throw).
 * Only the current claim holder can release.
 */
export async function releaseStandaloneClaim(params: {
  tokenId: mongoose.Types.ObjectId;
  claimId: string;
  lastErrorCode?: string | null;
  lastErrorMessage?: string | null;
}): Promise<boolean> {
  const updated = await JobConfirmToken.findOneAndUpdate(
    {
      _id: params.tokenId,
      claimId: params.claimId,
      usedAt: null,
    },
    {
      $set: {
        claimId: null,
        claimExpiresAt: null,
        confirmSucceeded: false,
        lastErrorCode: params.lastErrorCode ?? null,
        lastErrorMessage: params.lastErrorMessage ?? null,
      },
    },
    { new: true },
  )
    .select('_id')
    .lean();

  return !!updated;
}

type ConfirmAbortError = Error & {
  abortConfirm: true;
  confirmCode: string;
  confirmStatus: 400 | 404 | 409 | 500;
};

function isConfirmAbortError(err: unknown): err is ConfirmAbortError {
  return (
    !!err &&
    typeof err === 'object' &&
    (err as { abortConfirm?: unknown }).abortConfirm === true
  );
}

/**
 * Consume a raw email token and confirm the bound job.
 *
 * Atomicity strategy:
 * 1. Prefer a multi-document transaction: claim unused token + confirm job + mark success.
 * 2. Fallback (standalone Mongo): lease claim with claimId/claimExpiresAt, confirm with
 *    token-scoped idempotency, then permanently consume or release the lease.
 */
export async function consumeJobConfirmToken(
  rawToken: string,
  now: Date = new Date(),
): Promise<ConsumeJobConfirmTokenResult> {
  if (!rawToken || typeof rawToken !== 'string') {
    return {
      ok: false,
      status: 404,
      error: 'Invalid confirmation link',
      code: 'TOKEN_NOT_FOUND',
    };
  }

  const tokenHash = hashJobConfirmToken(rawToken);

  let session: ClientSession;
  try {
    session = await mongoose.connection.startSession();
  } catch {
    return consumeJobConfirmTokenFallback(tokenHash, now);
  }

  try {
    let result: ConsumeJobConfirmTokenResult | null = null;
    try {
      await session.withTransaction(async () => {
        result = await consumeJobConfirmTokenInSession(tokenHash, now, session);
      });
    } catch (err) {
      if (isConfirmAbortError(err)) {
        return {
          ok: false,
          status: err.confirmStatus,
          error: err.message,
          code: err.confirmCode,
        };
      }
      return consumeJobConfirmTokenFallback(tokenHash, now);
    }

    return (
      result ?? {
        ok: false,
        status: 500,
        error: 'Confirmation failed',
        code: 'CONFIRM_FAILED',
      }
    );
  } finally {
    await session.endSession();
  }
}

async function consumeJobConfirmTokenInSession(
  tokenHash: string,
  now: Date,
  session: ClientSession,
): Promise<ConsumeJobConfirmTokenResult> {
  // Transaction path: usedAt claim is safe because abort rolls it back.
  const claimed = await JobConfirmToken.findOneAndUpdate(
    {
      tokenHash,
      purpose: JOB_CONFIRM_TOKEN_PURPOSE,
      usedAt: null,
      expiresAt: { $gt: now },
    },
    { $set: { usedAt: now, claimId: null, claimExpiresAt: null } },
    { new: true, session },
  )
    .select('_id jobId recruiterId usedAt confirmSucceeded')
    .lean();

  if (!claimed) {
    return classifyFailedClaim(tokenHash, now, session);
  }

  const confirmResult = await confirmJobOwnedByRecruiter({
    jobId: String(claimed.jobId),
    recruiterId: String(claimed.recruiterId),
    confirmedAt: now,
    session,
    emailConfirmTokenId: String(claimed._id),
  });

  if (!confirmResult.ok) {
    const err = new Error(confirmResult.error) as ConfirmAbortError;
    err.abortConfirm = true;
    err.confirmCode =
      'code' in confirmResult && confirmResult.code
        ? confirmResult.code
        : 'CONFIRM_FAILED';
    err.confirmStatus =
      confirmResult.status === 403 ? 400 : (confirmResult.status as 400 | 404);
    throw err;
  }

  await markTokenOutcomeInSession(
    claimed._id as mongoose.Types.ObjectId,
    { confirmSucceeded: true },
    session,
  );

  return {
    ok: true,
    job: confirmResult.job,
    alreadyConfirmed: confirmResult.alreadyAppliedForToken === true,
  };
}

async function classifyFailedClaim(
  tokenHash: string,
  now: Date,
  session?: ClientSession,
): Promise<ConsumeJobConfirmTokenResult> {
  let existingQuery = JobConfirmToken.findOne({
    tokenHash,
    purpose: JOB_CONFIRM_TOKEN_PURPOSE,
  }).select(
    'usedAt expiresAt confirmSucceeded jobId recruiterId claimId claimExpiresAt',
  );
  if (session) existingQuery = existingQuery.session(session);
  const existing = await existingQuery.lean();

  if (!existing) {
    return {
      ok: false,
      status: 404,
      error: 'Invalid confirmation link',
      code: 'TOKEN_NOT_FOUND',
    };
  }

  if (existing.expiresAt.getTime() <= now.getTime()) {
    return {
      ok: false,
      status: 400,
      error: 'This confirmation link has expired',
      code: 'TOKEN_EXPIRED',
    };
  }

  if (existing.confirmSucceeded === true || existing.usedAt != null) {
    if (existing.confirmSucceeded === true) {
      let jobQuery = Job.findById(existing.jobId).select(
        '_id datePosted validThrough closesAt lastConfirmedAt published status expiredAt',
      );
      if (session) jobQuery = jobQuery.session(session);
      const job = await jobQuery.lean();
      if (job) {
        return {
          ok: true,
          alreadyConfirmed: true,
          job: {
            _id: String(job._id),
            datePosted: job.datePosted ?? null,
            validThrough: (job as { validThrough?: Date }).validThrough ?? null,
            closesAt: (job as { closesAt?: Date }).closesAt ?? null,
            lastConfirmedAt: (job as { lastConfirmedAt?: Date }).lastConfirmedAt ?? null,
            published: job.published === true,
            status: (job as { status?: string }).status ?? null,
            expiredAt: (job as { expiredAt?: Date }).expiredAt ?? null,
          },
        };
      }
    }

    return {
      ok: false,
      status: 409,
      error: 'This confirmation link has already been used',
      code: 'TOKEN_ALREADY_USED',
    };
  }

  const claimExpiresAt = (existing as { claimExpiresAt?: Date | null }).claimExpiresAt;
  const claimId = (existing as { claimId?: string | null }).claimId;
  if (
    claimId &&
    claimExpiresAt &&
    claimExpiresAt.getTime() > now.getTime()
  ) {
    return {
      ok: false,
      status: 409,
      error: 'This confirmation link is being processed. Please try again shortly.',
      code: 'TOKEN_CLAIM_IN_PROGRESS',
    };
  }

  return {
    ok: false,
    status: 400,
    error: 'Unable to use this confirmation link',
    code: 'TOKEN_NOT_CLAIMABLE',
  };
}

async function consumeJobConfirmTokenFallback(
  tokenHash: string,
  now: Date,
): Promise<ConsumeJobConfirmTokenResult> {
  const claimId = generateJobConfirmClaimId();
  const claimExpiresAt = new Date(now.getTime() + JOB_CONFIRM_CLAIM_LEASE_MS);

  const claimed = await JobConfirmToken.findOneAndUpdate(
    {
      tokenHash,
      purpose: JOB_CONFIRM_TOKEN_PURPOSE,
      usedAt: null,
      expiresAt: { $gt: now },
      ...standaloneClaimAvailableFilter(now),
    },
    {
      $set: {
        claimId,
        claimExpiresAt,
      },
    },
    { new: true },
  )
    .select('_id jobId recruiterId claimId')
    .lean();

  if (!claimed) {
    return classifyFailedClaim(tokenHash, now);
  }

  const tokenId = claimed._id as mongoose.Types.ObjectId;

  let confirmResult: Awaited<ReturnType<typeof confirmJobOwnedByRecruiter>>;
  try {
    confirmResult = await confirmJobOwnedByRecruiter({
      jobId: String(claimed.jobId),
      recruiterId: String(claimed.recruiterId),
      confirmedAt: now,
      emailConfirmTokenId: String(tokenId),
    });
  } catch (err) {
    // Thrown / connection failure: release lease so retry can reclaim (no raw token logged)
    await releaseStandaloneClaim({
      tokenId,
      claimId,
      lastErrorCode: 'CONFIRM_THREW',
      lastErrorMessage: err instanceof Error ? err.message : 'Confirmation failed',
    });
    console.error(
      '[job confirm token] confirmation threw after claim; lease released',
      err instanceof Error ? err.message : err,
    );
    return {
      ok: false,
      status: 500,
      error: 'Confirmation failed. Please try again.',
      code: 'CONFIRM_THREW',
    };
  }

  if (!confirmResult.ok) {
    const code =
      'code' in confirmResult && confirmResult.code
        ? confirmResult.code
        : 'CONFIRM_FAILED';
    const permanent = code === CLOSING_DATE_PASSED_CODE || confirmResult.status === 404;

    if (permanent) {
      const completed = await completeStandaloneClaim({
        tokenId,
        claimId,
        now,
        confirmSucceeded: false,
        lastErrorCode: code,
        lastErrorMessage: confirmResult.error,
      });
      if (!completed) {
        // Lease lost (reclaimed) — do not leave ambiguous state for permanent fail
        return {
          ok: false,
          status: 409,
          error: 'This confirmation link is being processed. Please try again shortly.',
          code: 'TOKEN_CLAIM_IN_PROGRESS',
        };
      }
    } else {
      await releaseStandaloneClaim({
        tokenId,
        claimId,
        lastErrorCode: code,
        lastErrorMessage: confirmResult.error,
      });
    }

    return {
      ok: false,
      status: confirmResult.status === 403 ? 400 : confirmResult.status,
      error: confirmResult.error,
      code,
    };
  }

  // Job extended (or already applied for this token). Permanently consume under our claim.
  const completed = await completeStandaloneClaim({
    tokenId,
    claimId,
    now,
    confirmSucceeded: true,
  });

  if (!completed) {
    // Another holder reclaimed after we confirmed — job is already idempotent for this token.
    // Treat as success if the job carries our token id; otherwise ask client to retry.
    const job = await Job.findById(claimed.jobId)
      .select(
        '_id datePosted validThrough closesAt lastConfirmedAt published status expiredAt lastEmailConfirmTokenId',
      )
      .lean();

    if (
      job &&
      (job as { lastEmailConfirmTokenId?: mongoose.Types.ObjectId | null })
        .lastEmailConfirmTokenId != null &&
      String(
        (job as { lastEmailConfirmTokenId?: mongoose.Types.ObjectId | null })
          .lastEmailConfirmTokenId,
      ) === String(tokenId)
    ) {
      return {
        ok: true,
        alreadyConfirmed: true,
        job: {
          _id: String(job._id),
          datePosted: job.datePosted ?? null,
          validThrough: (job as { validThrough?: Date }).validThrough ?? null,
          closesAt: (job as { closesAt?: Date }).closesAt ?? null,
          lastConfirmedAt: (job as { lastConfirmedAt?: Date }).lastConfirmedAt ?? null,
          published: job.published === true,
          status: (job as { status?: string }).status ?? null,
          expiredAt: (job as { expiredAt?: Date }).expiredAt ?? null,
        },
      };
    }

    return {
      ok: false,
      status: 409,
      error: 'This confirmation link is being processed. Please try again shortly.',
      code: 'TOKEN_CLAIM_IN_PROGRESS',
    };
  }

  return {
    ok: true,
    job: confirmResult.job,
    alreadyConfirmed: confirmResult.alreadyAppliedForToken === true,
  };
}

/** Re-export for email template copy. */
export { JOB_VALIDITY_DAYS };
