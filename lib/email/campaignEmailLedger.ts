/**
 * Phase 3C.4.4 — Durable campaign email ledger + idempotent daily budget.
 *
 * Budget slot = one attempted-send reservation per logical message (dedupeKey),
 * not confirmed delivery. Hard bounce does not free the slot for another recruiter.
 *
 * Crash semantics:
 * - After reservation, before provider submit: releaseBudgetPreSubmit may free the slot
 *   only when providerSubmittedAt is still null and claimId matches.
 * - After provider submit may have started: do not release; mark submitted/uncertain.
 * - Claim lease expiry alone must NOT release budget (worker may have submitted).
 *
 * Resend idempotency (24h retention) mitigates duplicate accepts; not exactly-once forever.
 * Live send remains refused in sendLegacyValidityCampaignMessage.
 */

import crypto from 'crypto';
import mongoose from 'mongoose';
import CampaignEmailBudgetDay from '@/models/CampaignEmailBudgetDay';
import CampaignEmailLedger, {
  type CampaignEmailLedgerStatus,
  type CampaignEmailLedgerWave,
  type CampaignEmailRecipientCategory,
  type ICampaignEmailLedger,
} from '@/models/CampaignEmailLedger';
import {
  LEGACY_VALIDITY_CAMPAIGN_ID,
  assertCampaignSendAllowed,
  buildCampaignDedupeKey,
  type CampaignWave,
} from '@/lib/jobs/legacyValidityCampaign';
import {
  isCampaignGloballyStopped,
  releasePilotRecipientSlot,
  reservePilotRecipientSlot,
  resolveAuthorizedCampaignRecipientCap,
  resolveEffectiveCampaignDailyLimit,
} from '@/lib/email/campaignSendControls';
import { queryCat3EligibleJobIdsForRecruiter } from '@/lib/jobs/cat3EligibleJobs';
import JobConfirmToken, {
  JOB_CONFIRM_DIGEST_PURPOSE,
} from '@/models/JobConfirmToken';

export const CAMPAIGN_EMAIL_CLAIM_LEASE_MS = 5 * 60 * 1000;

export function utcDayKey(now: Date = new Date()): string {
  return now.toISOString().slice(0, 10);
}

export function sanitizeLedgerError(message: string, maxLen = 240): string {
  return message
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '[redacted-email]')
    .replace(/\/jobs\/confirm\/[A-Za-z0-9_-]+/g, '/jobs/confirm/[redacted-token]')
    .replace(/mongodb(\+srv)?:\/\/[^\s]+/gi, '[redacted-uri]')
    .slice(0, maxLen);
}

export function recipientCategoryForWave(
  wave: CampaignWave,
): CampaignEmailRecipientCategory {
  return wave === 'announcement' ? 'audience_a_cat2_only' : 'audience_b_cat3';
}

function claimAvailableFilter(now: Date): Record<string, unknown> {
  return {
    $or: [
      { claimId: null },
      { claimExpiresAt: null },
      { claimExpiresAt: { $lte: now } },
    ],
  };
}

export async function ensureCampaignLedgerEntry(params: {
  campaignId?: string;
  wave: CampaignWave;
  recruiterId: string;
  jobIds?: string[];
}): Promise<{ entry: ICampaignEmailLedger; created: boolean }> {
  const campaignId = params.campaignId ?? LEGACY_VALIDITY_CAMPAIGN_ID;
  const dedupeKey = buildCampaignDedupeKey({
    campaignId,
    wave: params.wave,
    recruiterId: params.recruiterId,
  });

  if (!mongoose.Types.ObjectId.isValid(params.recruiterId)) {
    throw new Error('Invalid recruiter id');
  }

  try {
    const created = await CampaignEmailLedger.create({
      campaignId,
      wave: params.wave as CampaignEmailLedgerWave,
      recruiterId: new mongoose.Types.ObjectId(params.recruiterId),
      recipientCategory: recipientCategoryForWave(params.wave),
      dedupeKey,
      status: 'pending',
      attemptCount: 0,
      jobIds: params.jobIds ?? [],
      budgetHeld: false,
    });
    return { entry: created, created: true };
  } catch (error: unknown) {
    const code =
      error && typeof error === 'object' && 'code' in error
        ? (error as { code?: number }).code
        : undefined;
    if (code !== 11000) throw error;
    const existing = await CampaignEmailLedger.findOne({ dedupeKey });
    if (!existing) throw error;
    return { entry: existing, created: false };
  }
}

