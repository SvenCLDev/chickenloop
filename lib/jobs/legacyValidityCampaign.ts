/**
 * Phase 3C.4 / 3C.4.2 — Legacy job-validity campaign audience, batching, and reporting helpers.
 * Pure functions only. No email sends, no token creation, no DB writes.
 */

import {
  LEGACY_VALIDITY_CAMPAIGN_START,
  LEGACY_VALIDITY_GRACE_END,
  LEGACY_VALIDITY_GRACE_DAYS,
  LEGACY_VALIDITY_LAST_CONFIRMATION_DAY_LABEL,
} from '@/lib/jobs/legacyValidityBackfill';

/** Mirrors EmailCategory values without importing lib/email (avoids Mongo side-effects in preview). */
export type CampaignEmailCategoryValue =
  | 'critical_transactional'
  | 'important_transactional';

/** Mirrors JOB_CONFIRM_TOKEN_TTL_DAYS — kept local to avoid loading Mongoose in preview scripts. */
const DEFAULT_JOB_CONFIRM_TOKEN_TTL_DAYS = 14;

/** First reminder wave (UTC calendar date). */
export const LEGACY_VALIDITY_REMINDER_AT = new Date('2026-12-16T00:00:00.000Z');

/**
 * Absolute confirmation-token expiry for kickoff and reminder Cat3 tokens.
 * Same instant as Cat3 validThrough (`LEGACY_VALIDITY_GRACE_END`).
 * Tokens are invalid at or after this instant (`expiresAt <= now`).
 */
export const LEGACY_VALIDITY_CAMPAIGN_TOKEN_EXPIRES_AT = LEGACY_VALIDITY_GRACE_END;

/**
 * Fail-closed campaign send / token-mint window.
 * Independent of JOB_EXPIRY_ENFORCE. Uses the shared absolute deadline constant.
 */
export function isCampaignSendAllowed(now: Date = new Date()): boolean {
  if (!(now instanceof Date) || Number.isNaN(now.getTime())) {
    return false;
  }
  const deadline = LEGACY_VALIDITY_CAMPAIGN_TOKEN_EXPIRES_AT;
  if (!(deadline instanceof Date) || Number.isNaN(deadline.getTime())) {
    return false;
  }
  return now.getTime() < deadline.getTime();
}

export function assertCampaignSendAllowed(now: Date = new Date()): void {
  if (!isCampaignSendAllowed(now)) {
    throw new Error(
      `Campaign send refused: now is at or after absolute deadline ${LEGACY_VALIDITY_CAMPAIGN_TOKEN_EXPIRES_AT.toISOString()}`,
    );
  }
}

/** Stable campaign id for ledger / budget rows. */
export const LEGACY_VALIDITY_CAMPAIGN_ID = 'legacy-validity-2026-12';

/**
 * Operational safety budget (messages per UTC calendar day).
 * Not a verified Resend account quota — enforced by our ledger/budget helpers only.
 */
export const LEGACY_VALIDITY_CAMPAIGN_DAILY_EMAIL_BUDGET = 100;

export type CampaignWave = 'announcement' | 'cat3_confirm' | 'cat3_reminder';

export type DryRunProposedChange = {
  jobId: string;
  recruiterId: string | null;
  companyId?: string | null;
  category: string;
  proposedValidThrough?: string | null;
  datePosted?: string | null;
  closesAt?: string | null;
  reason?: string;
  ageDaysAtCampaignStart?: number | null;
};

export type CampaignJobRef = {
  jobId: string;
  companyId: string | null;
  category: 'cat2_young_legacy' | 'cat3_grace_campaign';
  proposedValidThrough: string | null;
  datePosted: string | null;
  closesAt: string | null;
};

export type CampaignRecruiterBucket = {
  recruiterId: string;
  cat2Jobs: CampaignJobRef[];
  cat3Jobs: CampaignJobRef[];
};

export type CampaignAudiences = {
  audienceA: CampaignRecruiterBucket[];
  audienceB: CampaignRecruiterBucket[];
  excludedJobIds: {
    note: string;
  };
  stats: {
    proposedRows: number;
    recruitersWithProposedJobs: number;
    audienceARecruiters: number;
    audienceACat2Jobs: number;
    audienceBRecruiters: number;
    audienceBCat3Jobs: number;
    audienceBAlsoCat2Jobs: number;
    skippedMissingRecruiterId: number;
    skippedNonCat2Cat3: number;
  };
};

