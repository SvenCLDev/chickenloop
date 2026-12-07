/**
 * Phase 3C.3 — Legacy job validity backfill classification and write/rollback helpers.
 * Pure functions; no DB side effects. UTC arithmetic via addDaysUtc / JOB_VALIDITY_DAYS.
 *
 * Precedence (mutually exclusive primary category for published jobs):
 * 1. validThrough present + malformed/invalid → anomaly_malformed_validThrough (manual)
 * 2. validThrough present + valid Date strictly after campaignStart → cat1_already_valid
 * 3. validThrough present + valid Date at/before campaignStart → anomaly_past_validThrough (manual)
 * 4. validThrough absent/null + closesAt present but invalid → anomaly_invalid_closesAt (manual)
 * 5. validThrough absent/null + closesAt valid and <= campaignStart → cat4_past_closesAt (manual)
 * 6. validThrough absent/null + datePosted missing/invalid → cat5_missing_date (manual)
 * 7. validThrough absent/null + age < 90d at campaignStart → cat2_young_legacy (propose datePosted+90)
 * 8. validThrough absent/null + age >= 90d at campaignStart → cat3_grace_campaign (propose grace end)
 *
 * Unpublished (published !== true) → skip_unpublished (no validity change).
 */

import {
  JOB_VALIDITY_DAYS,
  addDaysUtc,
  classifyEligibilityDate,
} from '@/lib/jobs/jobValidity';

/** Approved campaign kickoff (UTC). */
export const LEGACY_VALIDITY_CAMPAIGN_START = new Date('2026-12-09T00:00:00.000Z');

/**
 * Cat3 proposed validThrough / public inactivity threshold.
 * Campaign start + 15 elapsed days → `2026-12-24T00:00:00.000Z`.
 *
 * Recruiters have the full advertised calendar day of 23 December 2026 to confirm.
 * Central helpers require `validThrough > now`, so listings become inactive from
 * 24 December 2026 00:00 UTC (not at the start of the 23rd).
 */
export const LEGACY_VALIDITY_GRACE_DAYS = 15;

export const LEGACY_VALIDITY_GRACE_END = addDaysUtc(
  LEGACY_VALIDITY_CAMPAIGN_START,
  LEGACY_VALIDITY_GRACE_DAYS,
);

/** Last calendar day recruiters are asked to confirm (human-facing). */
export const LEGACY_VALIDITY_LAST_CONFIRMATION_DAY_LABEL = '23 December 2026';

const MS_PER_DAY = 24 * 60 * 60 * 1000;

export type LegacyBackfillCategory =
  | 'skip_unpublished'
  | 'cat1_already_valid'
  | 'cat2_young_legacy'
  | 'cat3_grace_campaign'
  | 'cat4_past_closesAt'
  | 'cat5_missing_date'
  | 'anomaly_malformed_validThrough'
  | 'anomaly_past_validThrough'
  | 'anomaly_invalid_closesAt';

export type LegacyBackfillJobInput = {
  _id: unknown;
  published?: boolean | null;
  datePosted?: unknown;
  publishedAt?: unknown;
  validThrough?: unknown;
  closesAt?: unknown;
  recruiter?: unknown;
  companyId?: unknown;
};

export type LegacyBackfillClassification = {
  category: LegacyBackfillCategory;
  jobId: string;
  recruiterId: string | null;
  companyId: string | null;
  published: boolean;
  datePosted: Date | null;
  closesAt: Date | null;
  existingValidThrough: Date | null;
  existingValidThroughRawKind: 'absent' | 'invalid' | 'valid';
  proposedValidThrough: Date | null;
  willUpdate: boolean;
  reason: string;
  ageDaysAtCampaignStart: number | null;
};

export type LegacyBackfillOptions = {
  campaignStart?: Date;
  graceEnd?: Date;
  validityDays?: number;
};

function idString(value: unknown): string | null {
  if (value == null) return null;
  if (typeof value === 'string') return value;
  if (typeof value === 'object' && value !== null && '_id' in value) {
    return String((value as { _id: unknown })._id);
  }
  return String(value);
}

/**
 * Age in days at campaign start: (campaignStart - datePosted) / 24h.
 * Boundary: ageDays < validityDays → Cat2; ageDays >= validityDays → Cat3.
 */
export function ageDaysAtCampaignStart(datePosted: Date, campaignStart: Date): number {
  return (campaignStart.getTime() - datePosted.getTime()) / MS_PER_DAY;
}