/**
 * Increment daily counter once. Used only when the ledger row does not yet hold a slot.
 */
async function incrementDailyBudgetCounter(params: {
  campaignId: string;
  utcDay: string;
  dailyLimit: number;
}): Promise<number | null> {
  for (let attempt = 0; attempt < 3; attempt++) {
    const updated = await CampaignEmailBudgetDay.findOneAndUpdate(
      {
        campaignId: params.campaignId,
        utcDay: params.utcDay,
        reservedCount: { $lt: params.dailyLimit },
      },
      { $inc: { reservedCount: 1 } },
      { new: true },
    );
    if (updated) return updated.reservedCount;

    const existing = await CampaignEmailBudgetDay.findOne({
      campaignId: params.campaignId,
      utcDay: params.utcDay,
    });
    if (existing && existing.reservedCount >= params.dailyLimit) {
      return null;
    }

    try {
      await CampaignEmailBudgetDay.create({
        campaignId: params.campaignId,
        utcDay: params.utcDay,
        reservedCount: 1,
      });
      return 1;
    } catch (error: unknown) {
      const code =
        error && typeof error === 'object' && 'code' in error
          ? (error as { code?: number }).code
          : undefined;
      if (code !== 11000) throw error;
    }
  }
  return null;
}

/**
 * Idempotent budget reservation for one logical message (dedupeKey).
 * Reclaim / retry reuses budgetHeld — never double-increments.
 */
export async function reserveBudgetForLedgerMessage(params: {
  dedupeKey: string;
  claimId: string;
  campaignId?: string;
  now?: Date;
  dailyLimit?: number;
}): Promise<
  | { ok: true; utcDay: string; reused: boolean; reservedCount?: number }
  | {
      ok: false;
      reason:
        | 'not_found'
        | 'claim_mismatch'
        | 'budget_exhausted'
        | 'already_terminal'
        | 'pilot_cap_exceeded'
        | 'daily_limit_above_authorized_cap';
    }
> {
  const campaignId = params.campaignId ?? LEGACY_VALIDITY_CAMPAIGN_ID;
  const now = params.now ?? new Date();
  const limitResolved = resolveEffectiveCampaignDailyLimit(params.dailyLimit);
  if (!limitResolved.ok) {
    return { ok: false, reason: 'daily_limit_above_authorized_cap' };
  }
  const dailyLimit = limitResolved.dailyLimit;
  const pilotCap = resolveAuthorizedCampaignRecipientCap();
  const utcDay = utcDayKey(now);

  const entry = await CampaignEmailLedger.findOne({ dedupeKey: params.dedupeKey });
  if (!entry) return { ok: false, reason: 'not_found' };
  if (entry.claimId !== params.claimId) return { ok: false, reason: 'claim_mismatch' };
  if (
    entry.status === 'submitted' ||
    entry.status === 'delivered' ||
    entry.status === 'sent' ||
    entry.status === 'suppressed' ||
    entry.status === 'uncertain'
  ) {
    return { ok: false, reason: 'already_terminal' };
  }

  if (entry.budgetHeld === true && entry.utcBudgetDay) {
    return { ok: true, utcDay: entry.utcBudgetDay, reused: true };
  }

  // Lifetime pilot/authorized recipient cap (survives resume/retry via pilotHeld).
  let reservedPilot = false;
  if (entry.pilotHeld !== true) {
    const pilot = await reservePilotRecipientSlot({
      campaignId,
      cap: pilotCap,
    });
    if (!pilot.ok) {
      return { ok: false, reason: 'pilot_cap_exceeded' };
    }
    reservedPilot = true;
  }

  const reservedCount = await incrementDailyBudgetCounter({
    campaignId,
    utcDay,
    dailyLimit,
  });
  if (reservedCount == null) {
    if (reservedPilot) {
      await releasePilotRecipientSlot({ campaignId });
    }
    return { ok: false, reason: 'budget_exhausted' };
  }

  const marked = await CampaignEmailLedger.findOneAndUpdate(
    {
      dedupeKey: params.dedupeKey,
      claimId: params.claimId,
      $or: [{ budgetHeld: false }, { budgetHeld: { $exists: false } }, { budgetHeld: null }],
    },
    {
      $set: {
        budgetHeld: true,
        pilotHeld: true,
        budgetReservedByClaimId: params.claimId,
        utcBudgetDay: utcDay,
      },
    },
    { new: true },
  );

  if (!marked) {
    // Another concurrent path set budgetHeld — release the speculative increment
    // only if we did not win the ledger mark (true double-reserve race).
    const current = await CampaignEmailLedger.findOne({ dedupeKey: params.dedupeKey });
    if (current?.budgetHeld && current.utcBudgetDay) {
      await CampaignEmailBudgetDay.updateOne(
        { campaignId, utcDay, reservedCount: { $gt: 0 } },
        { $inc: { reservedCount: -1 } },
      );
      if (reservedPilot) {
        await releasePilotRecipientSlot({ campaignId });
      }
      return { ok: true, utcDay: current.utcBudgetDay, reused: true };
    }
    await CampaignEmailBudgetDay.updateOne(
      { campaignId, utcDay, reservedCount: { $gt: 0 } },
      { $inc: { reservedCount: -1 } },
    );
    if (reservedPilot) {
      await releasePilotRecipientSlot({ campaignId });
    }
    return { ok: false, reason: 'claim_mismatch' };
  }

  return { ok: true, utcDay, reused: false, reservedCount };
}