export type PlannedCampaignMessage = {
  wave: CampaignWave;
  recruiterId: string;
  dedupeKey: string;
  jobIds: string[];
  cat3JobIds: string[];
};

export type DeliveryBatch = {
  dayIndex: number;
  sendDateUtc: string;
  messages: PlannedCampaignMessage[];
};

export type CampaignDeliveryPlan = {
  dailyBudget: number;
  waves: {
    wave: CampaignWave;
    messageCount: number;
    batches: DeliveryBatch[];
  }[];
  totalMessages: number;
  totalBatchDays: number;
};

export type CampaignReportSkeleton = {
  announcementRecipients: number;
  cat3ConfirmationRecipients: number;
  reminderRecipients: number;
  emailsSent: number;
  emailsFailed: number;
  jobsConfirmed: number;
  jobsOutstanding: number;
  confirmationRate: number | null;
  notes: string[];
};

/**
 * Preference categories for campaign waves (does not change the global preference system).
 * - Cat3 confirm/reminder: critical_transactional category label (unchanged).
 *   F3 still enforces recruiter `applicationUpdates` via a campaign-specific check
 *   in the Cat3 send path — not by reclassifying CRITICAL globally.
 * - Cat2 announcement: important_transactional — informational; respects applicationUpdates.
 */
export function getLegacyValidityCampaignEmailCategory(
  wave: CampaignWave,
): CampaignEmailCategoryValue {
  if (wave === 'announcement') {
    return 'important_transactional';
  }
  return 'critical_transactional';
}

export function buildCampaignDedupeKey(params: {
  campaignId?: string;
  wave: CampaignWave;
  recruiterId: string;
}): string {
  const campaignId = params.campaignId ?? LEGACY_VALIDITY_CAMPAIGN_ID;
  return `${campaignId}:${params.wave}:${params.recruiterId}`;
}

function asJobRef(row: DryRunProposedChange): CampaignJobRef | null {
  if (!row.jobId || !row.recruiterId) return null;
  if (row.category !== 'cat2_young_legacy' && row.category !== 'cat3_grace_campaign') {
    return null;
  }
  return {
    jobId: row.jobId,
    companyId: row.companyId ?? null,
    category: row.category,
    proposedValidThrough: row.proposedValidThrough ?? null,
    datePosted: row.datePosted ?? null,
    closesAt: row.closesAt ?? null,
  };
}

export function selectLegacyValidityCampaignAudiences(
  proposedChanges: DryRunProposedChange[],
): CampaignAudiences {
  const byRecruiter = new Map<string, CampaignRecruiterBucket>();
  let skippedMissingRecruiterId = 0;
  let skippedNonCat2Cat3 = 0;

  for (const row of proposedChanges) {
    if (!row.recruiterId) {
      skippedMissingRecruiterId++;
      continue;
    }
    const ref = asJobRef(row);
    if (!ref) {
      skippedNonCat2Cat3++;
      continue;
    }
    const bucket = byRecruiter.get(row.recruiterId) ?? {
      recruiterId: row.recruiterId,
      cat2Jobs: [],
      cat3Jobs: [],
    };
    if (ref.category === 'cat2_young_legacy') bucket.cat2Jobs.push(ref);
    else bucket.cat3Jobs.push(ref);
    byRecruiter.set(row.recruiterId, bucket);
  }

  const sortJobs = (jobs: CampaignJobRef[]) =>
    [...jobs].sort((a, b) => a.jobId.localeCompare(b.jobId));

  const audienceA: CampaignRecruiterBucket[] = [];
  const audienceB: CampaignRecruiterBucket[] = [];

  for (const bucket of byRecruiter.values()) {
    const normalized: CampaignRecruiterBucket = {
      recruiterId: bucket.recruiterId,
      cat2Jobs: sortJobs(bucket.cat2Jobs),
      cat3Jobs: sortJobs(bucket.cat3Jobs),
    };
    if (normalized.cat3Jobs.length > 0) audienceB.push(normalized);
    else if (normalized.cat2Jobs.length > 0) audienceA.push(normalized);
  }

  audienceA.sort((a, b) => a.recruiterId.localeCompare(b.recruiterId));
  audienceB.sort((a, b) => a.recruiterId.localeCompare(b.recruiterId));

  return {
    audienceA,
    audienceB,
    excludedJobIds: {
      note: 'Cat1, unpublished, Cat4/Cat5/anomalies are not in proposedChanges and receive no campaign email',
    },
    stats: {
      proposedRows: proposedChanges.length,
      recruitersWithProposedJobs: byRecruiter.size,
      audienceARecruiters: audienceA.length,
      audienceACat2Jobs: audienceA.reduce((n, b) => n + b.cat2Jobs.length, 0),
      audienceBRecruiters: audienceB.length,
      audienceBCat3Jobs: audienceB.reduce((n, b) => n + b.cat3Jobs.length, 0),
      audienceBAlsoCat2Jobs: audienceB.reduce((n, b) => n + b.cat2Jobs.length, 0),
      skippedMissingRecruiterId,
      skippedNonCat2Cat3,
    },
  };
}