export function proposeCat2ValidThrough(
  datePosted: Date,
  validityDays: number = JOB_VALIDITY_DAYS,
): Date {
  return addDaysUtc(datePosted, validityDays);
}

export function proposeCat3ValidThrough(
  campaignStart: Date = LEGACY_VALIDITY_CAMPAIGN_START,
  graceDays: number = LEGACY_VALIDITY_GRACE_DAYS,
): Date {
  return addDaysUtc(campaignStart, graceDays);
}

/**
 * Classify a single job. Does not invent dates for manual-review categories.
 */
export function classifyLegacyValidityJob(
  job: LegacyBackfillJobInput,
  options: LegacyBackfillOptions = {},
): LegacyBackfillClassification {
  const campaignStart = options.campaignStart ?? LEGACY_VALIDITY_CAMPAIGN_START;
  const graceEnd = options.graceEnd ?? LEGACY_VALIDITY_GRACE_END;
  const validityDays = options.validityDays ?? JOB_VALIDITY_DAYS;

  const jobId = idString(job._id) ?? '';
  const recruiterId = idString(job.recruiter);
  const companyId = idString(job.companyId);
  const published = job.published === true;

  const vtClass = classifyEligibilityDate(job.validThrough);
  const dpClass = classifyEligibilityDate(job.datePosted);
  const caClass = classifyEligibilityDate(job.closesAt);

  const base = {
    jobId,
    recruiterId,
    companyId,
    published,
    datePosted: dpClass.kind === 'valid' ? dpClass.date : null,
    closesAt: caClass.kind === 'valid' ? caClass.date : null,
    existingValidThrough: vtClass.kind === 'valid' ? vtClass.date : null,
    existingValidThroughRawKind: vtClass.kind,
    proposedValidThrough: null as Date | null,
    willUpdate: false,
    ageDaysAtCampaignStart: null as number | null,
  };

  if (!published) {
    return {
      ...base,
      category: 'skip_unpublished',
      reason: 'published !== true; skip without changing validity fields',
    };
  }

  // --- validThrough present (not absent) ---
  if (vtClass.kind === 'invalid') {
    return {
      ...base,
      category: 'anomaly_malformed_validThrough',
      reason:
        'validThrough is present but malformed/invalid; do not overwrite; manual review',
    };
  }

  if (vtClass.kind === 'valid') {
    if (vtClass.date.getTime() > campaignStart.getTime()) {
      return {
        ...base,
        category: 'cat1_already_valid',
        reason:
          'validThrough is a valid Date strictly after campaign start; preserve existing value',
      };
    }
    return {
      ...base,
      category: 'anomaly_past_validThrough',
      reason:
        'validThrough is a valid Date at or before campaign start; do not overwrite; manual review',
    };
  }

  // --- validThrough absent/null ---
  if (caClass.kind === 'invalid') {
    return {
      ...base,
      category: 'anomaly_invalid_closesAt',
      reason:
        'closesAt is present but invalid while validThrough is missing; manual review; do not invent validThrough',
    };
  }

  if (caClass.kind === 'valid' && caClass.date.getTime() <= campaignStart.getTime()) {
    return {
      ...base,
      category: 'cat4_past_closesAt',
      reason:
        'closesAt is at or before campaign start; manual review; do not extend validity or change closesAt',
    };
  }

  if (dpClass.kind !== 'valid') {
    return {
      ...base,
      category: 'cat5_missing_date',
      reason:
        'datePosted is missing or invalid; do not derive from createdAt/publishedAt/ObjectId; manual review',
    };
  }

  const ageDays = ageDaysAtCampaignStart(dpClass.date, campaignStart);
  base.ageDaysAtCampaignStart = ageDays;

  if (ageDays < validityDays) {
    const proposed = proposeCat2ValidThrough(dpClass.date, validityDays);
    return {
      ...base,
      category: 'cat2_young_legacy',
      proposedValidThrough: proposed,
      willUpdate: true,
      reason: `age ${ageDays.toFixed(4)}d < ${validityDays}d at campaign start; propose datePosted + ${validityDays}d (UTC)`,
    };
  }

  return {
    ...base,
    category: 'cat3_grace_campaign',
    proposedValidThrough: graceEnd,
    willUpdate: true,
    reason: `age ${ageDays.toFixed(4)}d >= ${validityDays}d at campaign start; propose grace end ${graceEnd.toISOString()}`,
  };
}

