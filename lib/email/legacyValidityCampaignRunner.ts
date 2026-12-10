/**
 * Minimal production-capable legacy validity campaign runner.
 *
 * Uses existing shared sender / eligibility / poster-email / ledger / quota /
 * F1–F4 controls. Does not call the email provider directly and never accepts
 * an operator-supplied email as the destination.
 *
 * Default usage is dry-run (no ledger claim, budget, tokens, or provider calls).
 */

import {
  CAMPAIGN_DAILY_HARD_CAP,
  ACCOUNT_OPERATIONAL_CEILING,
  ACCOUNT_CRITICAL_RESERVE,
} from '@/lib/email/resendAccountQuota';
import {
  runCampaignSendBatch,
  type CampaignBatchSendSummary,
  type PreparedCampaignSendInput,
  type PreparedCampaignSendOutcome,
} from '@/lib/email/sendLegacyValidityCampaign';
import { resolveCampaignPosterEmail } from '@/lib/email/resolveCampaignPosterEmail';
import { evaluateCat2AnnouncementSendEligibility } from '@/lib/jobs/cat2EligibleJobs';
import { queryCat3EligibleJobIdsForRecruiter } from '@/lib/jobs/cat3EligibleJobs';
import {
  assertCampaignSendAuthorized,
  isCampaignGloballyStopped,
  isCampaignSendsEnabled,
  resolveAuthorizedCampaignRecipientCap,
  resolveEffectiveCampaignDailyLimit,
} from '@/lib/email/campaignSendControls';
import { renderCampaignMessagePreview } from '@/lib/email/renderLegacyValidityCampaign';
import {
  LEGACY_VALIDITY_CAMPAIGN_ID,
  buildCampaignDedupeKey,
  buildReminderMessages,
  selectLegacyValidityCampaignAudiences,
  type CampaignWave,
  type DryRunProposedChange,
  type PlannedCampaignMessage,
} from '@/lib/jobs/legacyValidityCampaign';

export {
  CAMPAIGN_DAILY_HARD_CAP,
  ACCOUNT_OPERATIONAL_CEILING,
  ACCOUNT_CRITICAL_RESERVE,
  LEGACY_VALIDITY_CAMPAIGN_ID,
};

export const CAMPAIGN_RUN_CONFIRM_ENV = 'CAMPAIGN_RUN_CONFIRM';
export const CAMPAIGN_RUN_CONFIRM_VALUE = 'SEND';

export type CampaignRunnerMode = 'dry-run' | 'send';

export type CampaignRunnerExclusionReason =
  | 'wrong_wave_for_audience'
  | 'cat2_no_jobs'
  | 'cat2_excluded_has_cat3'
  | 'cat2_lookup_failed'
  | 'cat3_no_jobs'
  | 'cat3_lookup_failed'
  | 'poster_email_failed'
  | 'poster_id_invalid'
  | 'already_terminal_skipped';

export type CampaignRunnerSummary = {
  mode: CampaignRunnerMode;
  wave: CampaignWave;
  campaignId: string;
  environmentLabel: string;
  candidatesExamined: number;
  candidateCountTotal: number;
  eligibleCount: number;
  exclusionsByReason: Record<string, number>;
  suppressedCount: number;
  submittedCount: number;
  failedCount: number;
  uncertainCount: number;
  skippedCount: number;
  deferredCount: number;
  processedCount: number;
  batchSizeRequested: number | null;
  batchSizeEffective: number;
  dailyLimitEffective: number | null;
  authorizedRecipientCap: number;
  campaignDailyHardCap: number;
  accountOperationalCeiling: number;
  accountCriticalReserve: number;
  emergencyStopActive: boolean | null;
  campaignSendsEnabled: boolean;
  stoppedReason?: string;
  /** Present only after a real send batch. */
  sendSummary?: Pick<
    CampaignBatchSendSummary,
    'processed' | 'submitted' | 'skipped' | 'deferred' | 'uncertain' | 'failed' | 'stoppedReason'
  >;
};

export type CampaignRunnerCandidate = {
  recruiterId: string;
  planningJobIds: string[];
};