/**
 * Release budget only when provider submission never started and claim still owns the row.
 * Never call on lease expiry alone or after uncertain/post-submit outcomes.
 * Stale workers (mismatched claimId / budgetReservedByClaimId) cannot release.
 */
export async function releaseBudgetPreSubmitSafe(params: {
  dedupeKey: string;
  claimId: string;
  campaignId?: string;
}): Promise<boolean> {
  const campaignId = params.campaignId ?? LEGACY_VALIDITY_CAMPAIGN_ID;
  const entry = await CampaignEmailLedger.findOne({
    dedupeKey: params.dedupeKey,
    claimId: params.claimId,
    budgetHeld: true,
    budgetReservedByClaimId: params.claimId,
    providerSubmittedAt: null,
    $or: [{ providerMessageId: null }, { providerMessageId: { $exists: false } }],
  });
  if (!entry?.utcBudgetDay) return false;
  if (
    entry.status === 'submitted' ||
    entry.status === 'delivered' ||
    entry.status === 'sent' ||
    entry.status === 'suppressed' ||
    entry.status === 'uncertain'
  ) {
    return false;
  }

  const day = entry.utcBudgetDay;
  const hadPilot = entry.pilotHeld === true;
  const cleared = await CampaignEmailLedger.findOneAndUpdate(
    {
      dedupeKey: params.dedupeKey,
      claimId: params.claimId,
      budgetHeld: true,
      budgetReservedByClaimId: params.claimId,
      providerSubmittedAt: null,
      utcBudgetDay: day,
    },
    {
      $set: {
        budgetHeld: false,
        pilotHeld: false,
        budgetReservedByClaimId: null,
        utcBudgetDay: null,
      },
    },
    { new: true },
  );
  if (!cleared) return false;

  await CampaignEmailBudgetDay.updateOne(
    { campaignId, utcDay: day, reservedCount: { $gt: 0 } },
    { $inc: { reservedCount: -1 } },
  );
  if (hadPilot) {
    await releasePilotRecipientSlot({ campaignId });
  }
  return true;
}

export async function claimCampaignLedgerEntry(params: {
  dedupeKey: string;
  now?: Date;
  leaseMs?: number;
}): Promise<
  | { ok: true; entry: ICampaignEmailLedger; claimId: string }
  | { ok: false; reason: 'not_found' | 'already_sent' | 'claimed_by_other' }
