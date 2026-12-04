import mongoose, { type ClientSession } from 'mongoose';
import Job from '@/models/Job';
import {
  CLOSING_DATE_PASSED_CODE,
  CLOSING_DATE_PASSED_MESSAGE,
  buildConfirmationUpdate,
  canConfirmJob,
  closesAtConfirmableOrClauses,
  hasClosingDatePassed,
} from '@/lib/jobs/jobValidity';

export type ConfirmJobResult =
  | {
      ok: true;
      job: {
        _id: string;
        datePosted: Date | null;
        validThrough: Date | null;
        closesAt: Date | null;
        lastConfirmedAt: Date | null;
        published: boolean;
        status: string | null;
        expiredAt: Date | null;
      };
      /** True when this email token already extended the job (idempotent retry). */
      alreadyAppliedForToken?: boolean;
    }
  | {
      ok: false;
      status: 403 | 404 | 400;
      error: string;
      code?: typeof CLOSING_DATE_PASSED_CODE;
    };

function toJobSnapshot(updated: {
  _id: unknown;
  datePosted?: Date | null;
  validThrough?: Date | null;
  closesAt?: Date | null;
  lastConfirmedAt?: Date | null;
  published?: boolean | null;
  status?: string | null;
  expiredAt?: Date | null;
}): ConfirmJobResult & { ok: true } {
  return {
    ok: true,
    job: {
      _id: String(updated._id),
      datePosted: updated.datePosted ?? null,
      validThrough: updated.validThrough ?? null,
      closesAt: updated.closesAt ?? null,
      lastConfirmedAt: updated.lastConfirmedAt ?? null,
      published: updated.published === true,
      status: updated.status ?? null,
      expiredAt: updated.expiredAt ?? null,
    },
  };
}

/**
 * Explicit recruiter confirmation: extends validThrough by 90 days from now,
 * preserves datePosted, clears expiredAt, sets published + status.
 * Rejects when recruiter-defined closesAt is at or before confirmation time.
 *
 * When `emailConfirmTokenId` (JobConfirmToken _id) is provided, a prior successful
 * application of that same token returns the current job without extending again.
 */
