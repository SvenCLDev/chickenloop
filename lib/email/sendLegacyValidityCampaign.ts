/**
 * Phase 3C.4.2 / Q1-B2 — Campaign email helpers + ledger-integrated send path.
 *
 * Preference treatment (does not change the global preference system):
 * - Cat3 confirmation + reminder → CRITICAL_TRANSACTIONAL category (unchanged
 *   globally), but F3 enforces recruiter `applicationUpdates` via a
 *   campaign-specific check before budget/Resend.
 * - Cat2-only announcement → IMPORTANT_TRANSACTIONAL (informational; respects
 *   applicationUpdates opt-out via canSendEmail).
 *
 * Live token creation remains gated via `sendLegacyValidityCampaignMessage`.
 * Prepared content is sent through `executePreparedCampaignLedgerSend` /
 * `runCampaignSendBatch` with `explicitQuotaClass: 'campaign'`.
 *
 * Recipient `to:` is always resolved from the poster User (`recruiterId` /
 * `job.recruiter`) via `resolveCampaignPosterEmail` — never from a caller-supplied
 * email fallback or Company.ownerRecruiter.
 */

import {
  sendEmail,
  EmailCategory,
  isProviderAcceptedSendResult,
  type SendEmailResult,
} from '@/lib/email';
import {
  LEGACY_VALIDITY_CAMPAIGN_TOKEN_EXPIRES_AT,
  LEGACY_VALIDITY_CAMPAIGN_ID,
  buildCampaignDedupeKey,
  getLegacyValidityCampaignEmailCategory,
  type CampaignWave,
} from '@/lib/jobs/legacyValidityCampaign';
import {
  acquireCampaignSubmissionFence,
  guardCampaignProviderSubmission,
  markCampaignLedgerFailed,
  markCampaignLedgerSubmitted,
  markCampaignLedgerUncertain,
  prepareCampaignSendAttempt,
  sanitizeLedgerError,
} from '@/lib/email/campaignEmailLedger';
import {
  assertCampaignSendAuthorized,
  mapGateReasonToSendCode,
  resolveEffectiveCampaignDailyLimit,
} from '@/lib/email/campaignSendControls';
import { prepareCat3DigestEmailUnderClaim } from '@/lib/email/prepareCat3CampaignEmail';
import { isEmailSuppressedForCampaignSend } from '@/lib/email/recruiterEmailHealth';
import {
  evaluateCat3CampaignApplicationUpdates,
  isLegacyValidityCat3PreferenceWave,
} from '@/lib/email/legacyValidityCampaignPreferences';
import { resolveCampaignPosterEmail } from '@/lib/email/resolveCampaignPosterEmail';
import { evaluateCat2AnnouncementSendEligibility } from '@/lib/jobs/cat2EligibleJobs';
import CampaignEmailLedger from '@/models/CampaignEmailLedger';

const CATEGORY_MAP = {
  critical_transactional: EmailCategory.CRITICAL_TRANSACTIONAL,
  important_transactional: EmailCategory.IMPORTANT_TRANSACTIONAL,
} as const;

export const LEGACY_VALIDITY_CAMPAIGN_EVENT = {
  announcement: 'job_validity_campaign_announcement',
  cat3Confirm: 'job_validity_campaign_cat3',
  cat3Reminder: 'job_validity_campaign_cat3_reminder',
} as const;

export function campaignEventTypeForWave(wave: CampaignWave): string {
  if (wave === 'announcement') return LEGACY_VALIDITY_CAMPAIGN_EVENT.announcement;
  if (wave === 'cat3_reminder') return LEGACY_VALIDITY_CAMPAIGN_EVENT.cat3Reminder;
  return LEGACY_VALIDITY_CAMPAIGN_EVENT.cat3Confirm;
}

/** Absolute expiry for every Cat3 kickoff/reminder confirmation token. */
export const CAMPAIGN_CONFIRM_TOKEN_EXPIRES_AT =
  LEGACY_VALIDITY_CAMPAIGN_TOKEN_EXPIRES_AT;