> {
  const now = params.now ?? new Date();
  const leaseMs = params.leaseMs ?? CAMPAIGN_EMAIL_CLAIM_LEASE_MS;
  const claimId = crypto.randomBytes(16).toString('hex');
  const claimExpiresAt = new Date(now.getTime() + leaseMs);

  const existing = await CampaignEmailLedger.findOne({ dedupeKey: params.dedupeKey });
  if (!existing) return { ok: false, reason: 'not_found' };
  if (
    existing.status === 'submitted' ||
    existing.status === 'delivered' ||
    existing.status === 'sent' ||
    existing.status === 'suppressed' ||
    existing.status === 'uncertain'
  ) {
    return { ok: false, reason: 'already_sent' };
  }

  // Durable submission fence: never reclaim / supersede merely because a lease expired.
  // Provider may still be in flight; recovery is reconciliation — not lease-based reclaim.
  if (existing.status === 'submit_fenced') {
    return { ok: false, reason: 'claimed_by_other' };
  }

  const priorDigestTokenId = existing.digestTokenId
    ? String(existing.digestTokenId)
    : null;

  // Pre-fence only. Clearing digestTokenId forces the new owner to re-prepare;
  // prior unused digest token is superseded.
  const claimed = await CampaignEmailLedger.findOneAndUpdate(
    {
      dedupeKey: params.dedupeKey,
      status: {
        $in: ['pending', 'failed', 'budget_deferred', 'claimed'],
      },
      providerSubmittedAt: null,
      ...claimAvailableFilter(now),
    },
    {
      $set: {
        status: 'claimed',
        claimId,
        claimExpiresAt,
        submissionFenceAt: null,
        digestTokenId: null,
      },
      $inc: { attemptCount: 1 },
    },
    { new: true },
  );

  if (!claimed) return { ok: false, reason: 'claimed_by_other' };

  if (priorDigestTokenId && mongoose.Types.ObjectId.isValid(priorDigestTokenId)) {
    await JobConfirmToken.updateOne(
      {
        _id: new mongoose.Types.ObjectId(priorDigestTokenId),
        purpose: JOB_CONFIRM_DIGEST_PURPOSE,
        usedAt: null,
        confirmSucceeded: { $ne: true },
      },
      {
        $set: {
          usedAt: now,
          confirmSucceeded: false,
          lastErrorCode: 'SUPERSEDED_BY_RECLAIM',
          lastErrorMessage: 'Superseded when another worker reclaimed the ledger',
          claimId: null,
          claimExpiresAt: null,
        },
      },
    );
  }

  return { ok: true, entry: claimed, claimId };
}

/**
 * Extend an active ledger claim lease. Fails if claimId mismatch or lease expired.
 */
export async function renewCampaignLedgerClaim(params: {
  dedupeKey: string;
  claimId: string;
  now?: Date;
  leaseMs?: number;
}): Promise<{ ok: true; claimExpiresAt: Date } | { ok: false; reason: 'claim_mismatch' }> {
  const now = params.now ?? new Date();
  const leaseMs = params.leaseMs ?? CAMPAIGN_EMAIL_CLAIM_LEASE_MS;
  const claimExpiresAt = new Date(now.getTime() + leaseMs);
  const updated = await CampaignEmailLedger.findOneAndUpdate(
    {
      dedupeKey: params.dedupeKey,
      claimId: params.claimId,
      status: { $in: ['claimed', 'submit_fenced'] },
      claimExpiresAt: { $gt: now },
      providerSubmittedAt: null,
    },
    { $set: { claimExpiresAt } },
    { new: true },
  );
  if (!updated?.claimExpiresAt) {
    return { ok: false, reason: 'claim_mismatch' };
  }
  return { ok: true, claimExpiresAt: updated.claimExpiresAt };
}

/**
 * Atomic durable submission fence: only the worker holding the current unexpired
 * claim and owning the currently linked digestTokenId may cross into provider submit.
 *
 * Legal transitions:
 * - claimed → submit_fenced (requires unexpired claim at acquisition instant)
 * - submit_fenced → submit_fenced (same claimId + digestTokenId; durable re-entry —
 *   lease expiry alone does not revoke the fence)
 *
 * After submit_fenced, ordinary reclaim and digest-token supersession are refused.
 * Terminal exits: submit_fenced → submitted | uncertain | failed (owning claim only).
 * There is no automatic lease-based recovery from submit_fenced — fail closed for
 * crash/uncertain outcomes and use existing reconciliation (no blind resend/retoken).
 */