/** Mongo filter: only update when validThrough still missing/null and published. */
export function buildLegacyValidityWriteFilter(params: {
  jobId: unknown;
  datePosted: Date;
}): Record<string, unknown> {
  return {
    _id: params.jobId,
    published: true,
    datePosted: params.datePosted,
    $or: [{ validThrough: null }, { validThrough: { $exists: false } }],
  };
}

export function buildLegacyValidityWriteUpdate(proposedValidThrough: Date): {
  $set: { validThrough: Date };
} {
  return { $set: { validThrough: proposedValidThrough } };
}

export type RollbackPlan =
  | {
      kind: 'unset';
      filter: Record<string, unknown>;
      update: { $unset: { validThrough: '' } };
    }
  | {
      kind: 'restore';
      filter: Record<string, unknown>;
      update: { $set: { validThrough: Date } };
    };

/**
 * Rollback only if current validThrough still equals the value written by this backfill.
 * If the field was originally absent/null, unset; otherwise restore prior Date.
 */
export function buildLegacyValidityRollbackPlan(params: {
  jobId: unknown;
  writtenValidThrough: Date;
  previousValidThrough: Date | null;
  previousWasAbsent: boolean;
}): RollbackPlan {
  const matchWritten = {
    _id: params.jobId,
    validThrough: params.writtenValidThrough,
  };

  if (params.previousWasAbsent || params.previousValidThrough == null) {
    return {
      kind: 'unset',
      filter: matchWritten,
      update: { $unset: { validThrough: '' } },
    };
  }

  return {
    kind: 'restore',
    filter: matchWritten,
    update: { $set: { validThrough: params.previousValidThrough } },
  };
}

export function isProposedChange(
  c: LegacyBackfillClassification,
): c is LegacyBackfillClassification & {
  willUpdate: true;
  proposedValidThrough: Date;
} {
  return c.willUpdate === true && c.proposedValidThrough instanceof Date;
}

export type RecruiterImpactStats = {
  affectedRecruiters: number;
  recruitersWithOneJob: number;
  recruitersWith2to5Jobs: number;
  recruitersWithMoreThan5Jobs: number;
  medianAffectedJobsPerRecruiter: number;
  meanAffectedJobsPerRecruiter: number;
  totalAffectedJobs: number;
  perRecruiter: Array<{
    recruiterId: string;
    cat2: number;
    cat3: number;
    total: number;
  }>;
};

/** Aggregate Cat2+Cat3 impact by recruiter (IDs only). */
export function computeRecruiterImpact(
  classifications: LegacyBackfillClassification[],
): RecruiterImpactStats {
  const map = new Map<string, { cat2: number; cat3: number }>();

  for (const c of classifications) {
    if (!c.willUpdate || !c.recruiterId) continue;
    if (c.category !== 'cat2_young_legacy' && c.category !== 'cat3_grace_campaign') {
      continue;
    }
    const row = map.get(c.recruiterId) ?? { cat2: 0, cat3: 0 };
    if (c.category === 'cat2_young_legacy') row.cat2++;
    else row.cat3++;
    map.set(c.recruiterId, row);
  }

  const perRecruiter = [...map.entries()]
    .map(([recruiterId, v]) => ({
      recruiterId,
      cat2: v.cat2,
      cat3: v.cat3,
      total: v.cat2 + v.cat3,
    }))
    .sort((a, b) => b.total - a.total || a.recruiterId.localeCompare(b.recruiterId));

  const totals = perRecruiter.map((r) => r.total).sort((a, b) => a - b);
  const sum = totals.reduce((a, b) => a + b, 0);
  const median =
    totals.length === 0
      ? 0
      : totals.length % 2 === 1
        ? totals[(totals.length - 1) / 2]
        : (totals[totals.length / 2 - 1] + totals[totals.length / 2]) / 2;

  return {
    affectedRecruiters: perRecruiter.length,
    recruitersWithOneJob: totals.filter((n) => n === 1).length,
    recruitersWith2to5Jobs: totals.filter((n) => n >= 2 && n <= 5).length,
    recruitersWithMoreThan5Jobs: totals.filter((n) => n > 5).length,
    medianAffectedJobsPerRecruiter: median,
    meanAffectedJobsPerRecruiter:
      totals.length === 0 ? 0 : Math.round((sum / totals.length) * 100) / 100,
    totalAffectedJobs: sum,
    perRecruiter,
  };
}