export function resolveCampaignEmailCategory(wave: CampaignWave): EmailCategory {
  return CATEGORY_MAP[getLegacyValidityCampaignEmailCategory(wave)];
}

export type LiveCampaignSendRequest = {
  wave: CampaignWave;
  recruiterId: string;
  /** @deprecated Ignored — live entrypoint remains hard-refused. */
  recruiterEmail?: string;
};

/**
 * Live send remains hard-refused (token mint + unprepared entrypoint).
 * Use `executePreparedCampaignLedgerSend` / `runCampaignSendBatch` for the
 * quota-aware ledger path once content is prepared under an approved window.
 */
export async function sendLegacyValidityCampaignMessage(
  _request?: LiveCampaignSendRequest,
): Promise<never> {
  void _request;
  throw new Error(
    'Phase 3C.4.4 refuses live campaign sends. Await explicit post-audit approval before token creation + Resend delivery. Use absolute expiresAt, campaignEmailLedger budgetHeld, assertCampaignSendAllowed, executePreparedCampaignLedgerSend, and SDK idempotencyKey.',
  );
}

export type PreparedCampaignSendInput = {
  wave: CampaignWave;
  /** Poster identity (`job.recruiter`). Authoritative recipient key. */
  recruiterId: string;
  /**
   * Optional legacy caller email. Compared to the poster User email after
   * normalization; never used as the send target or fallback. Mismatch fails closed.
   */
  recruiterEmail?: string;
  /**
   * Optional; when provided must equal `recruiterId` (no silent substitution).
   * Preference checks and sendEmail userId use the poster `recruiterId`.
   */
  userId?: string;
  /**
   * Ignored for Cat3 waves — eligibility is always queried from Mongo.
   * Optional for announcement / tests only.
   */
  jobIds?: string[];
  /**
   * Required for announcement. For Cat3 waves, subject/html/text are derived
   * server-side from fresh eligibility + real digest token (caller values ignored).
   */
  subject?: string;
  html?: string;
  text?: string;
  recruiterName?: string;
  locale?: string;
  campaignId?: string;
  now?: Date;
  dailyLimit?: number;
};

export type PreparedCampaignSendOutcome =
  | {
      ok: true;
      status: 'submitted';
      dedupeKey: string;
      messageId?: string;
      sendResult: SendEmailResult;
    }
  | {
      ok: false;
      status:
        | 'skipped_terminal'
        | 'skipped_suppressed'
        | 'budget_deferred'
        | 'quota_exhausted'
        | 'uncertain'
        | 'failed'
        | 'claimed_by_other'
        | 'past_deadline'
        | 'no_jobs'
        | 'campaign_disabled'
        | 'cat3_not_approved'
        | 'campaign_stopped'
        | 'pilot_cap';
      dedupeKey?: string;
      code?:
        | SendEmailResult['code']
        | ReturnType<typeof mapGateReasonToSendCode>
        | 'SUBMISSION_FENCE_DENIED'
        | 'POSTER_ID_INVALID'
        | 'POSTER_USERID_MISMATCH'
        | 'POSTER_USER_NOT_FOUND'
        | 'POSTER_EMAIL_MISSING'
        | 'POSTER_EMAIL_INVALID'
        | 'POSTER_EMAIL_MISMATCH'
        | 'POSTER_EMAIL_LOOKUP_FAILED'
        | 'CAT2_NO_QUALIFYING_JOBS'
        | 'CAT2_EXCLUDED_HAS_CAT3'
        | 'CAT2_ELIGIBILITY_LOOKUP_FAILED';
      error?: string;
      /** When true, the batch runner should stop to avoid wasting capacity. */
      stopBatch?: boolean;
      sendResult?: SendEmailResult;
    };

/**
 * Claim ledger + reserve campaign budget, then send through `sendEmail` with
 * `explicitQuotaClass: 'campaign'` and the stable ledger `dedupeKey`.
 *
 * Server-side gates (CAMPAIGN_SENDS_ENABLED, LEGACY_VALIDITY_CAT3_APPROVED for
 * Cat3 waves, global stop, pilot recipient cap) are enforced here per recipient
 * and again inside `sendEmail` before the provider boundary.
 */
