/**
 * Authoritative Cat2 announcement eligibility query (fresh MongoDB at send time).
 *
 * Derived from `classifyLegacyValidityJob` Cat2 rules (`cat2_young_legacy`) plus the
 * same send-time publication / lifecycle hygiene used by Cat3 prepare:
 *
 * 1. `recruiter` = poster ObjectId (`job.recruiter`). No company ownership gate.
 * 2. `published === true` and `status` absent/null/`published` (not draft-shaped).
 * 3. `validThrough` absent/null (legacy; no assigned validity yet).
 * 4. `lastConfirmedAt` / `expiredAt` absent/null.
 * 5. `datePosted` Date with age at campaign start **&lt;** 90 days
 *    (`datePosted > campaignStart − JOB_VALIDITY_DAYS`).
 * 6. `closesAt` absent/null OR `closesAt > now` (live gate, same as Cat3 prepare).
 *
 * Announcement send eligibility also requires **zero** qualifying Cat3 jobs under
 * Option A (`queryCat3EligibleJobsForRecruiter`) — Cat3 wins for mixed posters.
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
  ageDaysAtCampaignStart,
} from '@/lib/jobs/legacyValidityBackfill';
import {
  maxDatePostedForCat3Age,
  queryCat3EligibleJobIdsForRecruiter,
} from '@/lib/jobs/cat3EligibleJobs';

export type Cat2EligibleJob = {
  jobId: string;
  datePosted: Date;
  closesAt: Date | null;
};

/**
 * Pure Mongo filter builder for Cat2 send-time jobs (no DB I/O).
 * Identity is `recruiter` only — no company ownership filter.
 */