export async function acquireCampaignSubmissionFence(params: {
  dedupeKey: string;
  claimId: string;
  digestTokenId: string;
  now?: Date;
  leaseMs?: number;
}): Promise<
  | { ok: true; claimExpiresAt: Date | null }
  | { ok: false; reason: 'fence_denied' }
> {
  const now = params.now ?? new Date();
  const leaseMs = params.leaseMs ?? CAMPAIGN_EMAIL_CLAIM_LEASE_MS;
  const claimExpiresAt = new Date(now.getTime() + leaseMs);

  if (!mongoose.Types.ObjectId.isValid(params.digestTokenId)) {
    return { ok: false, reason: 'fence_denied' };
  }
  const digestTokenOid = new mongoose.Types.ObjectId(params.digestTokenId);

  const fenced = await CampaignEmailLedger.findOneAndUpdate(
    {
      dedupeKey: params.dedupeKey,
      claimId: params.claimId,
      digestTokenId: digestTokenOid,
      providerSubmittedAt: null,
      $and: [
        {
          $or: [
            { providerMessageId: null },
            { providerMessageId: { $exists: false } },
          ],
        },
        {
          $or: [
            // First crossing: must still hold an unexpired claim.
            { status: 'claimed', claimExpiresAt: { $gt: now } },
            // Already fenced by this claim+token: durable; lease may have expired.
            { status: 'submit_fenced' },
          ],
        },
      ],
    },
    {
      $set: {
        status: 'submit_fenced',
        submissionFenceAt: now,
        claimExpiresAt,
      },
    },
    { new: true },
  );

  if (!fenced) {
    return { ok: false, reason: 'fence_denied' };
  }
  return { ok: true, claimExpiresAt: fenced.claimExpiresAt ?? null };
}

/**
 * Refresh Cat3 jobIds under the current claim from a fresh Mongo eligibility query.
 * Applies to `cat3_confirm` and `cat3_reminder`. Empty set → cancel send.
 *
 * Ignores caller-supplied ID lists. Uses `queryCat3EligibleJobIdsForRecruiter`
 * (poster-based predicate in `lib/jobs/cat3EligibleJobs.ts`, including
 * State A absent/null validThrough and State B exact LEGACY_VALIDITY_GRACE_END).
 *
 * Concurrent refreshes cannot overwrite a newer claim (CAS on claimId + claimed).
 */
export async function refreshCat3EligibleJobIdsFromDatabase(params: {
  dedupeKey: string;
  claimId: string;
  /** @deprecated Ignored — eligibility always uses server wall-clock. */
  now?: Date;
}): Promise<
  | { ok: true; jobIds: string[] }
  | {
      ok: false;
      reason: 'claim_mismatch' | 'no_jobs' | 'not_cat3' | 'not_found';
    }
> {
  void params.now;
  const entry = await CampaignEmailLedger.findOne({ dedupeKey: params.dedupeKey });
  if (!entry) return { ok: false, reason: 'not_found' };
  if (entry.wave !== 'cat3_confirm' && entry.wave !== 'cat3_reminder') {
    return { ok: false, reason: 'not_cat3' };
  }
  if (entry.claimId !== params.claimId) return { ok: false, reason: 'claim_mismatch' };

  // Wall-clock only for closesAt / current eligibility — never caller-supplied now.
  const wallNow = new Date();
  const jobIds = await queryCat3EligibleJobIdsForRecruiter({
    recruiterId: String(entry.recruiterId),
    now: wallNow,
  });

  if (jobIds.length === 0) {
    await CampaignEmailLedger.updateOne(
      {
        dedupeKey: params.dedupeKey,
        claimId: params.claimId,
        status: 'claimed',
      },
      {
        $set: {
          jobIds: [],
          eligibilitySnapshotAt: wallNow,
          status: 'failed',
          lastErrorCode: 'NO_OUTSTANDING_JOBS',
          claimId: null,
          claimExpiresAt: null,
        },
      },
    );
    return { ok: false, reason: 'no_jobs' };
  }

  const updated = await CampaignEmailLedger.findOneAndUpdate(
    {
      dedupeKey: params.dedupeKey,
      claimId: params.claimId,
      status: 'claimed',
    },
    {
      $set: {
        jobIds,
        eligibilitySnapshotAt: wallNow,
      },
    },
    { new: true },
  );
  if (!updated) return { ok: false, reason: 'claim_mismatch' };
  return { ok: true, jobIds };
}

