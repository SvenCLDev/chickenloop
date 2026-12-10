/**
 * Cat3 campaign-specific confirmation (digest token path).
 *
 * Unlike dashboard `confirmJobOwnedByRecruiter`, this path MUST NOT reactivate
 * unpublished / expired / otherwise ineligible jobs. Eligibility matches the
 * Cat3 prepare predicate (minus the campaignStart age check — age was fixed at
 * mint time via boundJobIds; we re-check live publication/confirmation/closesAt
 * and poster identity via `job.recruiter`).
 *
 * Company ownership is not a campaign confirmation prerequisite. The CAS filter
 * may still pin the job's current `companyId` value (including null) for
 * concurrency safety; that is not a company-existence requirement.
 */

import mongoose, { type ClientSession } from 'mongoose';
import Job from '@/models/Job';
import {
  CLOSING_DATE_PASSED_CODE,
  CLOSING_DATE_PASSED_MESSAGE,
  buildConfirmationUpdate,
  calculateValidityEnd,
} from '@/lib/jobs/jobValidity';
import {
  buildOutstandingCat3ValidThroughMongoClause,
  isOutstandingCat3ValidThrough,
} from '@/lib/jobs/cat3EligibleJobs';
import { LEGACY_VALIDITY_GRACE_END } from '@/lib/jobs/legacyValidityBackfill';

export type Cat3CampaignConfirmSkipReason =
  | 'not_found'
  | 'not_bound'
  | 'not_owned'
  | 'unpublished'
  | 'invalid_status'
  | 'has_valid_through'
  | 'already_confirmed'
  | 'expired'
  | 'closing_date_passed';

export type Cat3CampaignConfirmJobResult =
  | {
      ok: true;
      jobId: string;
      alreadyAppliedForToken?: boolean;
      validThrough: Date;
      lastConfirmedAt: Date;
    }
  | {
      ok: false;
      jobId: string;
      reason: Cat3CampaignConfirmSkipReason;
      error: string;
      code?: string;
    };

function absentOrNullFilter(field: string): Record<string, unknown> {
  return {
    $or: [{ [field]: null }, { [field]: { $exists: false } }],
  };
}

/** In-memory check used by peek + preflight. */
export function evaluateCat3CampaignConfirmEligibility(params: {
  job: {
    _id?: unknown;
    recruiter?: unknown;
    companyId?: unknown;
    published?: boolean | null;
    status?: string | null;
    validThrough?: Date | null;
    lastConfirmedAt?: Date | null;
    expiredAt?: Date | null;
    closesAt?: Date | null;
    title?: string | null;
  } | null;
  recruiterId: string;
  boundJobIds: string[];
  now: Date;
}): {
  eligible: boolean;
  reason?: Cat3CampaignConfirmSkipReason;
  safeTitle: string;
} {
  const job = params.job;
  if (!job) {
    return { eligible: false, reason: 'not_found', safeTitle: 'Unavailable listing' };
  }
  const jobId = String(job._id);
  if (!params.boundJobIds.includes(jobId)) {
    return { eligible: false, reason: 'not_bound', safeTitle: 'Unavailable listing' };
  }
  if (String(job.recruiter) !== params.recruiterId) {
    return { eligible: false, reason: 'not_owned', safeTitle: 'Unavailable listing' };
  }
  if (job.published !== true) {
    return { eligible: false, reason: 'unpublished', safeTitle: 'Unavailable listing' };
  }
  if (
    job.status != null &&
    job.status !== '' &&
    job.status !== 'published'
  ) {
    return { eligible: false, reason: 'invalid_status', safeTitle: 'Unavailable listing' };
  }
  // State A (absent/null) or State B (exact LEGACY_VALIDITY_GRACE_END) only.
  if (!isOutstandingCat3ValidThrough(job.validThrough, LEGACY_VALIDITY_GRACE_END)) {
    return { eligible: false, reason: 'has_valid_through', safeTitle: 'Unavailable listing' };
  }
  if (job.lastConfirmedAt != null) {
    return { eligible: false, reason: 'already_confirmed', safeTitle: 'Unavailable listing' };
  }
  if (job.expiredAt != null) {
    return { eligible: false, reason: 'expired', safeTitle: 'Unavailable listing' };
  }
  if (job.closesAt != null && job.closesAt.getTime() <= params.now.getTime()) {
    return {
      eligible: false,
      reason: 'closing_date_passed',
      safeTitle: typeof job.title === 'string' ? job.title : 'Unavailable listing',
    };
  }
  return {
    eligible: true,
    safeTitle: typeof job.title === 'string' ? job.title : `Job ${jobId.slice(-6)}`,
  };
}

/**
 * Atomically confirm one Cat3-bound job without republishing ineligible jobs.
 * Does not set published/status/expiredAt — only validity + confirmation markers.
 */