export type CampaignRunnerDeps = {
  evaluateCat2: typeof evaluateCat2AnnouncementSendEligibility;
  queryCat3Ids: typeof queryCat3EligibleJobIdsForRecruiter;
  resolvePosterEmail: typeof resolveCampaignPosterEmail;
  assertAuthorized: typeof assertCampaignSendAuthorized;
  isGloballyStopped: typeof isCampaignGloballyStopped;
  isSendsEnabled: typeof isCampaignSendsEnabled;
  runBatch: typeof runCampaignSendBatch;
  resolveDailyLimit: typeof resolveEffectiveCampaignDailyLimit;
  resolveCap: typeof resolveAuthorizedCampaignRecipientCap;
  now: () => Date;
};

const defaultDeps: CampaignRunnerDeps = {
  evaluateCat2: evaluateCat2AnnouncementSendEligibility,
  queryCat3Ids: queryCat3EligibleJobIdsForRecruiter,
  resolvePosterEmail: resolveCampaignPosterEmail,
  assertAuthorized: assertCampaignSendAuthorized,
  isGloballyStopped: isCampaignGloballyStopped,
  isSendsEnabled: isCampaignSendsEnabled,
  runBatch: runCampaignSendBatch,
  resolveDailyLimit: resolveEffectiveCampaignDailyLimit,
  resolveCap: resolveAuthorizedCampaignRecipientCap,
  now: () => new Date(),
};

function bump(map: Record<string, number>, key: string): void {
  map[key] = (map[key] ?? 0) + 1;
}

/**
 * Build wave candidates from classification proposed rows (planning population).
 * Send-time eligibility is re-checked later; this only selects planning posters.
 */
export function selectWaveCandidatesFromProposed(
  proposed: DryRunProposedChange[],
  wave: CampaignWave,
): { candidates: CampaignRunnerCandidate[]; planningStats: Record<string, number> } {
  const audiences = selectLegacyValidityCampaignAudiences(proposed);
  const planningStats = {
    audienceARecruiters: audiences.stats.audienceARecruiters,
    audienceBRecruiters: audiences.stats.audienceBRecruiters,
    audienceBAlsoCat2Jobs: audiences.stats.audienceBAlsoCat2Jobs,
  };

  if (wave === 'announcement') {
    return {
      candidates: audiences.audienceA.map((b) => ({
        recruiterId: b.recruiterId,
        planningJobIds: b.cat2Jobs.map((j) => j.jobId),
      })),
      planningStats,
    };
  }

  if (wave === 'cat3_confirm') {
    return {
      candidates: audiences.audienceB.map((b) => ({
        recruiterId: b.recruiterId,
        planningJobIds: b.cat3Jobs.map((j) => j.jobId),
      })),
      planningStats,
    };
  }

  // Reminder planning: same Cat3 posters; outstanding jobs re-queried at send.
  const reminders = buildReminderMessages(audiences, []);
  return {
    candidates: reminders.map((m) => ({
      recruiterId: m.recruiterId,
      planningJobIds: m.cat3JobIds,
    })),
    planningStats,
  };
}

export function assertSendModeAuthorized(params: {
  argv: string[];
  env: NodeJS.ProcessEnv;
}): void {
  if (!params.argv.includes('--send')) {
    throw new Error('Send mode requires the --send flag.');
  }
  if (params.env[CAMPAIGN_RUN_CONFIRM_ENV]?.trim() !== CAMPAIGN_RUN_CONFIRM_VALUE) {
    throw new Error(
      `Send mode requires ${CAMPAIGN_RUN_CONFIRM_ENV}=${CAMPAIGN_RUN_CONFIRM_VALUE}.`,
    );
  }
}

/**
 * Dry-run examination bound only. Send mode must not slice the audience —
 * progression is ledger-driven via runCampaignSendBatch.
 */
export function resolveDryRunExaminationLimit(params: {
  requested?: number;
  authorizedCap: number;
  candidateCount: number;
}): number {
  if (params.requested == null) {
    // Full audience for a complete dry-run report.
    return params.candidateCount;
  }
  if (!Number.isInteger(params.requested) || params.requested < 1) {
    throw new Error('batchSize must be a positive integer');
  }
  if (params.requested > CAMPAIGN_DAILY_HARD_CAP) {
    throw new Error(
      `batchSize ${params.requested} exceeds campaign hard cap (${CAMPAIGN_DAILY_HARD_CAP})`,
    );
  }
  return Math.min(params.requested, params.candidateCount);
}