/**
 * @deprecated Prefer {@link refreshCat3EligibleJobIdsFromDatabase}.
 * Ignores `outstandingJobIds` — always queries Mongo under claim.
 */
export async function refreshReminderJobIds(params: {
  dedupeKey: string;
  claimId: string;
  outstandingJobIds?: string[];
  now?: Date;
}): Promise<
  | { ok: true; jobIds: string[] }
  | {
      ok: false;
      reason: 'claim_mismatch' | 'no_jobs' | 'not_reminder' | 'not_found' | 'not_cat3';
    }
> {
  const result = await refreshCat3EligibleJobIdsFromDatabase({
    dedupeKey: params.dedupeKey,
    claimId: params.claimId,
    now: params.now,
  });
  if (!result.ok && result.reason === 'not_cat3') {
    return { ok: false, reason: 'not_reminder' };
  }
  return result;
}

export async function markCampaignLedgerSubmitted(params: {
  dedupeKey: string;
  claimId: string;
  providerMessageId?: string | null;
  utcBudgetDay: string;
  now?: Date;
}): Promise<boolean> {
  const now = params.now ?? new Date();
  const result = await CampaignEmailLedger.updateOne(
    {
      dedupeKey: params.dedupeKey,
      claimId: params.claimId,
      status: { $in: ['claimed', 'submit_fenced'] },
    },
    {
      $set: {
        status: 'submitted',
        sentAt: now,
        providerSubmittedAt: now,
        utcBudgetDay: params.utcBudgetDay,
        budgetHeld: true,
        providerMessageId: params.providerMessageId ?? null,
        claimId: null,
        claimExpiresAt: null,
        submissionFenceAt: null,
        lastErrorCode: null,
        lastErrorMessage: null,
      },
    },
  );
  return (result.modifiedCount ?? 0) > 0;
}

/** @deprecated alias — prefer markCampaignLedgerSubmitted */
export async function markCampaignLedgerSent(params: {
  dedupeKey: string;
  claimId: string;
  providerMessageId?: string | null;
  utcBudgetDay: string;
  now?: Date;
}): Promise<boolean> {
  return markCampaignLedgerSubmitted(params);
}

export async function markCampaignLedgerFailed(params: {
  dedupeKey: string;
  claimId: string;
  errorCode: string;
  errorMessage: string;
  /** Only for definite pre-submit failures with matching claim ownership */
  releaseBudgetIfPreSubmit?: boolean;
  status?: Extract<
    CampaignEmailLedgerStatus,
    'failed' | 'budget_deferred' | 'suppressed'
  >;
}): Promise<void> {
  if (params.releaseBudgetIfPreSubmit) {
    await releaseBudgetPreSubmitSafe({
      dedupeKey: params.dedupeKey,
      claimId: params.claimId,
    });
  }

  await CampaignEmailLedger.updateOne(
    {
      dedupeKey: params.dedupeKey,
      claimId: params.claimId,
      status: { $in: ['claimed', 'submit_fenced'] },
    },
    {
      $set: {
        status: params.status ?? 'failed',
        claimId: null,
        claimExpiresAt: null,
        submissionFenceAt: null,
        lastErrorCode: params.errorCode,
        lastErrorMessage: sanitizeLedgerError(params.errorMessage),
      },
    },
  );
}

/**
 * Post-provider ambiguity: retain campaign budgetHeld; do not auto-resend.
 */
