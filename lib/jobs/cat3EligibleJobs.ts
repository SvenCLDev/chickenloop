/**
 * Authoritative Cat3 campaign eligibility query (fresh MongoDB at prepare time).
 *
 * ## Final MongoDB predicate (rationale)
 *
 * A job is eligible for Cat3 confirm/reminder preparation only when ALL hold:
 *
 * 1. `recruiter` = intended recruiter ObjectId (server-derived; never client trust).
 *    Poster identity is authoritative — company ownership / User.companyId /
 *    Company existence are not eligibility prerequisites.
 * 2. `published === true` and `status` is absent/null/`published` (not draft).
 * 3. Outstanding validity (State A or State B):
 *    - State A: `validThrough` absent/null (not yet backfilled).
 *    - State B: `validThrough` exactly equals `LEGACY_VALIDITY_GRACE_END`
 *      (backfilled grace assignment) AND still unconfirmed.
 *    Any other populated `validThrough` is excluded.
 * 4. `lastConfirmedAt` absent/null — explicit confirmation side-effect (does not treat
 *    age, republication, or token mint as confirmation).
 * 5. `expiredAt` absent/null — not soft-expired inactive.
 * 6. `datePosted` is a Date and `datePosted <= campaignStart - JOB_VALIDITY_DAYS`
 *    (age at campaign start ≥ 90 days) — same boundary as Cat3 classification.
 * 7. `closesAt` absent/null OR `closesAt > now` — currently not past closing
 *    (publicly active closesAt gate; stricter than campaign-start-only when clock moved).
 *
 * Caller-supplied job ID lists are never treated as proof of eligibility.
 */

import mongoose from 'mongoose';
import Job from '@/models/Job';
import {
  JOB_VALIDITY_DAYS,
  buildPublishedJobFilter,
} from '@/lib/jobs/jobValidity';
import {
  LEGACY_VALIDITY_CAMPAIGN_START,
  LEGACY_VALIDITY_GRACE_END,
  ageDaysAtCampaignStart,
} from '@/lib/jobs/legacyValidityBackfill';

export type Cat3EligibleJob = {
  jobId: string;
  jobTitle: string;
  companyId: string | null;
  datePosted: Date;
  closesAt: Date | null;
};

export function maxDatePostedForCat3Age(
  campaignStart: Date = LEGACY_VALIDITY_CAMPAIGN_START,
  validityDays: number = JOB_VALIDITY_DAYS,
): Date {
  return new Date(
    campaignStart.getTime() - validityDays * 24 * 60 * 60 * 1000,
  );
}

/**
 * True when `validThrough` is still outstanding for Cat3 campaign purposes:
 * - State A: absent / null (pre-backfill)
 * - State B: exactly `LEGACY_VALIDITY_GRACE_END` (backfilled, not confirmed)
 *
 * Does not accept arbitrary historical or confirmed validity dates.
 */
export function isOutstandingCat3ValidThrough(
  validThrough: unknown,
  graceEnd: Date = LEGACY_VALIDITY_GRACE_END,
): boolean {
  if (validThrough == null) return true;
  if (!(validThrough instanceof Date) || Number.isNaN(validThrough.getTime())) {
    return false;
  }
  return validThrough.getTime() === graceEnd.getTime();
}

/**
 * Mongo clause for outstanding Cat3 `validThrough` (State A ∨ State B).
 */
export function buildOutstandingCat3ValidThroughMongoClause(
  graceEnd: Date = LEGACY_VALIDITY_GRACE_END,
): Record<string, unknown> {
  return {
    $or: [
      { validThrough: null },
      { validThrough: { $exists: false } },
      { validThrough: graceEnd },
    ],
  };
}

/**
 * Pure Mongo filter builder for Cat3 eligibility (no DB I/O).
 * Identity is `recruiter` only — no company ownership filter.
 */