export function buildCat2EligibleJobsMongoFilter(params: {
  recruiterId: mongoose.Types.ObjectId;
  now?: Date;
  campaignStart?: Date;
  validityDays?: number;
}): Record<string, unknown> {
  const now = params.now ?? new Date();
  const campaignStart = params.campaignStart ?? LEGACY_VALIDITY_CAMPAIGN_START;
  const validityDays = params.validityDays ?? JOB_VALIDITY_DAYS;
  // Cat2: ageDays < validityDays ⇒ datePosted strictly after Cat3 max boundary.
  const minDatePostedExclusive = maxDatePostedForCat3Age(
    campaignStart,
    validityDays,
  );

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
      {
        $or: [{ validThrough: null }, { validThrough: { $exists: false } }],
      },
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
          $gt: minDatePostedExclusive,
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
 * Fresh DB query: Cat2-qualifying jobs for a poster at send time.
 */
export async function queryCat2EligibleJobsForRecruiter(params: {
  recruiterId: string;
  now?: Date;
  campaignStart?: Date;
  validityDays?: number;
}): Promise<Cat2EligibleJob[]> {
  if (!mongoose.Types.ObjectId.isValid(params.recruiterId)) {
    return [];
  }

  const recruiterOid = new mongoose.Types.ObjectId(params.recruiterId);
  const now = params.now ?? new Date();
  const filter = buildCat2EligibleJobsMongoFilter({
    recruiterId: recruiterOid,
    now,
    campaignStart: params.campaignStart,
    validityDays: params.validityDays,
  });

  const rows = await Job.find(filter)
    .select('_id datePosted closesAt')
    .sort({ _id: 1 })
    .lean();

  const campaignStart = params.campaignStart ?? LEGACY_VALIDITY_CAMPAIGN_START;
  const validityDays = params.validityDays ?? JOB_VALIDITY_DAYS;

  const out: Cat2EligibleJob[] = [];
  for (const row of rows) {
    const datePosted = row.datePosted;
    if (!(datePosted instanceof Date) || Number.isNaN(datePosted.getTime())) {
      continue;
    }
    // Belt: age must remain strictly under Cat2 boundary.
    if (ageDaysAtCampaignStart(datePosted, campaignStart) >= validityDays) {
      continue;
    }
    out.push({
      jobId: String(row._id),
      datePosted,
      closesAt: row.closesAt instanceof Date ? row.closesAt : null,
    });
  }
  return out;
}

export async function queryCat2EligibleJobIdsForRecruiter(params: {
  recruiterId: string;
  now?: Date;
  campaignStart?: Date;
  validityDays?: number;
}): Promise<string[]> {
  const jobs = await queryCat2EligibleJobsForRecruiter(params);
  return jobs.map((j) => j.jobId);
}

export type Cat2AnnouncementEligibilityResult =
  | {
      ok: true;
      status: 'eligible';
      cat2JobIds: string[];
    }
  | {
      ok: false;
      status: 'not_eligible' | 'lookup_failed';
      reason:
        | 'invalid_id'
        | 'no_cat2_jobs'
        | 'has_cat3_jobs'
        | 'lookup_failed';
      retryable: boolean;
      code:
        | 'POSTER_ID_INVALID'
        | 'CAT2_NO_QUALIFYING_JOBS'
        | 'CAT2_EXCLUDED_HAS_CAT3'
        | 'CAT2_ELIGIBILITY_LOOKUP_FAILED';
      error: string;
    };

/**
 * Send-time Cat2 announcement gate for one poster.
 *
 * Eligible only when ≥1 Cat2-qualifying job exists and zero Option A Cat3 jobs.
 * Read-only — no mutations.
 */
export async function evaluateCat2AnnouncementSendEligibility(params: {
  recruiterId: string;
  now?: Date;
  campaignStart?: Date;
  validityDays?: number;
}): Promise<Cat2AnnouncementEligibilityResult> {
  const recruiterId =
    typeof params.recruiterId === 'string' ? params.recruiterId.trim() : '';

  if (!recruiterId || !mongoose.Types.ObjectId.isValid(recruiterId)) {
    return {
      ok: false,
      status: 'not_eligible',
      reason: 'invalid_id',
      retryable: false,
      code: 'POSTER_ID_INVALID',
      error: 'Campaign poster recruiterId is missing or invalid',
    };
  }

  try {
    // Cat3 exclusion first — mixed posters must not receive Cat2 announcement.
    const cat3JobIds = await queryCat3EligibleJobIdsForRecruiter({
      recruiterId,
      now: params.now,
      campaignStart: params.campaignStart,
      validityDays: params.validityDays,
    });
    if (cat3JobIds.length > 0) {
      return {
        ok: false,
        status: 'not_eligible',
        reason: 'has_cat3_jobs',
        retryable: false,
        code: 'CAT2_EXCLUDED_HAS_CAT3',
        error: 'Poster has qualifying Cat3 jobs; Cat2 announcement excluded',
      };
    }

    const cat2Jobs = await queryCat2EligibleJobsForRecruiter({
      recruiterId,
      now: params.now,
      campaignStart: params.campaignStart,
      validityDays: params.validityDays,
    });
    if (cat2Jobs.length === 0) {
      return {
        ok: false,
        status: 'not_eligible',
        reason: 'no_cat2_jobs',
        retryable: false,
        code: 'CAT2_NO_QUALIFYING_JOBS',
        error: 'No qualifying Cat2 jobs at send-time re-query',
      };
    }

    return {
      ok: true,
      status: 'eligible',
      cat2JobIds: cat2Jobs.map((j) => j.jobId),
    };
  } catch {
    console.error(
      '[Cat2AnnouncementEligibility] CAT2_ELIGIBILITY_LOOKUP_FAILED for recruiterId:',
      recruiterId,
    );
    return {
      ok: false,
      status: 'lookup_failed',
      reason: 'lookup_failed',
      retryable: true,
      code: 'CAT2_ELIGIBILITY_LOOKUP_FAILED',
      error: 'Failed to evaluate Cat2 announcement eligibility',
    };
  }
}