/** @deprecated Use resolveDryRunExaminationLimit — kept name for older tests. */
export function resolveRunnerBatchSize(params: {
  requested?: number;
  authorizedCap: number;
}): number {
  const hard = Math.min(CAMPAIGN_DAILY_HARD_CAP, params.authorizedCap);
  if (params.requested == null) return hard;
  if (!Number.isInteger(params.requested) || params.requested < 1) {
    throw new Error('batchSize must be a positive integer');
  }
  if (params.requested > hard) {
    throw new Error(
      `batchSize ${params.requested} exceeds campaign hard cap / authorized cap (${hard})`,
    );
  }
  return params.requested;
}

function buildAnnouncementContent(recruiterId: string): {
  subject: string;
  html: string;
  text: string;
} {
  const message: PlannedCampaignMessage = {
    wave: 'announcement',
    recruiterId,
    dedupeKey: buildCampaignDedupeKey({
      campaignId: LEGACY_VALIDITY_CAMPAIGN_ID,
      wave: 'announcement',
      recruiterId,
    }),
    jobIds: [],
    cat3JobIds: [],
  };
  const rendered = renderCampaignMessagePreview({ message });
  return {
    subject: rendered.subject,
    html: rendered.html,
    text: rendered.text,
  };
}

export function buildPreparedSendItem(params: {
  wave: CampaignWave;
  recruiterId: string;
  dailyLimit?: number;
}): PreparedCampaignSendInput {
  const base: PreparedCampaignSendInput = {
    wave: params.wave,
    recruiterId: params.recruiterId,
    // Never pass recruiterEmail — shared sender resolves User.email.
    userId: params.recruiterId,
    // Fixed campaign ID only — never accept a caller override.
    campaignId: LEGACY_VALIDITY_CAMPAIGN_ID,
    dailyLimit: params.dailyLimit,
  };
  if (params.wave === 'announcement') {
    const content = buildAnnouncementContent(params.recruiterId);
    return { ...base, ...content };
  }
  // Cat3 content + tokens are prepared under claim inside the shared sender.
  return base;
}

/**
 * Read-only dry-run evaluation for one poster. Never claims ledger / quota / tokens.
 */
export async function evaluateCandidateForDryRun(params: {
  wave: CampaignWave;
  recruiterId: string;
  deps?: Partial<CampaignRunnerDeps>;
}): Promise<
  | { ok: true }
  | { ok: false; reason: CampaignRunnerExclusionReason; code?: string }
> {
  const deps = { ...defaultDeps, ...params.deps };
  const recruiterId = params.recruiterId?.trim() ?? '';
  if (!recruiterId) {
    return { ok: false, reason: 'poster_id_invalid' };
  }

  if (params.wave === 'announcement') {
    const cat2 = await deps.evaluateCat2({ recruiterId, now: deps.now() });
    if (!cat2.ok) {
      if (cat2.code === 'CAT2_EXCLUDED_HAS_CAT3') {
        return { ok: false, reason: 'cat2_excluded_has_cat3', code: cat2.code };
      }
      if (cat2.code === 'CAT2_ELIGIBILITY_LOOKUP_FAILED') {
        return { ok: false, reason: 'cat2_lookup_failed', code: cat2.code };
      }
      if (cat2.code === 'POSTER_ID_INVALID') {
        return { ok: false, reason: 'poster_id_invalid', code: cat2.code };
      }
      return { ok: false, reason: 'cat2_no_jobs', code: cat2.code };
    }
  } else {
    try {
      const ids = await deps.queryCat3Ids({
        recruiterId,
        now: deps.now(),
      });
      if (ids.length === 0) {
        return { ok: false, reason: 'cat3_no_jobs' };
      }
    } catch {
      return { ok: false, reason: 'cat3_lookup_failed' };
    }
  }

  const email = await deps.resolvePosterEmail({ recruiterId });
  if (!email.ok) {
    return {
      ok: false,
      reason: 'poster_email_failed',
      code: email.code,
    };
  }

  return { ok: true };
}