export async function markCampaignLedgerUncertain(params: {
  dedupeKey: string;
  claimId: string;
  errorCode?: string;
  errorMessage: string;
  providerMessageId?: string | null;
  now?: Date;
}): Promise<boolean> {
  const now = params.now ?? new Date();
  const result = await CampaignEmailLedger.updateOne(
    {
      dedupeKey: params.dedupeKey,
      claimId: params.claimId,
      status: { $in: ['claimed', 'submit_fenced'] },
    },
    {
      $set: {
        status: 'uncertain',
        providerSubmittedAt: now,
        budgetHeld: true,
        providerMessageId: params.providerMessageId ?? null,
        claimId: null,
        claimExpiresAt: null,
        submissionFenceAt: null,
        lastErrorCode: params.errorCode ?? 'QUOTA_UNCERTAIN',
        lastErrorMessage: sanitizeLedgerError(params.errorMessage),
      },
    },
  );
  return (result.modifiedCount ?? 0) > 0;
}

/**
 * Align ledger after account-quota webhook settlement (email.sent → committed).
 * Prefer match by providerMessageId; fall back to stable ledger dedupeKey.
 */
export async function markCampaignLedgerSettledFromWebhook(params: {
  dedupeKey?: string | null;
  providerMessageId?: string | null;
  now?: Date;
}): Promise<'updated' | 'noop' | 'unmatched'> {
  const now = params.now ?? new Date();
  const messageId = params.providerMessageId?.trim() || null;
  const dedupeKey = params.dedupeKey?.trim() || null;

  let ledger =
    (messageId
      ? await CampaignEmailLedger.findOne({ providerMessageId: messageId })
      : null) ??
    (dedupeKey ? await CampaignEmailLedger.findOne({ dedupeKey }) : null);

  if (!ledger && dedupeKey) {
    ledger = await CampaignEmailLedger.findOne({ dedupeKey });
  }
  if (!ledger) return 'unmatched';

  if (
    ledger.status === 'delivered' ||
    ledger.status === 'submitted' ||
    ledger.status === 'sent'
  ) {
    if (messageId && !ledger.providerMessageId) {
      await CampaignEmailLedger.updateOne(
        { _id: ledger._id },
        { $set: { providerMessageId: messageId } },
      );
      return 'updated';
    }
    return 'noop';
  }

  const updated = await CampaignEmailLedger.updateOne(
    {
      _id: ledger._id,
      status: {
        $in: ['claimed', 'uncertain', 'failed', 'budget_deferred', 'pending'],
      },
    },
    {
      $set: {
        status: 'submitted',
        sentAt: ledger.sentAt ?? now,
        providerSubmittedAt: ledger.providerSubmittedAt ?? now,
        budgetHeld: true,
        ...(messageId ? { providerMessageId: messageId } : {}),
        lastErrorCode: null,
        lastErrorMessage: null,
        claimId: null,
        claimExpiresAt: null,
      },
    },
  );

  return (updated.modifiedCount ?? 0) > 0 ? 'updated' : 'noop';
}

export async function prepareCampaignSendAttempt(params: {
  campaignId?: string;
  wave: CampaignWave;
  recruiterId: string;
  jobIds?: string[];
  now?: Date;
  dailyLimit?: number;
}): Promise<
  | {
      ok: true;
      dedupeKey: string;
      claimId: string;
      utcBudgetDay: string;
      alreadySent: false;
      idempotencyKey: string;
    }
  | {
      ok: false;
      reason:
        | 'already_sent'
        | 'budget_exhausted'
        | 'claimed_by_other'
        | 'past_deadline'
        | 'no_jobs'
        | 'pilot_cap_exceeded'
        | 'daily_limit_above_authorized_cap'
        | 'campaign_unauthorized';
    }