export function buildCat3EligibleJobsMongoFilter(params: {
  recruiterId: mongoose.Types.ObjectId;
  now?: Date;
  campaignStart?: Date;
  validityDays?: number;
  graceEnd?: Date;
}): Record<string, unknown> {
  const now = params.now ?? new Date();
  const campaignStart = params.campaignStart ?? LEGACY_VALIDITY_CAMPAIGN_START;
  const validityDays = params.validityDays ?? JOB_VALIDITY_DAYS;
  const graceEnd = params.graceEnd ?? LEGACY_VALIDITY_GRACE_END;
  const maxDatePosted = maxDatePostedForCat3Age(campaignStart, validityDays);

  return {
    $and: [
      buildPublishedJobFilter(),
      { recruiter: params.recruiterId },
      {
        $or: [
          { status: { $exists: false } },
          { status: null },
          { status: 'published' },
        ],
      },
      buildOutstandingCat3ValidThroughMongoClause(graceEnd),
      {
        $or: [
          { lastConfirmedAt: null },
          { lastConfirmedAt: { $exists: false } },
        ],
      },
      {
        $or: [{ expiredAt: null }, { expiredAt: { $exists: false } }],
      },
      {
        datePosted: {
          $type: 'date',
          $lte: maxDatePosted,
        },
      },
      {
        $or: [
          { closesAt: null },
          { closesAt: { $exists: false } },
          { closesAt: { $gt: now } },
        ],
      },
    ],
  };
}

/**
 * Fresh DB query: eligible Cat3 jobs for a recruiter (poster).
 * Deterministic sort by `_id` ascending. Deduplicated by definition of `_id`.
 */
export async function queryCat3EligibleJobsForRecruiter(params: {
  recruiterId: string;
  now?: Date;
  campaignStart?: Date;
  validityDays?: number;
  graceEnd?: Date;
}): Promise<Cat3EligibleJob[]> {
  if (!mongoose.Types.ObjectId.isValid(params.recruiterId)) {
    return [];
  }

  const recruiterOid = new mongoose.Types.ObjectId(params.recruiterId);
  const now = params.now ?? new Date();
  const graceEnd = params.graceEnd ?? LEGACY_VALIDITY_GRACE_END;
  const filter = buildCat3EligibleJobsMongoFilter({
    recruiterId: recruiterOid,
    now,
    campaignStart: params.campaignStart,
    validityDays: params.validityDays,
    graceEnd,
  });

  const rows = await Job.find(filter)
    .select('_id title companyId datePosted closesAt validThrough')
    .sort({ _id: 1 })
    .lean();

  const campaignStart = params.campaignStart ?? LEGACY_VALIDITY_CAMPAIGN_START;
  const validityDays = params.validityDays ?? JOB_VALIDITY_DAYS;

  // App-side belt: re-check age boundary + outstanding validThrough.
  const out: Cat3EligibleJob[] = [];
  for (const row of rows) {
    const datePosted = row.datePosted;
    if (!(datePosted instanceof Date) || Number.isNaN(datePosted.getTime())) {
      continue;
    }
    if (ageDaysAtCampaignStart(datePosted, campaignStart) < validityDays) {
      continue;
    }
    if (!isOutstandingCat3ValidThrough(row.validThrough, graceEnd)) {
      continue;
    }
    out.push({
      jobId: String(row._id),
      jobTitle: typeof row.title === 'string' ? row.title : `Job ${String(row._id).slice(-6)}`,
      companyId: row.companyId ? String(row.companyId) : null,
      datePosted,
      closesAt: row.closesAt instanceof Date ? row.closesAt : null,
    });
  }
  return out;
}

/** Deterministic sorted unique job id list from a fresh query. */
export async function queryCat3EligibleJobIdsForRecruiter(params: {
  recruiterId: string;
  now?: Date;
  campaignStart?: Date;
  validityDays?: number;
  graceEnd?: Date;
}): Promise<string[]> {
  const jobs = await queryCat3EligibleJobsForRecruiter(params);
  return jobs.map((j) => j.jobId);
}