export async function runLegacyValidityCampaign(params: {
  mode: CampaignRunnerMode;
  wave: CampaignWave;
  proposedChanges: DryRunProposedChange[];
  /** Dry-run only: optional examination bound. Forbidden for send mode. */
  batchSize?: number;
  dailyLimit?: number;
  environmentLabel: string;
  /** When false, dry-run skips per-candidate DB evaluation (planning counts only). */
  evaluateEligibility?: boolean;
  deps?: Partial<CampaignRunnerDeps>;
}): Promise<CampaignRunnerSummary> {
  const deps = { ...defaultDeps, ...params.deps };
  const campaignId = LEGACY_VALIDITY_CAMPAIGN_ID;
  const authorizedCap = deps.resolveCap();

  if (params.mode === 'send' && params.batchSize != null) {
    throw new Error(
      'Send mode refuses --batch-size / batchSize. Progression is ledger-driven across the full deterministic audience; pilot/budget/quota stop the shared batch sender.',
    );
  }

  const limitResolved = deps.resolveDailyLimit(params.dailyLimit);
  if (!limitResolved.ok) {
    throw new Error(limitResolved.error);
  }

  const { candidates } = selectWaveCandidatesFromProposed(
    params.proposedChanges,
    params.wave,
  );

  const exclusionsByReason: Record<string, number> = {};

  // Send mode: always the full deterministic list (ledger skips terminals).
  // Dry-run: may optionally bound examination via batchSize.
  const examineList =
    params.mode === 'send'
      ? candidates
      : candidates.slice(
          0,
          resolveDryRunExaminationLimit({
            requested: params.batchSize,
            authorizedCap,
            candidateCount: candidates.length,
          }),
        );

  const planningOnly =
    params.mode === 'dry-run' && params.evaluateEligibility === false;

  const summary: CampaignRunnerSummary = {
    mode: params.mode,
    wave: params.wave,
    campaignId,
    environmentLabel: params.environmentLabel,
    candidatesExamined: examineList.length,
    candidateCountTotal: candidates.length,
    eligibleCount: 0,
    exclusionsByReason,
    suppressedCount: 0,
    submittedCount: 0,
    failedCount: 0,
    uncertainCount: 0,
    skippedCount: 0,
    deferredCount: 0,
    processedCount: 0,
    batchSizeRequested: params.batchSize ?? null,
    batchSizeEffective: examineList.length,
    dailyLimitEffective: limitResolved.dailyLimit,
    authorizedRecipientCap: authorizedCap,
    campaignDailyHardCap: CAMPAIGN_DAILY_HARD_CAP,
    accountOperationalCeiling: ACCOUNT_OPERATIONAL_CEILING,
    accountCriticalReserve: ACCOUNT_CRITICAL_RESERVE,
    // Planning-only never checks the DB stop latch — leave null (unknown).
    emergencyStopActive: null,
    // Env-only flag (not DB-backed).
    campaignSendsEnabled: deps.isSendsEnabled(),
  };

  if (planningOnly) {
    summary.eligibleCount = examineList.length;
    summary.stoppedReason = 'dry_run_planning_only';
    return summary;
  }

  // Gate visibility (read-only). Requires the pinned audit/write URI via connectDB.
  // Never run this branch for planning-only (no Mongo URI selected).
  try {
    summary.emergencyStopActive = await deps.isGloballyStopped();
  } catch {
    summary.emergencyStopActive = true;
  }

  if (params.mode === 'dry-run') {
    for (const c of examineList) {
      const result = await evaluateCandidateForDryRun({
        wave: params.wave,
        recruiterId: c.recruiterId,
        deps,
      });
      if (result.ok) {
        summary.eligibleCount += 1;
      } else {
        bump(exclusionsByReason, result.reason);
      }
    }
    summary.stoppedReason = 'dry_run_complete';
    return summary;
  }

  // --- send mode ---
  if (summary.emergencyStopActive) {
    summary.stoppedReason = 'campaign_stopped';
    return summary;
  }

  const auth = await deps.assertAuthorized({ wave: params.wave });
  if (!auth.ok) {
    summary.stoppedReason = auth.reason;
    summary.failedCount = 0;
    return summary;
  }

  // Pre-filter ineligible posters (read-only). Does not claim/budget.
  // Still re-checked inside shared sender. Full audience is enqueued so
  // subsequent runs progress past terminal ledger entries.
  const sendItems: PreparedCampaignSendInput[] = [];
  for (const c of examineList) {
    const pre = await evaluateCandidateForDryRun({
      wave: params.wave,
      recruiterId: c.recruiterId,
      deps,
    });
    if (!pre.ok) {
      bump(exclusionsByReason, pre.reason);
      continue;
    }
    summary.eligibleCount += 1;
    sendItems.push(
      buildPreparedSendItem({
        wave: params.wave,
        recruiterId: c.recruiterId,
        dailyLimit: limitResolved.dailyLimit,
      }),
    );
  }

  if (sendItems.length === 0) {
    summary.stoppedReason = 'no_eligible_recipients';
    return summary;
  }

  // Guard: every item must carry the fixed campaign ID.
  for (const item of sendItems) {
    if (item.campaignId !== LEGACY_VALIDITY_CAMPAIGN_ID) {
      throw new Error('Refused: prepared send item campaignId mismatch');
    }
  }

  const sendSummary = await deps.runBatch({
    items: sendItems,
    campaignId: LEGACY_VALIDITY_CAMPAIGN_ID,
    dailyLimit: limitResolved.dailyLimit,
    now: deps.now(),
  });

  summary.processedCount = sendSummary.processed;
  summary.submittedCount = sendSummary.submitted;
  summary.skippedCount = sendSummary.skipped;
  summary.deferredCount = sendSummary.deferred;
  summary.uncertainCount = sendSummary.uncertain;
  summary.failedCount = sendSummary.failed;
  summary.stoppedReason = sendSummary.stoppedReason;
  summary.sendSummary = {
    processed: sendSummary.processed,
    submitted: sendSummary.submitted,
    skipped: sendSummary.skipped,
    deferred: sendSummary.deferred,
    uncertain: sendSummary.uncertain,
    failed: sendSummary.failed,
    stoppedReason: sendSummary.stoppedReason,
  };

  // Attribute suppressions from outcomes without logging emails.
  for (const outcome of sendSummary.results) {
    if (!outcome.ok && outcome.status === 'skipped_suppressed') {
      summary.suppressedCount += 1;
    }
  }

  return summary;
}