export async function executePreparedCampaignLedgerSend(
  input: PreparedCampaignSendInput,
): Promise<PreparedCampaignSendOutcome> {
  const campaignId = input.campaignId ?? LEGACY_VALIDITY_CAMPAIGN_ID;
  const dedupeKey = buildCampaignDedupeKey({
    campaignId,
    wave: input.wave,
    recruiterId: input.recruiterId,
  });

  const auth = await assertCampaignSendAuthorized({ wave: input.wave });
  if (!auth.ok) {
    return {
      ok: false,
      status:
        auth.reason === 'cat3_not_approved'
          ? 'cat3_not_approved'
          : auth.reason === 'campaign_stopped'
            ? 'campaign_stopped'
            : 'campaign_disabled',
      dedupeKey,
      code: mapGateReasonToSendCode(auth.reason),
      error: auth.error,
      stopBatch: true,
    };
  }

  const limitResolved = resolveEffectiveCampaignDailyLimit(input.dailyLimit);
  if (!limitResolved.ok) {
    return {
      ok: false,
      status: 'pilot_cap',
      dedupeKey,
      code: mapGateReasonToSendCode(limitResolved.reason),
      error: limitResolved.error,
      stopBatch: true,
    };
  }

  // Cat2 announcement only: fresh send-time eligibility (planning lists are not proof).
  // Must complete before poster-email resolve, claim/budget, quota, or Resend.
  // Cat3 confirm/reminder use their own prepare-time Cat3 re-query — skip here.
  if (input.wave === 'announcement') {
    const cat2Eligibility = await evaluateCat2AnnouncementSendEligibility({
      recruiterId: input.recruiterId,
      now: input.now,
    });
    if (!cat2Eligibility.ok) {
      return {
        ok: false,
        status: cat2Eligibility.retryable
          ? 'failed'
          : cat2Eligibility.reason === 'no_cat2_jobs'
            ? 'no_jobs'
            : 'skipped_terminal',
        dedupeKey,
        code: cat2Eligibility.code,
        error: cat2Eligibility.error,
      };
    }
  }

  // Authoritative recipient: poster User email for recruiterId (job.recruiter).
  // Must complete before health checks, claim/budget, tokens, quota, or Resend.
  // Caller-supplied recruiterEmail is never the send target (optional mismatch check).
  const posterEmail = await resolveCampaignPosterEmail({
    recruiterId: input.recruiterId,
    suppliedEmail: input.recruiterEmail,
    userId: input.userId,
  });
  if (!posterEmail.ok) {
    return {
      ok: false,
      status: posterEmail.retryable ? 'failed' : 'skipped_terminal',
      dedupeKey,
      code: posterEmail.code,
      error: posterEmail.error,
    };
  }
  const resolvedRecruiterEmail = posterEmail.email;

  // F4: Health suppression before claim ownership must not mutate the ledger.
  // A broad status $nin previously matched `claimed` / `submit_fenced` and could
  // clear another worker's claimId while they submit. Policy and reason text are
  // unchanged; skip without overwrite (same safe pattern as F3 preference opt-out).
  const suppressed = await isEmailSuppressedForCampaignSend(resolvedRecruiterEmail);
  if (suppressed) {
    return {
      ok: false,
      status: 'skipped_suppressed',
      dedupeKey,
      error: 'Recipient suppressed for campaign sends',
    };
  }

  // F3: Cat3 confirm + reminder respect applicationUpdates before claim/budget.
  // Early opt-out must NOT mutate the ledger: a concurrent worker may already hold
  // `claimed` / `submit_fenced` (or account-quota provider_inflight). Overwriting
  // those statuses or clearing claimId would race the submitter. Durable suppress
  // after claim ownership remains via sendEmail → markCampaignLedgerFailed (F1).
  // Preference identity is the poster recruiterId (not a substituted userId).
  if (isLegacyValidityCat3PreferenceWave(input.wave)) {
    const pref = await evaluateCat3CampaignApplicationUpdates(input.recruiterId);
    if (pref.status === 'suppress') {
      return {
        ok: false,
        status: 'skipped_suppressed',
        dedupeKey,
        code: 'EMAIL_SUPPRESSED',
        error: pref.reason,
      };
    }
    if (pref.status === 'fail_closed') {
      // Retryable — do not mark suppressed / submitted.
      return {
        ok: false,
        status: 'failed',
        dedupeKey,
        code: 'PREFERENCE_LOOKUP_FAILED',
        error: pref.reason,
      };
    }
  }

  const existing = await CampaignEmailLedger.findOne({ dedupeKey }).lean();
  if (
    existing &&
    (existing.status === 'submitted' ||
      existing.status === 'delivered' ||
      existing.status === 'sent' ||
      existing.status === 'suppressed' ||
      existing.status === 'uncertain')
  ) {
    return {
      ok: false,
      status: 'skipped_terminal',
      dedupeKey,
      error: `Ledger already ${existing.status}`,
    };
  }

  const prepared = await prepareCampaignSendAttempt({
    campaignId,
    wave: input.wave,
    recruiterId: input.recruiterId,
    jobIds: input.jobIds,
    now: input.now,
    dailyLimit: limitResolved.dailyLimit,
  });

  if (!prepared.ok) {
    if (prepared.reason === 'budget_exhausted') {
      return {
        ok: false,
        status: 'budget_deferred',
        dedupeKey,
        stopBatch: true,
        error: 'Campaign daily budget exhausted',
      };
    }
    if (
      prepared.reason === 'pilot_cap_exceeded' ||
      prepared.reason === 'daily_limit_above_authorized_cap'
    ) {
      return {
        ok: false,
        status: 'pilot_cap',
        dedupeKey,
        code: 'CAMPAIGN_PILOT_CAP',
        stopBatch: true,
        error:
          prepared.reason === 'pilot_cap_exceeded'
            ? 'Campaign pilot/authorized recipient cap exhausted'
            : 'Campaign dailyLimit exceeds authorized recipient cap',
      };
    }
    if (prepared.reason === 'already_sent') {
      return { ok: false, status: 'skipped_terminal', dedupeKey };
    }
    if (prepared.reason === 'past_deadline') {
      return {
        ok: false,
        status: 'past_deadline',
        dedupeKey,
        stopBatch: true,
        error: 'Campaign send deadline passed',
      };
    }
    if (prepared.reason === 'campaign_unauthorized') {
      return {
        ok: false,
        status: 'campaign_stopped',
        dedupeKey,
        code: 'CAMPAIGN_STOPPED',
        stopBatch: true,
        error: 'Campaign sends stopped (global stop latch or CAMPAIGN_SENDS_STOPPED)',
      };
    }
    if (prepared.reason === 'no_jobs') {
      return { ok: false, status: 'no_jobs', dedupeKey };
    }
    return {
      ok: false,
      status: 'claimed_by_other',
      dedupeKey,
      error: prepared.reason,
    };
  }

  // Pre-send wall-clock deadline (not caller-supplied input.now). sendEmail also
  // enforces the deadline inside markProviderInflight via Mongo $$NOW.
  try {
    guardCampaignProviderSubmission(new Date());
  } catch (deadlineError: unknown) {
    const message =
      deadlineError instanceof Error
        ? deadlineError.message
        : 'Campaign send deadline passed';
    await markCampaignLedgerFailed({
      dedupeKey: prepared.dedupeKey,
      claimId: prepared.claimId,
      errorCode: 'PAST_DEADLINE',
      errorMessage: message,
      releaseBudgetIfPreSubmit: true,
      status: 'failed',
    });
    return {
      ok: false,
      status: 'past_deadline',
      dedupeKey: prepared.dedupeKey,
      stopBatch: true,
      error: message,
    };
  }

  let subject = input.subject;
  let html = input.html;
  let text = input.text;
  let cat3DigestTokenId: string | null = null;

  if (input.wave === 'cat3_confirm' || input.wave === 'cat3_reminder') {
    // Production Cat3 path: wall-clock eligibility only (no caller `now`).
    const content = await prepareCat3DigestEmailUnderClaim({
      dedupeKey: prepared.dedupeKey,
      claimId: prepared.claimId,
      wave: input.wave,
      recruiterId: input.recruiterId,
      recruiterName: input.recruiterName,
      locale: input.locale,
    });
    if (!content.ok) {
      if (content.reason === 'no_jobs') {
        await markCampaignLedgerFailed({
          dedupeKey: prepared.dedupeKey,
          claimId: prepared.claimId,
          errorCode: 'NO_OUTSTANDING_JOBS',
          errorMessage: 'No eligible Cat3 jobs at prepare/mint time',
          releaseBudgetIfPreSubmit: true,
          status: 'failed',
        });
        return {
          ok: false,
          status: 'no_jobs',
          dedupeKey: prepared.dedupeKey,
          error: content.error ?? 'No eligible Cat3 jobs',
        };
      }
      await markCampaignLedgerFailed({
        dedupeKey: prepared.dedupeKey,
        claimId: prepared.claimId,
        errorCode: content.reason.toUpperCase(),
        errorMessage: content.error ?? content.reason,
        releaseBudgetIfPreSubmit: true,
        status: 'failed',
      });
      return {
        ok: false,
        status: 'failed',
        dedupeKey: prepared.dedupeKey,
        error: content.error ?? content.reason,
      };
    }
    subject = content.content.subject;
    html = content.content.html;
    text = content.content.text;
    cat3DigestTokenId = content.content.digestTokenId;

    // Submission fence: only the worker owning claim + linked digest token may
    // call the provider. A stale worker that lost reclaim must stop here.
    const fence = await acquireCampaignSubmissionFence({
      dedupeKey: prepared.dedupeKey,
      claimId: prepared.claimId,
      digestTokenId: cat3DigestTokenId,
    });
    if (!fence.ok) {
      await markCampaignLedgerFailed({
        dedupeKey: prepared.dedupeKey,
        claimId: prepared.claimId,
        errorCode: 'SUBMISSION_FENCE_DENIED',
        errorMessage:
          'Lost ledger claim or digest token ownership before provider submit',
        releaseBudgetIfPreSubmit: true,
        status: 'failed',
      });
      return {
        ok: false,
        status: 'claimed_by_other',
        dedupeKey: prepared.dedupeKey,
        code: 'SUBMISSION_FENCE_DENIED',
        error:
          'Lost ledger claim or digest token ownership before provider submit',
      };
    }
  } else if (!subject || (!html && !text)) {
    await markCampaignLedgerFailed({
      dedupeKey: prepared.dedupeKey,
      claimId: prepared.claimId,
      errorCode: 'MISSING_CONTENT',
      errorMessage: 'Announcement send requires subject and html or text',
      releaseBudgetIfPreSubmit: true,
      status: 'failed',
    });
    return {
      ok: false,
      status: 'failed',
      dedupeKey: prepared.dedupeKey,
      error: 'Announcement send requires subject and html or text',
    };
  }

  const sendResult = await sendEmail({
    to: resolvedRecruiterEmail,
    subject,
    html,
    text,
    category: resolveCampaignEmailCategory(input.wave),
    eventType: campaignEventTypeForWave(input.wave),
    userId: input.recruiterId,
    dedupeKey: prepared.dedupeKey,
    idempotencyKey: prepared.idempotencyKey,
    explicitQuotaClass: 'campaign',
    enforceCampaignDeadlineAtProviderBoundary: true,
  });

  // Preference / suppress: never treat as provider submission (F1).
  // `success` may still be true for legacy email callers.
  if (
    sendResult.outcome === 'suppressed' ||
    sendResult.code === 'EMAIL_SUPPRESSED'
  ) {
    await markCampaignLedgerFailed({
      dedupeKey: prepared.dedupeKey,
      claimId: prepared.claimId,
      errorCode: 'EMAIL_SUPPRESSED',
      errorMessage:
        sendResult.error ?? 'Email suppressed by recipient preferences',
      releaseBudgetIfPreSubmit: true,
      status: 'suppressed',
    });
    return {
      ok: false,
      status: 'skipped_suppressed',
      dedupeKey: prepared.dedupeKey,
      code: 'EMAIL_SUPPRESSED',
      error: sendResult.error ?? 'Email suppressed by recipient preferences',
      sendResult,
    };
  }

  if (sendResult.code === 'PREFERENCE_LOOKUP_FAILED') {
    await markCampaignLedgerFailed({
      dedupeKey: prepared.dedupeKey,
      claimId: prepared.claimId,
      errorCode: 'PREFERENCE_LOOKUP_FAILED',
      errorMessage:
        sendResult.error ?? 'Failed to load email preferences for Cat3 campaign',
      releaseBudgetIfPreSubmit: true,
      status: 'failed',
    });
    return {
      ok: false,
      status: 'failed',
      dedupeKey: prepared.dedupeKey,
      code: 'PREFERENCE_LOOKUP_FAILED',
      error: sendResult.error,
      sendResult,
    };
  }

  if (isProviderAcceptedSendResult(sendResult)) {
    await markCampaignLedgerSubmitted({
      dedupeKey: prepared.dedupeKey,
      claimId: prepared.claimId,
      providerMessageId: sendResult.messageId ?? null,
      utcBudgetDay: prepared.utcBudgetDay,
      now: input.now,
    });
    return {
      ok: true,
      status: 'submitted',
      dedupeKey: prepared.dedupeKey,
      messageId: sendResult.messageId,
      sendResult,
    };
  }

  if (
    sendResult.code === 'CAMPAIGN_DISABLED' ||
    sendResult.code === 'CAT3_NOT_APPROVED' ||
    sendResult.code === 'CAMPAIGN_STOPPED' ||
    sendResult.code === 'CAMPAIGN_PILOT_CAP'
  ) {
    await markCampaignLedgerFailed({
      dedupeKey: prepared.dedupeKey,
      claimId: prepared.claimId,
      errorCode: sendResult.code,
      errorMessage: sendResult.error ?? 'Campaign send unauthorized',
      releaseBudgetIfPreSubmit: true,
      status: 'failed',
    });
    return {
      ok: false,
      status:
        sendResult.code === 'CAT3_NOT_APPROVED'
          ? 'cat3_not_approved'
          : sendResult.code === 'CAMPAIGN_STOPPED'
            ? 'campaign_stopped'
            : sendResult.code === 'CAMPAIGN_PILOT_CAP'
              ? 'pilot_cap'
              : 'campaign_disabled',
      dedupeKey: prepared.dedupeKey,
      code: sendResult.code,
      stopBatch: true,
      error: sendResult.error,
    };
  }

  if (sendResult.code === 'CAMPAIGN_PAST_DEADLINE') {
    await markCampaignLedgerFailed({
      dedupeKey: prepared.dedupeKey,
      claimId: prepared.claimId,
      errorCode: 'PAST_DEADLINE',
      errorMessage: sendResult.error ?? 'Campaign send deadline passed',
      releaseBudgetIfPreSubmit: true,
      status: 'failed',
    });
    return {
      ok: false,
      status: 'past_deadline',
      dedupeKey: prepared.dedupeKey,
      code: sendResult.code,
      stopBatch: true,
      error: sendResult.error,
    };
  }

  if (sendResult.code === 'QUOTA_EXHAUSTED') {
    await markCampaignLedgerFailed({
      dedupeKey: prepared.dedupeKey,
      claimId: prepared.claimId,
      errorCode: 'QUOTA_EXHAUSTED',
      errorMessage: sendResult.error ?? 'Account/campaign quota exhausted',
      releaseBudgetIfPreSubmit: true,
      status: 'budget_deferred',
    });
    return {
      ok: false,
      status: 'quota_exhausted',
      dedupeKey: prepared.dedupeKey,
      code: sendResult.code,
      error: sendResult.error,
      stopBatch: true,
    };
  }

  if (sendResult.code === 'QUOTA_UNCERTAIN') {
    await markCampaignLedgerUncertain({
      dedupeKey: prepared.dedupeKey,
      claimId: prepared.claimId,
      errorCode: 'QUOTA_UNCERTAIN',
      errorMessage:
        sendResult.error ??
        'Provider outcome uncertain after provider_inflight; awaiting reconciliation',
      providerMessageId: sendResult.messageId ?? null,
      now: input.now,
    });
    return {
      ok: false,
      status: 'uncertain',
      dedupeKey: prepared.dedupeKey,
      code: sendResult.code,
      error: sendResult.error,
    };
  }

  await markCampaignLedgerFailed({
    dedupeKey: prepared.dedupeKey,
    claimId: prepared.claimId,
    errorCode: sendResult.code ?? 'SEND_FAILED',
    errorMessage: sendResult.error ?? 'Campaign send failed',
    releaseBudgetIfPreSubmit:
      sendResult.code === 'QUOTA_DB_UNAVAILABLE' ||
      sendResult.code === 'QUOTA_RESERVE_FAILED' ||
      !sendResult.code,
    status: 'failed',
  });

  return {
    ok: false,
    status: 'failed',
    dedupeKey: prepared.dedupeKey,
    code: sendResult.code,
    error: sanitizeLedgerError(sendResult.error ?? 'Campaign send failed'),
  };
}