export function buildKickoffMessages(audiences: CampaignAudiences): PlannedCampaignMessage[] {
  const announcement: PlannedCampaignMessage[] = audiences.audienceA.map((b) => ({
    wave: 'announcement' as const,
    recruiterId: b.recruiterId,
    dedupeKey: buildCampaignDedupeKey({ wave: 'announcement', recruiterId: b.recruiterId }),
    jobIds: b.cat2Jobs.map((j) => j.jobId),
    cat3JobIds: [],
  }));

  const cat3: PlannedCampaignMessage[] = audiences.audienceB.map((b) => ({
    wave: 'cat3_confirm' as const,
    recruiterId: b.recruiterId,
    dedupeKey: buildCampaignDedupeKey({ wave: 'cat3_confirm', recruiterId: b.recruiterId }),
    jobIds: b.cat3Jobs.map((j) => j.jobId),
    cat3JobIds: b.cat3Jobs.map((j) => j.jobId),
  }));

  return [...cat3, ...announcement];
}

/**
 * Reminder wave: only Cat3 jobs still outstanding (not confirmed).
 * Callers must re-evaluate outstanding job IDs immediately before token creation / send.
 */
export function buildReminderMessages(
  audiences: CampaignAudiences,
  confirmedJobIds: Iterable<string>,
  options?: {
    /** Recruiter IDs or normalized emails suppressed from automated campaign mail */
    suppressedRecruiterIds?: Iterable<string>;
  },
): PlannedCampaignMessage[] {
  const confirmed = new Set(confirmedJobIds);
  const suppressed = new Set(options?.suppressedRecruiterIds ?? []);
  const messages: PlannedCampaignMessage[] = [];

  for (const bucket of audiences.audienceB) {
    if (suppressed.has(bucket.recruiterId)) continue;
    const outstanding = bucket.cat3Jobs
      .map((j) => j.jobId)
      .filter((id) => !confirmed.has(id));
    if (outstanding.length === 0) continue;
    messages.push({
      wave: 'cat3_reminder',
      recruiterId: bucket.recruiterId,
      dedupeKey: buildCampaignDedupeKey({
        wave: 'cat3_reminder',
        recruiterId: bucket.recruiterId,
      }),
      jobIds: outstanding,
      cat3JobIds: outstanding,
    });
  }

  return messages;
}

export function dedupeCampaignMessages(
  messages: PlannedCampaignMessage[],
): PlannedCampaignMessage[] {
  const seen = new Set<string>();
  const out: PlannedCampaignMessage[] = [];
  for (const m of messages) {
    if (seen.has(m.dedupeKey)) continue;
    seen.add(m.dedupeKey);
    out.push(m);
  }
  return out;
}

function addUtcDays(isoDay: Date, days: number): Date {
  return new Date(isoDay.getTime() + days * 24 * 60 * 60 * 1000);
}

export function planCampaignDelivery(params: {
  messages: PlannedCampaignMessage[];
  startDateUtc: Date;
  dailyBudget?: number;
}): CampaignDeliveryPlan {
  const dailyBudget = params.dailyBudget ?? LEGACY_VALIDITY_CAMPAIGN_DAILY_EMAIL_BUDGET;
  const messages = dedupeCampaignMessages(params.messages);

  const byWave = new Map<CampaignWave, PlannedCampaignMessage[]>();
  for (const m of messages) {
    const list = byWave.get(m.wave) ?? [];
    list.push(m);
    byWave.set(m.wave, list);
  }

  const waveOrder: CampaignWave[] = ['cat3_confirm', 'announcement', 'cat3_reminder'];
  const waves: CampaignDeliveryPlan['waves'] = [];
  let dayCursor = 0;
  let totalBatchDays = 0;

  for (const wave of waveOrder) {
    const list = byWave.get(wave) ?? [];
    if (list.length === 0) continue;
    const batches: DeliveryBatch[] = [];
    for (let i = 0; i < list.length; i += dailyBudget) {
      const slice = list.slice(i, i + dailyBudget);
      const sendDate = addUtcDays(params.startDateUtc, dayCursor);
      batches.push({
        dayIndex: dayCursor,
        sendDateUtc: sendDate.toISOString(),
        messages: slice,
      });
      dayCursor += 1;
      totalBatchDays += 1;
    }
    waves.push({ wave, messageCount: list.length, batches });
  }

  return {
    dailyBudget,
    waves,
    totalMessages: messages.length,
    totalBatchDays,
  };
}