> {
  const now = params.now ?? new Date();
  try {
    assertCampaignSendAllowed(now);
  } catch {
    return { ok: false, reason: 'past_deadline' };
  }

  // F2 optional hygiene: refuse new claims/budget after emergency stop (provider
  // boundary still re-checks; this avoids wasted reservations).
  if (await isCampaignGloballyStopped()) {
    return { ok: false, reason: 'campaign_unauthorized' };
  }

  const limitResolved = resolveEffectiveCampaignDailyLimit(params.dailyLimit);
  if (!limitResolved.ok) {
    return { ok: false, reason: 'daily_limit_above_authorized_cap' };
  }

  const campaignId = params.campaignId ?? LEGACY_VALIDITY_CAMPAIGN_ID;
  const { entry } = await ensureCampaignLedgerEntry({
    campaignId,
    wave: params.wave,
    recruiterId: params.recruiterId,
    jobIds: params.jobIds,
  });

  if (
    entry.status === 'submitted' ||
    entry.status === 'delivered' ||
    entry.status === 'sent' ||
    entry.status === 'suppressed' ||
    entry.status === 'uncertain'
  ) {
    return { ok: false, reason: 'already_sent' };
  }

  const claim = await claimCampaignLedgerEntry({
    dedupeKey: entry.dedupeKey,
    now,
  });
  if (!claim.ok) {
    if (claim.reason === 'already_sent') return { ok: false, reason: 'already_sent' };
    return { ok: false, reason: 'claimed_by_other' };
  }

  if (params.wave === 'cat3_confirm' || params.wave === 'cat3_reminder') {
    const refresh = await refreshCat3EligibleJobIdsFromDatabase({
      dedupeKey: entry.dedupeKey,
      claimId: claim.claimId,
      now,
    });
    if (!refresh.ok) {
      if (refresh.reason === 'no_jobs') {
        // No budget reserved yet — clear claim already handled in refresh on no_jobs.
        return { ok: false, reason: 'no_jobs' };
      }
      return { ok: false, reason: 'claimed_by_other' };
    }
  }

  const budget = await reserveBudgetForLedgerMessage({
    dedupeKey: entry.dedupeKey,
    claimId: claim.claimId,
    campaignId,
    now,
    dailyLimit: limitResolved.dailyLimit,
  });

  if (!budget.ok) {
    const deferred =
      budget.reason === 'budget_exhausted' ||
      budget.reason === 'pilot_cap_exceeded';
    await markCampaignLedgerFailed({
      dedupeKey: entry.dedupeKey,
      claimId: claim.claimId,
      errorCode: budget.reason.toUpperCase(),
      errorMessage: `Budget reservation failed: ${budget.reason}`,
      status: deferred ? 'budget_deferred' : 'failed',
    });
    if (budget.reason === 'pilot_cap_exceeded') {
      return { ok: false, reason: 'pilot_cap_exceeded' };
    }
    if (budget.reason === 'daily_limit_above_authorized_cap') {
      return { ok: false, reason: 'daily_limit_above_authorized_cap' };
    }
    return {
      ok: false,
      reason: budget.reason === 'budget_exhausted' ? 'budget_exhausted' : 'claimed_by_other',
    };
  }

  return {
    ok: true,
    dedupeKey: entry.dedupeKey,
    claimId: claim.claimId,
    utcBudgetDay: budget.utcDay,
    alreadySent: false,
    idempotencyKey: entry.dedupeKey,
  };
}

/** Assert deadline again immediately before mint/submit (queued/reclaimed workers). */
export function guardCampaignProviderSubmission(now: Date = new Date()): void {
  assertCampaignSendAllowed(now);
}

// Back-compat export used by older tests
export async function reserveCampaignDailyBudget(params: {
  campaignId?: string;
  now?: Date;
  dailyLimit?: number;
}): Promise<{ utcDay: string; reservedCount: number } | null> {
  const campaignId = params.campaignId ?? LEGACY_VALIDITY_CAMPAIGN_ID;
  const now = params.now ?? new Date();
  const limitResolved = resolveEffectiveCampaignDailyLimit(params.dailyLimit);
  if (!limitResolved.ok) return null;
  const dailyLimit = limitResolved.dailyLimit;
  const utcDay = utcDayKey(now);
  const reservedCount = await incrementDailyBudgetCounter({
    campaignId,
    utcDay,
    dailyLimit,
  });
  if (reservedCount == null) return null;
  return { utcDay, reservedCount };
}

export async function releaseCampaignDailyBudget(params: {
  campaignId?: string;
  utcDay: string;
}): Promise<void> {
  const campaignId = params.campaignId ?? LEGACY_VALIDITY_CAMPAIGN_ID;
  const { utcDay } = params;
  await CampaignEmailBudgetDay.updateOne(
    { campaignId, utcDay, reservedCount: { $gt: 0 } },
    { $inc: { reservedCount: -1 } },
  );
}