/** Stable dedupe key helper for tests / reporting — fixed campaign ID only. */
export function runnerDedupeKey(wave: CampaignWave, recruiterId: string): string {
  return buildCampaignDedupeKey({
    campaignId: LEGACY_VALIDITY_CAMPAIGN_ID,
    wave,
    recruiterId,
  });
}

/** Safe console summary — no emails / PII. */
export function formatCampaignRunnerSummary(summary: CampaignRunnerSummary): string {
  return JSON.stringify(
    {
      mode: summary.mode,
      wave: summary.wave,
      campaignId: summary.campaignId,
      environmentLabel: summary.environmentLabel,
      candidatesExamined: summary.candidatesExamined,
      candidateCountTotal: summary.candidateCountTotal,
      eligibleCount: summary.eligibleCount,
      exclusionsByReason: summary.exclusionsByReason,
      suppressedCount: summary.suppressedCount,
      submittedCount: summary.submittedCount,
      failedCount: summary.failedCount,
      uncertainCount: summary.uncertainCount,
      skippedCount: summary.skippedCount,
      deferredCount: summary.deferredCount,
      processedCount: summary.processedCount,
      batchSizeEffective: summary.batchSizeEffective,
      dailyLimitEffective: summary.dailyLimitEffective,
      authorizedRecipientCap: summary.authorizedRecipientCap,
      campaignDailyHardCap: summary.campaignDailyHardCap,
      accountOperationalCeiling: summary.accountOperationalCeiling,
      accountCriticalReserve: summary.accountCriticalReserve,
      emergencyStopActive: summary.emergencyStopActive,
      campaignSendsEnabled: summary.campaignSendsEnabled,
      stoppedReason: summary.stoppedReason,
    },
    null,
    2,
  );
}

export type { PreparedCampaignSendOutcome };
