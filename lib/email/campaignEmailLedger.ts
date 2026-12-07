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
  LEGACY_VALIDITY_CAMPAIGN_DAILY_EMAIL_BUDGET,
  LEGACY_VALIDITY_CAMPAIGN_ID,
  assertCampaignSendAllowed,
  buildCampaignDedupeKey,
  type CampaignWave,
} from '@/lib/jobs/legacyValidityCampaign';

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
  | { ok: false; reason: 'not_found' | 'claim_mismatch' | 'budget_exhausted' | 'already_terminal' }
> {
  const campaignId = params.campaignId ?? LEGACY_VALIDITY_CAMPAIGN_ID;
  const now = params.now ?? new Date();
  const dailyLimit =
    params.dailyLimit ?? LEGACY_VALIDITY_CAMPAIGN_DAILY_EMAIL_BUDGET;
  const utcDay = utcDayKey(now);

  const entry = await CampaignEmailLedger.findOne({ dedupeKey: params.dedupeKey });
  if (!entry) return { ok: false, reason: 'not_found' };
  if (entry.claimId !== params.claimId) return { ok: false, reason: 'claim_mismatch' };
  if (
    entry.status === 'submitted' ||
    entry.status === 'delivered' ||
    entry.status === 'sent' ||
    entry.status === 'suppressed'
  ) {
    return { ok: false, reason: 'already_terminal' };
  }

  if (entry.budgetHeld === true && entry.utcBudgetDay) {
    return { ok: true, utcDay: entry.utcBudgetDay, reused: true };
  }

  const reservedCount = await incrementDailyBudgetCounter({
    campaignId,
    utcDay,
    dailyLimit,
  });
  if (reservedCount == null) {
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
      return { ok: true, utcDay: current.utcBudgetDay, reused: true };
    }
    await CampaignEmailBudgetDay.updateOne(
      { campaignId, utcDay, reservedCount: { $gt: 0 } },
      { $inc: { reservedCount: -1 } },
    );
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
    entry.status === 'suppressed'
  ) {
    return false;
  }

  const day = entry.utcBudgetDay;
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
    existing.status === 'suppressed'
  ) {
    return { ok: false, reason: 'already_sent' };
  }

  const claimed = await CampaignEmailLedger.findOneAndUpdate(
    {
      dedupeKey: params.dedupeKey,
      status: {
        $in: ['pending', 'failed', 'budget_deferred', 'claimed'],
      },
      ...claimAvailableFilter(now),
    },
    {
      $set: {
        status: 'claimed',
        claimId,
        claimExpiresAt,
      },
      $inc: { attemptCount: 1 },
    },
    { new: true },
  );

  if (!claimed) return { ok: false, reason: 'claimed_by_other' };
  return { ok: true, entry: claimed, claimId };
}

/**
 * Refresh reminder jobIds under the current claim. Empty set → cancel send.
 */
export async function refreshReminderJobIds(params: {
  dedupeKey: string;
  claimId: string;
  outstandingJobIds: string[];
}): Promise<
  | { ok: true; jobIds: string[] }
  | { ok: false; reason: 'claim_mismatch' | 'no_jobs' | 'not_reminder' | 'not_found' }
> {
  const entry = await CampaignEmailLedger.findOne({ dedupeKey: params.dedupeKey });
  if (!entry) return { ok: false, reason: 'not_found' };
  if (entry.wave !== 'cat3_reminder') return { ok: false, reason: 'not_reminder' };
  if (entry.claimId !== params.claimId) return { ok: false, reason: 'claim_mismatch' };

  const unique = [...new Set(params.outstandingJobIds.filter(Boolean))].sort();
  if (unique.length === 0) {
    await CampaignEmailLedger.updateOne(
      { dedupeKey: params.dedupeKey, claimId: params.claimId, status: 'claimed' },
      { $set: { jobIds: [], status: 'failed', lastErrorCode: 'NO_OUTSTANDING_JOBS', claimId: null, claimExpiresAt: null } },
    );
    return { ok: false, reason: 'no_jobs' };
  }

  const updated = await CampaignEmailLedger.findOneAndUpdate(
    { dedupeKey: params.dedupeKey, claimId: params.claimId, status: 'claimed' },
    { $set: { jobIds: unique } },
    { new: true },
  );
  if (!updated) return { ok: false, reason: 'claim_mismatch' };
  return { ok: true, jobIds: unique };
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
      status: 'claimed',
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
      status: 'claimed',
    },
    {
      $set: {
        status: params.status ?? 'failed',
        claimId: null,
        claimExpiresAt: null,
        lastErrorCode: params.errorCode,
        lastErrorMessage: sanitizeLedgerError(params.errorMessage),
      },
    },
  );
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
        | 'no_jobs';
    }
> {
  const now = params.now ?? new Date();
  try {
    assertCampaignSendAllowed(now);
  } catch {
    return { ok: false, reason: 'past_deadline' };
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
    entry.status === 'suppressed'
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

  if (params.wave === 'cat3_reminder') {
    const refresh = await refreshReminderJobIds({
      dedupeKey: entry.dedupeKey,
      claimId: claim.claimId,
      outstandingJobIds: params.jobIds ?? entry.jobIds ?? [],
    });
    if (!refresh.ok) {
      if (refresh.reason === 'no_jobs') {
        await releaseBudgetPreSubmitSafe({
          dedupeKey: entry.dedupeKey,
          claimId: claim.claimId,
        });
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
    dailyLimit: params.dailyLimit,
  });

  if (!budget.ok) {
    await markCampaignLedgerFailed({
      dedupeKey: entry.dedupeKey,
      claimId: claim.claimId,
      errorCode: budget.reason.toUpperCase(),
      errorMessage: `Budget reservation failed: ${budget.reason}`,
      status: budget.reason === 'budget_exhausted' ? 'budget_deferred' : 'failed',
    });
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
  const dailyLimit =
    params.dailyLimit ?? LEGACY_VALIDITY_CAMPAIGN_DAILY_EMAIL_BUDGET;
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