export function emptyCampaignReportSkeleton(
  audiences: CampaignAudiences,
  reminderCount: number,
): CampaignReportSkeleton {
  return {
    announcementRecipients: audiences.stats.audienceARecruiters,
    cat3ConfirmationRecipients: audiences.stats.audienceBRecruiters,
    reminderRecipients: reminderCount,
    emailsSent: 0,
    emailsFailed: 0,
    jobsConfirmed: 0,
    jobsOutstanding: audiences.stats.audienceBCat3Jobs,
    confirmationRate: null,
    notes: [
      'Preparation-only skeleton. Live counters require an approved send phase.',
      'Do not store raw tokens in reports.',
      'Do not include recruiter emails in reports.',
      `Cat3 validThrough / token expiry: ${LEGACY_VALIDITY_GRACE_END.toISOString()} (${LEGACY_VALIDITY_GRACE_DAYS} elapsed days from campaign start).`,
      `Last confirmation day (copy): ${LEGACY_VALIDITY_LAST_CONFIRMATION_DAY_LABEL}.`,
      `Operational daily budget: ${LEGACY_VALIDITY_CAMPAIGN_DAILY_EMAIL_BUDGET} (not a verified Resend quota).`,
    ],
  };
}

/**
 * Relative default TTL from campaign start vs absolute campaign token deadline.
 * Campaign sends must pass `expiresAt: LEGACY_VALIDITY_CAMPAIGN_TOKEN_EXPIRES_AT`, not ttlDays.
 */
export function assessCampaignTokenTtl(params?: {
  tokenTtlDays?: number;
  issuedAt?: Date;
  graceEnd?: Date;
}): {
  defaultTtlDays: number;
  issuedAt: string;
  defaultExpiresAt: string;
  graceEnd: string;
  absoluteTokenExpiresAt: string;
  suitable: boolean;
  recommendedExpiresAt: string;
  reason: string;
} {
  const ttl = params?.tokenTtlDays ?? DEFAULT_JOB_CONFIRM_TOKEN_TTL_DAYS;
  const issuedAt = params?.issuedAt ?? LEGACY_VALIDITY_CAMPAIGN_START;
  const graceEnd = params?.graceEnd ?? LEGACY_VALIDITY_GRACE_END;
  const defaultExpiresAt = new Date(issuedAt.getTime() + ttl * 24 * 60 * 60 * 1000);
  const absolute = LEGACY_VALIDITY_CAMPAIGN_TOKEN_EXPIRES_AT;

  // Relative TTL is suitable only if it lands on/after the absolute campaign deadline
  // when issued at campaign start — still prefer absolute expiresAt for multi-day batches.
  const suitable =
    defaultExpiresAt.getTime() >= absolute.getTime() &&
    absolute.getTime() === graceEnd.getTime();

  return {
    defaultTtlDays: ttl,
    issuedAt: issuedAt.toISOString(),
    defaultExpiresAt: defaultExpiresAt.toISOString(),
    graceEnd: graceEnd.toISOString(),
    absoluteTokenExpiresAt: absolute.toISOString(),
    suitable,
    recommendedExpiresAt: absolute.toISOString(),
    reason: suitable
      ? 'Default TTL meets absolute campaign token deadline'
      : `Use absolute expiresAt=${absolute.toISOString()} for all Cat3 kickoff/reminder tokens (not relative ttlDays). Matches Cat3 validThrough / ${LEGACY_VALIDITY_GRACE_DAYS}d from campaign start.`,
  };
}

export {
  LEGACY_VALIDITY_CAMPAIGN_START,
  LEGACY_VALIDITY_GRACE_END,
  LEGACY_VALIDITY_GRACE_DAYS,
  LEGACY_VALIDITY_LAST_CONFIRMATION_DAY_LABEL,
};