export async function confirmJobOwnedByRecruiter(params: {
  jobId: string;
  recruiterId: string;
  confirmedAt?: Date;
  /** Optional Mongo session for multi-document transactions (email token flow). */
  session?: ClientSession;
  /**
   * JobConfirmToken document id for email confirmation idempotency.
   * Never pass a raw token — only the persisted document ObjectId.
   */
  emailConfirmTokenId?: string;
}): Promise<ConfirmJobResult> {
  const { jobId, recruiterId, session, emailConfirmTokenId } = params;
  const confirmedAt = params.confirmedAt ?? new Date();

  if (!mongoose.Types.ObjectId.isValid(jobId)) {
    return { ok: false, status: 400, error: 'Invalid job id' };
  }
  if (!mongoose.Types.ObjectId.isValid(recruiterId)) {
    return { ok: false, status: 400, error: 'Invalid recruiter id' };
  }
  if (
    emailConfirmTokenId != null &&
    !mongoose.Types.ObjectId.isValid(emailConfirmTokenId)
  ) {
    return { ok: false, status: 400, error: 'Invalid confirmation token id' };
  }

  const jobOid = new mongoose.Types.ObjectId(jobId);
  const recruiterOid = new mongoose.Types.ObjectId(recruiterId);
  const emailTokenOid = emailConfirmTokenId
    ? new mongoose.Types.ObjectId(emailConfirmTokenId)
    : null;

  let existingQuery = Job.findOne({
    _id: jobOid,
    recruiter: recruiterOid,
  }).select('_id datePosted validThrough closesAt lastEmailConfirmTokenId lastConfirmedAt published status expiredAt');
  if (session) existingQuery = existingQuery.session(session);
  const existing = await existingQuery.lean();

  if (!existing) {
    return { ok: false, status: 404, error: 'Job not found' };
  }

  // Idempotent retry: this email token already extended the job
  if (
    emailTokenOid &&
    (existing as { lastEmailConfirmTokenId?: mongoose.Types.ObjectId | null })
      .lastEmailConfirmTokenId != null &&
    String(
      (existing as { lastEmailConfirmTokenId?: mongoose.Types.ObjectId | null })
        .lastEmailConfirmTokenId,
    ) === String(emailTokenOid)
  ) {
    return {
      ...toJobSnapshot(existing as Parameters<typeof toJobSnapshot>[0]),
      alreadyAppliedForToken: true,
    };
  }

  const eligibility = canConfirmJob(
    { closesAt: (existing as { closesAt?: Date | null }).closesAt ?? null },
    confirmedAt,
  );
  if (!eligibility.ok) {
    if (eligibility.reason === 'closing_date_passed') {
      return {
        ok: false,
        status: 400,
        error: CLOSING_DATE_PASSED_MESSAGE,
        code: CLOSING_DATE_PASSED_CODE,
      };
    }
    return { ok: false, status: 404, error: 'Job not found' };
  }

  const fields = buildConfirmationUpdate({
    confirmedAt,
    confirmedBy: recruiterId,
    closesAt: (existing as { closesAt?: Date }).closesAt ?? null,
  });

  const $set: Record<string, unknown> = {
    validThrough: fields.validThrough,
    lastConfirmedAt: fields.lastConfirmedAt,
    lastConfirmedBy: recruiterOid,
    expiredAt: null,
    published: true,
    status: 'published',
  };
  if (emailTokenOid) {
    $set.lastEmailConfirmTokenId = emailTokenOid;
  }

  // Ownership + closing-date gate must both hold at write time (atomic).
  // When confirming via email token, also require the token has not already been
  // applied ($ne matches null/missing), so concurrent same-token requests cannot
  // each extend validThrough.
  const updateFilter: Record<string, unknown> = {
    _id: jobOid,
    recruiter: recruiterOid,
    $or: closesAtConfirmableOrClauses(confirmedAt),
  };
  if (emailTokenOid) {
    updateFilter.lastEmailConfirmTokenId = { $ne: emailTokenOid };
  }

  const updatedQuery = Job.findOneAndUpdate(
    updateFilter,
    { $set },
    session ? { new: true, session } : { new: true },
  ).select(
    '_id datePosted validThrough closesAt lastConfirmedAt published status expiredAt lastEmailConfirmTokenId',
  );
  const updated = await updatedQuery.lean();

  if (!updated) {
    // Distinguish: same-token race (idempotent), closesAt change, or not found
    let stillOwnedQuery = Job.findOne({
      _id: jobOid,
      recruiter: recruiterOid,
    }).select('closesAt lastEmailConfirmTokenId datePosted validThrough lastConfirmedAt published status expiredAt');
    if (session) stillOwnedQuery = stillOwnedQuery.session(session);
    const stillOwned = await stillOwnedQuery.lean();

    if (!stillOwned) {
      return { ok: false, status: 404, error: 'Job not found' };
    }

    // Atomic update lost the race: another request already applied this email token
    if (
      emailTokenOid &&
      (stillOwned as { lastEmailConfirmTokenId?: mongoose.Types.ObjectId | null })
        .lastEmailConfirmTokenId != null &&
      String(
        (stillOwned as { lastEmailConfirmTokenId?: mongoose.Types.ObjectId | null })
          .lastEmailConfirmTokenId,
      ) === String(emailTokenOid)
    ) {
      return {
        ...toJobSnapshot(stillOwned as Parameters<typeof toJobSnapshot>[0]),
        alreadyAppliedForToken: true,
      };
    }

    if (
      hasClosingDatePassed(
        (stillOwned as { closesAt?: Date | null }).closesAt,
        confirmedAt,
      )
    ) {
      return {
        ok: false,
        status: 400,
        error: CLOSING_DATE_PASSED_MESSAGE,
        code: CLOSING_DATE_PASSED_CODE,
      };
    }

    return { ok: false, status: 404, error: 'Job not found' };
  }

  return toJobSnapshot(updated as Parameters<typeof toJobSnapshot>[0]);
}