export type CampaignBatchItem = PreparedCampaignSendInput;

export type CampaignBatchSendSummary = {
  processed: number;
  submitted: number;
  skipped: number;
  deferred: number;
  uncertain: number;
  failed: number;
  stoppedReason?:
    | 'quota_exhausted'
    | 'budget_exhausted'
    | 'past_deadline'
    | 'campaign_disabled'
    | 'cat3_not_approved'
    | 'campaign_stopped'
    | 'pilot_cap'
    | 'complete';
  results: PreparedCampaignSendOutcome[];
};

/**
 * Sequential batch dispatcher. Stops cleanly on account/campaign quota exhaustion
 * or campaign daily budget exhaustion so remaining capacity is not wasted.
 */
export async function runCampaignSendBatch(params: {
  items: CampaignBatchItem[];
  campaignId?: string;
  now?: Date;
  dailyLimit?: number;
}): Promise<CampaignBatchSendSummary> {
  const summary: CampaignBatchSendSummary = {
    processed: 0,
    submitted: 0,
    skipped: 0,
    deferred: 0,
    uncertain: 0,
    failed: 0,
    results: [],
  };

  for (const item of params.items) {
    const outcome = await executePreparedCampaignLedgerSend({
      ...item,
      campaignId: item.campaignId ?? params.campaignId,
      now: params.now,
      dailyLimit: item.dailyLimit ?? params.dailyLimit,
    });
    summary.processed += 1;
    summary.results.push(outcome);

    if (outcome.ok) {
      summary.submitted += 1;
      continue;
    }

    if (
      outcome.status === 'skipped_terminal' ||
      outcome.status === 'skipped_suppressed' ||
      outcome.status === 'claimed_by_other' ||
      outcome.status === 'no_jobs'
    ) {
      summary.skipped += 1;
      continue;
    }

    if (
      outcome.status === 'budget_deferred' ||
      outcome.status === 'quota_exhausted'
    ) {
      summary.deferred += 1;
      summary.stoppedReason =
        outcome.status === 'quota_exhausted'
          ? 'quota_exhausted'
          : 'budget_exhausted';
      break;
    }

    if (outcome.status === 'past_deadline') {
      summary.failed += 1;
      summary.stoppedReason = 'past_deadline';
      break;
    }

    if (
      outcome.status === 'campaign_disabled' ||
      outcome.status === 'cat3_not_approved' ||
      outcome.status === 'campaign_stopped' ||
      outcome.status === 'pilot_cap'
    ) {
      summary.failed += 1;
      summary.stoppedReason = outcome.status;
      break;
    }

    if (outcome.status === 'uncertain') {
      summary.uncertain += 1;
      continue;
    }

    summary.failed += 1;
  }

  if (!summary.stoppedReason) {
    summary.stoppedReason = 'complete';
  }

  return summary;
}