export async function confirmCat3CampaignJob(params: {
  jobId: string;
  recruiterId: string;
  boundJobIds: string[];
  emailConfirmTokenId: string;
  confirmedAt?: Date;
  /** Optional Mongo session for multi-document transactions (digest claim fence). */
  session?: ClientSession;
}): Promise<Cat3CampaignConfirmJobResult> {
  const confirmedAt = params.confirmedAt ?? new Date();
  const jobId = params.jobId;
  const session = params.session;

  if (!params.boundJobIds.includes(jobId)) {
    return {
      ok: false,
      jobId,
      reason: 'not_bound',
      error: 'Job is not bound to this confirmation token',
    };
  }
  if (
    !mongoose.Types.ObjectId.isValid(jobId) ||
    !mongoose.Types.ObjectId.isValid(params.recruiterId) ||
    !mongoose.Types.ObjectId.isValid(params.emailConfirmTokenId)
  ) {
    return { ok: false, jobId, reason: 'not_found', error: 'Invalid id' };
  }

  const jobOid = new mongoose.Types.ObjectId(jobId);
  const recruiterOid = new mongoose.Types.ObjectId(params.recruiterId);
  const tokenOid = new mongoose.Types.ObjectId(params.emailConfirmTokenId);

  let existingQuery = Job.findOne({ _id: jobOid, recruiter: recruiterOid }).select(
    '_id title recruiter companyId published status validThrough lastConfirmedAt expiredAt closesAt lastEmailConfirmTokenId',
  );
  if (session) existingQuery = existingQuery.session(session);
  const existing = await existingQuery.lean();

  if (!existing) {
    return { ok: false, jobId, reason: 'not_found', error: 'Job not found' };
  }

  // Idempotent same-token retry
  if (
    existing.lastEmailConfirmTokenId != null &&
    String(existing.lastEmailConfirmTokenId) === String(tokenOid)
  ) {
    return {
      ok: true,
      jobId,
      alreadyAppliedForToken: true,
      validThrough:
        existing.validThrough instanceof Date
          ? existing.validThrough
          : calculateValidityEnd(confirmedAt),
      lastConfirmedAt:
        existing.lastConfirmedAt instanceof Date
          ? existing.lastConfirmedAt
          : confirmedAt,
    };
  }

  const evalResult = evaluateCat3CampaignConfirmEligibility({
    job: existing,
    recruiterId: params.recruiterId,
    boundJobIds: params.boundJobIds,
    now: confirmedAt,
  });
  if (!evalResult.eligible) {
    return {
      ok: false,
      jobId,
      reason: evalResult.reason ?? 'not_found',
      error:
        evalResult.reason === 'closing_date_passed'
          ? CLOSING_DATE_PASSED_MESSAGE
          : 'Job is no longer eligible for Cat3 campaign confirmation',
      code:
        evalResult.reason === 'closing_date_passed'
          ? CLOSING_DATE_PASSED_CODE
          : evalResult.reason?.toUpperCase(),
    };
  }

  const fields = buildConfirmationUpdate({
    confirmedAt,
    confirmedBy: params.recruiterId,
    closesAt: existing.closesAt ?? null,
  });

  // Atomic CAS: eligibility conditions in the filter. Never force-publish.
  // Pin current companyId value (including null/absent) for concurrency — not an
  // ownership or company-existence gate.
  const updateFilter: Record<string, unknown> = {
    _id: jobOid,
    recruiter: recruiterOid,
    companyId: existing.companyId,
    published: true,
    $and: [
      {
        $or: [
          { status: { $exists: false } },
          { status: null },
          { status: 'published' },
        ],
      },
      buildOutstandingCat3ValidThroughMongoClause(LEGACY_VALIDITY_GRACE_END),
      absentOrNullFilter('lastConfirmedAt'),
      absentOrNullFilter('expiredAt'),
      {
        $or: [
          { closesAt: null },
          { closesAt: { $exists: false } },
          { closesAt: { $gt: confirmedAt } },
        ],
      },
      {
        $or: [
          { lastEmailConfirmTokenId: null },
          { lastEmailConfirmTokenId: { $exists: false } },
          { lastEmailConfirmTokenId: { $ne: tokenOid } },
        ],
      },
    ],
  };

  let updateQuery = Job.findOneAndUpdate(
    updateFilter,
    {
      $set: {
        validThrough: fields.validThrough,
        lastConfirmedAt: fields.lastConfirmedAt,
        lastConfirmedBy: recruiterOid,
        lastEmailConfirmTokenId: tokenOid,
        // Intentionally do NOT set published/status/expiredAt.
      },
    },
    { new: true },
  ).select('_id validThrough lastConfirmedAt lastEmailConfirmTokenId');
  if (session) updateQuery = updateQuery.session(session);
  const updated = await updateQuery.lean();

  if (!updated) {
    // Re-check same-token race
    let againQuery = Job.findOne({ _id: jobOid, recruiter: recruiterOid }).select(
      'lastEmailConfirmTokenId validThrough lastConfirmedAt',
    );
    if (session) againQuery = againQuery.session(session);
    const again = await againQuery.lean();
    if (
      again?.lastEmailConfirmTokenId != null &&
      String(again.lastEmailConfirmTokenId) === String(tokenOid)
    ) {
      return {
        ok: true,
        jobId,
        alreadyAppliedForToken: true,
        validThrough:
          again.validThrough instanceof Date
            ? again.validThrough
            : calculateValidityEnd(confirmedAt),
        lastConfirmedAt:
          again.lastConfirmedAt instanceof Date
            ? again.lastConfirmedAt
            : confirmedAt,
      };
    }
    return {
      ok: false,
      jobId,
      reason: 'not_found',
      error: 'Job is no longer eligible for Cat3 campaign confirmation',
      code: 'ELIGIBILITY_RACE',
    };
  }

  return {
    ok: true,
    jobId,
    validThrough: updated.validThrough as Date,
    lastConfirmedAt: updated.lastConfirmedAt as Date,
  };
}
