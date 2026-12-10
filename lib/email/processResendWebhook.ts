/**
 * Resend webhook processing for reference + campaign email events
 * (Phase 3C.4.6 / 3C.4.6.2 / 3C.4.6.3).
 *
 * Lifecycle: pending → processing (leased claim) → processed | failed.
 * First persisted payload metadata is authoritative. Mismatched or legacy-null
 * fingerprints are quarantined (no claim, no side effects, HTTP 200).
 *
 * Lease renewal uses a fresh clock reading on every renew/assert (wall-clock
 * extension). Injectable WebhookClock keeps tests deterministic.
 *
 * Ownership: renew/assert before each side-effect stage and at reference
 * mutation boundaries. Stale workers stop without marking processed/failed.
 * Side-effect DB writes remain check-then-act (not claim-conditional).
 *
 * Standalone Mongo: atomic findOneAndUpdate; no multi-doc transactions.
 * Explicit connectDB() runs once at the start of processResendWebhookEvent,
 * before ensure/claim — do not rely on reference bounce to connect later.
 * Reference notifications: best-effort / preferentially at-most-once after
 * durable bounce mark; check-then-send TOCTOU remains.
 */

import crypto from 'crypto';
import connectDB from '@/lib/db';
import CampaignEmailLedger from '@/models/CampaignEmailLedger';
import ResendWebhookEvent, {
  type IResendWebhookEvent,
  type ResendWebhookEventScope,
  type ResendWebhookProcessingStatus,
} from '@/models/ResendWebhookEvent';
import { handleReferenceEmailBounce } from '@/lib/talentNetwork/handleReferenceEmailBounce';
import {
  recordComplaint,
  recordEmailDelivered,
  recordHardBounce,
  recordSoftBounce,
} from '@/lib/email/recruiterEmailHealth';
import {
  markCampaignLedgerSettledFromWebhook,
  sanitizeLedgerError,
} from '@/lib/email/campaignEmailLedger';
import { reconcileWebhookEmailSent } from '@/lib/email/resendAccountQuota';

export const RESEND_CAMPAIGN_EVENT_TYPES = new Set([
  'email.sent',
  'email.delivered',
  'email.delivery_delayed',
  'email.bounced',
  'email.complained',
  'email.suppressed',
  'email.failed',
]);

export const RESEND_REFERENCE_EVENT_TYPES = new Set([
  'email.bounced',
  'email.failed',
]);

/**
 * Processing lease duration (default 60s).
 * Renewed explicitly around long-running stages; not a background timer.
 */
export const RESEND_WEBHOOK_CLAIM_LEASE_MS = 60_000;

export class LostWebhookClaimError extends Error {
  constructor(message = 'Lost webhook claim') {
    super(message);
    this.name = 'LostWebhookClaimError';
  }
}

/** Injectable clock — production uses wall time; tests advance between ops. */
export type WebhookClock = {
  now: () => Date;
};

export const systemWebhookClock: WebhookClock = {
  now: () => new Date(),
};

/** Deterministic test clock that can advance between lease operations. */
export function createControllableWebhookClock(start: Date = new Date()): WebhookClock & {
  advanceMs: (ms: number) => void;
  set: (d: Date) => void;
} {
  let currentMs = start.getTime();
  return {
    now: () => new Date(currentMs),
    advanceMs: (ms: number) => {
      currentMs += ms;
    },
    set: (d: Date) => {
      currentMs = d.getTime();
    },
  };
}

function resolveWebhookClock(params: {
  clock?: WebhookClock;
  /** @deprecated Prefer `clock`. If set without clock, freezes at this instant (legacy tests). */
  now?: Date;
}): WebhookClock {
  if (params.clock) return params.clock;
  if (params.now) return createControllableWebhookClock(params.now);
  return systemWebhookClock;
}

export type ResendWebhookPayload = {
  type?: string;
  created_at?: string;
  data?: {
    email_id?: string;
    to?: string[] | string;
    tags?: unknown;
    bounce?: { type?: string; message?: string };
    [key: string]: unknown;
  };
};

export type ProcessResendWebhookHooks = {
  beforeSideEffects?: () => Promise<void> | void;
  afterSideEffect?: (
    name: 'reference' | 'campaign_ledger' | 'email_health',
  ) => Promise<void> | void;
  beforeMarkProcessed?: () => Promise<void> | void;
  /** Deterministic test barrier before renew/assert (e.g. steal claim). */
  beforeOwnershipCheck?: (stage: string) => Promise<void> | void;
  /** Deterministic test barrier after renew/assert succeeds. */
  afterOwnershipCheck?: (stage: string) => Promise<void> | void;
};

export type ProcessResendWebhookResult = {
  received: true;
  status:
    | 'processed'
    | 'already_processed'
    | 'busy'
    | 'failed'
    | 'quarantined';
  outcome: string;
  scope: string;
  processingStatus?: ResendWebhookProcessingStatus;
  attemptCount?: number;
  duplicate?: boolean;
  retryable?: boolean;
  detail?: string | null;
};

function extractRecipientEmail(
  data: ResendWebhookPayload['data'],
): string | null {
  if (!data) return null;
  const to = data.to;
  if (typeof to === 'string' && to.includes('@')) return to.trim().toLowerCase();
  if (Array.isArray(to) && typeof to[0] === 'string') {
    return to[0].trim().toLowerCase();
  }
  return null;
}

function extractBounceType(
  data: ResendWebhookPayload['data'],
): string | null {
  if (
    typeof data?.bounce === 'object' &&
    data.bounce &&
    typeof (data.bounce as { type?: string }).type === 'string'
  ) {
    return (data.bounce as { type: string }).type;
  }
  return null;
}

/** Extract reserved `cl_rid` from Resend tags (object map or name/value array). */
export function extractClRidFromWebhookData(
  data: ResendWebhookPayload['data'],
): string | null {
  if (!data) return null;
  const tags = data.tags;
  if (tags && typeof tags === 'object' && !Array.isArray(tags)) {
    const value = (tags as Record<string, unknown>).cl_rid;
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  if (Array.isArray(tags)) {
    for (const entry of tags) {
      if (!entry || typeof entry !== 'object') continue;
      const name = (entry as { name?: unknown }).name;
      const value = (entry as { value?: unknown }).value;
      if (name === 'cl_rid' && typeof value === 'string' && value.trim()) {
        return value.trim();
      }
    }
  }
  return null;
}

function classifyBounceType(bounceType: string | null | undefined): 'hard' | 'soft' {
  const t = (bounceType ?? '').toLowerCase();
  if (t.includes('soft') || t === 'temporary') return 'soft';
  return 'hard';
}

export function buildResendWebhookPayloadFingerprint(
  event: ResendWebhookPayload,
): string {
  const type = event.type ?? '';
  const emailId =
    typeof event.data?.email_id === 'string' ? event.data.email_id : '';
  const bounceType = extractBounceType(event.data) ?? '';
  const recipient = extractRecipientEmail(event.data) ?? '';
  const clRid = extractClRidFromWebhookData(event.data) ?? '';
  const base = `${type}|${emailId}|${bounceType}|${recipient}`;
  return clRid ? `${base}|${clRid}` : base;
}

function claimAvailableFilter(now: Date): Record<string, unknown> {
  return {
    $or: [
      { status: { $in: ['pending', 'failed'] } },
      {
        status: 'processing',
        $or: [
          { claimExpiresAt: null },
          { claimExpiresAt: { $lte: now } },
        ],
      },
    ],
  };
}

/** Active ownership: processing + this claimId + unexpired lease. */
export async function assertWebhookClaimOwnership(params: {
  svixId: string;
  claimId: string;
  /** Fresh current time for this comparison — do not reuse a process-start freeze. */
  now?: Date;
  clock?: WebhookClock;
}): Promise<boolean> {
  const now = params.now ?? params.clock?.now() ?? new Date();
  const doc = await ResendWebhookEvent.findOne({
    svixId: params.svixId,
    claimId: params.claimId,
    status: 'processing',
    claimExpiresAt: { $gt: now },
  });
  return !!doc;
}

/**
 * Extend lease from the *current* wall-clock (or injectable clock) reading.
 * Cannot resurrect expired/superseded/processed/failed claims.
 */
export async function renewWebhookClaimLease(params: {
  svixId: string;
  claimId: string;
  /** Fresh current time for this renewal — callers must not pass a stale process-start now. */
  now?: Date;
  clock?: WebhookClock;
  leaseMs?: number;
}): Promise<boolean> {
  const now = params.now ?? params.clock?.now() ?? new Date();
  const leaseMs = params.leaseMs ?? RESEND_WEBHOOK_CLAIM_LEASE_MS;
  const renewed = await ResendWebhookEvent.findOneAndUpdate(
    {
      svixId: params.svixId,
      claimId: params.claimId,
      status: 'processing',
      claimExpiresAt: { $gt: now },
    },
    {
      $set: {
        claimExpiresAt: new Date(now.getTime() + leaseMs),
        lastAttemptedAt: now,
      },
    },
    { new: true },
  );
  return !!renewed;
}

async function requireWebhookClaim(params: {
  svixId: string;
  claimId: string;
  clock: WebhookClock;
  leaseMs: number;
  stage: string;
  hooks?: ProcessResendWebhookHooks;
  renew?: boolean;
}): Promise<void> {
  await params.hooks?.beforeOwnershipCheck?.(params.stage);
  // Fresh timestamp on every ownership operation (H-A / Phase 3C.4.6.3).
  const now = params.clock.now();
  const ok = params.renew
    ? await renewWebhookClaimLease({
        svixId: params.svixId,
        claimId: params.claimId,
        now,
        leaseMs: params.leaseMs,
      })
    : await assertWebhookClaimOwnership({
        svixId: params.svixId,
        claimId: params.claimId,
        now,
      });
  if (!ok) {
    throw new LostWebhookClaimError(`lost_claim_at_${params.stage}`);
  }
  await params.hooks?.afterOwnershipCheck?.(params.stage);
}

async function applyCampaignLedgerEvent(params: {
  eventType: string;
  providerMessageId: string;
  bounceType: string | null;
  now: Date;
}): Promise<'updated' | 'noop' | 'unmatched'> {
  const ledger = await CampaignEmailLedger.findOne({
    providerMessageId: params.providerMessageId,
  });
  if (!ledger) return 'unmatched';

  if (params.eventType === 'email.delivered') {
    if (ledger.status === 'suppressed') return 'noop';
    if (ledger.status === 'delivered') return 'noop';
    await CampaignEmailLedger.updateOne(
      {
        _id: ledger._id,
        status: { $in: ['submitted', 'sent', 'claimed', 'failed'] },
      },
      {
        $set: {
          status: 'delivered',
          deliveredAt: params.now,
        },
      },
    );
    return 'updated';
  }

  if (params.eventType === 'email.bounced' || params.eventType === 'email.failed') {
    const bounceKind =
      params.eventType === 'email.failed'
        ? 'hard'
        : classifyBounceType(params.bounceType);

    if (bounceKind === 'hard') {
      if (ledger.status === 'delivered') {
        return 'noop';
      }
      await CampaignEmailLedger.updateOne(
        {
          _id: ledger._id,
          status: { $nin: ['delivered'] },
        },
        {
          $set: {
            status: 'suppressed',
            lastErrorCode: 'PROVIDER_BOUNCE',
            lastErrorMessage: sanitizeLedgerError(params.eventType),
          },
        },
      );
      return 'updated';
    }

    await CampaignEmailLedger.updateOne(
      {
        _id: ledger._id,
        status: { $in: ['submitted', 'sent', 'claimed'] },
      },
      {
        $set: {
          status: 'failed',
          lastErrorCode: 'PROVIDER_SOFT_BOUNCE',
          lastErrorMessage: sanitizeLedgerError('soft bounce'),
        },
      },
    );
    return 'updated';
  }

  if (
    params.eventType === 'email.complained' ||
    params.eventType === 'email.suppressed'
  ) {
    await CampaignEmailLedger.updateOne(
      { _id: ledger._id, status: { $nin: ['delivered'] } },
      {
        $set: {
          status: 'suppressed',
          lastErrorCode:
            params.eventType === 'email.suppressed'
              ? 'PROVIDER_SUPPRESSED'
              : 'COMPLAINT',
          lastErrorMessage:
            params.eventType === 'email.suppressed'
              ? 'provider suppression'
              : 'provider complaint',
        },
      },
    );
    return 'updated';
  }

  if (params.eventType === 'email.sent') {
    // Primary settlement path is account-quota reconcile + markCampaignLedgerSettledFromWebhook.
    // Keep a messageId-only fallback for rows that already have providerMessageId.
    if (
      ledger.status === 'claimed' ||
      ledger.status === 'uncertain' ||
      ledger.status === 'failed'
    ) {
      await CampaignEmailLedger.updateOne(
        {
          _id: ledger._id,
          status: { $in: ['claimed', 'uncertain', 'failed'] },
        },
        {
          $set: {
            status: 'submitted',
            providerSubmittedAt: ledger.providerSubmittedAt ?? params.now,
            lastErrorCode: null,
            lastErrorMessage: null,
          },
        },
      );
      return 'updated';
    }
    return 'noop';
  }

  return 'noop';
}

type EnsureResult =
  | { kind: 'created'; record: IResendWebhookEvent }
  | {
      kind: 'existing';
      record: IResendWebhookEvent;
      quarantine:
        | null
        | 'payload_mismatch'
        | 'legacy_fingerprint_missing';
    };

async function ensureWebhookEventRecord(params: {
  svixId: string;
  eventType: string;
  providerMessageId: string | null;
  clRid: string | null;
  recipientEmail: string | null;
  bounceType: string | null;
  payloadFingerprint: string;
}): Promise<EnsureResult> {
  try {
    const created = await ResendWebhookEvent.create({
      svixId: params.svixId,
      eventType: params.eventType || 'unknown',
      payloadFingerprint: params.payloadFingerprint,
      providerMessageId: params.providerMessageId,
      clRid: params.clRid,
      recipientEmail: params.recipientEmail,
      bounceType: params.bounceType,
      status: 'pending',
      attemptCount: 0,
      scope: 'ignored',
      outcome: null,
      processedAt: null,
    });
    return { kind: 'created', record: created };
  } catch (error: unknown) {
    const code =
      error && typeof error === 'object' && 'code' in error
        ? (error as { code?: number }).code
        : undefined;
    if (code !== 11000) throw error;

    const existing = await ResendWebhookEvent.findOne({ svixId: params.svixId });
    if (!existing) throw error;

    if (!existing.payloadFingerprint) {
      await ResendWebhookEvent.updateOne(
        { svixId: params.svixId },
        {
          $set: {
            detail: sanitizeLedgerError(
              'legacy_fingerprint_missing: refusing to process without verifiable original payload metadata',
            ),
          },
        },
      );
      return {
        kind: 'existing',
        record: existing,
        quarantine: 'legacy_fingerprint_missing',
      };
    }

    if (existing.payloadFingerprint !== params.payloadFingerprint) {
      await ResendWebhookEvent.updateOne(
        { svixId: params.svixId },
        {
          $set: {
            detail: sanitizeLedgerError(
              'payload_mismatch_quarantined: same svixId with different fingerprint; original metadata retained; incoming payload not processed',
            ),
          },
        },
      );
      return {
        kind: 'existing',
        record: existing,
        quarantine: 'payload_mismatch',
      };
    }

    return { kind: 'existing', record: existing, quarantine: null };
  }
}

export async function claimResendWebhookEvent(params: {
  svixId: string;
  now?: Date;
  clock?: WebhookClock;
  leaseMs?: number;
  claimId?: string;
}): Promise<
  | { ok: true; claimId: string; attemptCount: number; entry: IResendWebhookEvent }
  | {
      ok: false;
      reason: 'already_processed' | 'busy' | 'not_found';
      entry?: IResendWebhookEvent | null;
    }
> {
  const now = params.now ?? params.clock?.now() ?? new Date();
  const leaseMs = params.leaseMs ?? RESEND_WEBHOOK_CLAIM_LEASE_MS;
  const claimId = params.claimId ?? crypto.randomBytes(16).toString('hex');
  const claimExpiresAt = new Date(now.getTime() + leaseMs);

  const existing = await ResendWebhookEvent.findOne({ svixId: params.svixId });
  if (!existing) return { ok: false, reason: 'not_found' };
  if (existing.status === 'processed') {
    return { ok: false, reason: 'already_processed', entry: existing };
  }

  const claimed = await ResendWebhookEvent.findOneAndUpdate(
    {
      svixId: params.svixId,
      ...claimAvailableFilter(now),
    },
    {
      $set: {
        status: 'processing',
        claimId,
        claimExpiresAt,
        lastAttemptedAt: now,
        lastErrorCode: null,
        lastErrorMessage: null,
      },
      $inc: { attemptCount: 1 },
    },
    { new: true },
  );

  if (!claimed) {
    const current = await ResendWebhookEvent.findOne({ svixId: params.svixId });
    if (current?.status === 'processed') {
      return { ok: false, reason: 'already_processed', entry: current };
    }
    return { ok: false, reason: 'busy', entry: current };
  }

  return {
    ok: true,
    claimId,
    attemptCount: claimed.attemptCount,
    entry: claimed,
  };
}

async function markWebhookProcessed(params: {
  svixId: string;
  claimId: string;
  scope: ResendWebhookEventScope;
  outcome: string;
  now: Date;
  detail?: string | null;
}): Promise<boolean> {
  const result = await ResendWebhookEvent.findOneAndUpdate(
    {
      svixId: params.svixId,
      claimId: params.claimId,
      status: 'processing',
    },
    {
      $set: {
        status: 'processed',
        processedAt: params.now,
        scope: params.scope,
        outcome: params.outcome,
        claimId: null,
        claimExpiresAt: null,
        lastErrorCode: null,
        lastErrorMessage: null,
        detail: params.detail ?? null,
      },
    },
    { new: true },
  );
  return !!result;
}

async function markWebhookFailed(params: {
  svixId: string;
  claimId: string;
  error: unknown;
  now: Date;
}): Promise<boolean> {
  const message =
    params.error instanceof Error ? params.error.message : 'Unknown error';
  const result = await ResendWebhookEvent.findOneAndUpdate(
    {
      svixId: params.svixId,
      claimId: params.claimId,
      status: 'processing',
    },
    {
      $set: {
        status: 'failed',
        claimId: null,
        claimExpiresAt: null,
        lastErrorCode: 'PROCESSING_ERROR',
        lastErrorMessage: sanitizeLedgerError(message),
        lastAttemptedAt: params.now,
      },
    },
    { new: true },
  );
  return !!result;
}

async function applyWebhookSideEffects(params: {
  svixId: string;
  claimId: string;
  leaseMs: number;
  clock: WebhookClock;
  /** Authoritative persisted metadata only */
  eventType: string;
  providerMessageId: string | null;
  clRid: string | null;
  recipientEmail: string | null;
  bounceType: string | null;
  hooks?: ProcessResendWebhookHooks;
}): Promise<{ scope: ResendWebhookEventScope; outcome: string; detail?: string }> {
  await params.hooks?.beforeSideEffects?.();

  let referenceOutcome: string | null = null;
  if (
    params.providerMessageId &&
    RESEND_REFERENCE_EVENT_TYPES.has(params.eventType)
  ) {
    const bounceType =
      params.eventType === 'email.failed'
        ? 'failed'
        : params.bounceType ?? 'bounced';

    const ref = await handleReferenceEmailBounce(
      {
        resendMessageId: params.providerMessageId,
        bounceType,
      },
      {
        assertOwnership: async (stage) => {
          await requireWebhookClaim({
            svixId: params.svixId,
            claimId: params.claimId,
            clock: params.clock,
            leaseMs: params.leaseMs,
            stage: `reference_${stage}`,
            hooks: params.hooks,
            renew:
              stage === 'before_load' ||
              stage === 'before_notify' ||
              stage === 'before_token_persist',
          });
        },
      },
    );
    if (ref.ok) {
      referenceOutcome = ref.outcome;
    }
  }
  await params.hooks?.afterSideEffect?.('reference');

  await requireWebhookClaim({
    svixId: params.svixId,
    claimId: params.claimId,
    clock: params.clock,
    leaseMs: params.leaseMs,
    stage: 'before_campaign_ledger',
    hooks: params.hooks,
    renew: false,
  });

  let campaignResult: 'updated' | 'noop' | 'unmatched' = 'unmatched';
  let quotaOutcome: string | null = null;
  let detail: string | undefined;

  if (params.eventType === 'email.sent') {
    const reconcile = await reconcileWebhookEmailSent({
      emailId: params.providerMessageId,
      clRid: params.clRid,
      now: params.clock.now(),
    });
    quotaOutcome = reconcile.outcome;

    if (
      reconcile.outcome === 'quarantined_conflict' ||
      reconcile.outcome === 'quarantined_missing_boundary_proof'
    ) {
      console.warn(
        `[webhooks/resend] email.sent quota quarantine outcome=${reconcile.outcome} email_id=${params.providerMessageId ?? ''} cl_rid=${params.clRid ?? ''}`,
      );
      detail = sanitizeLedgerError(
        `quota_${reconcile.outcome}: reservation ${reconcile.reservation?.reservationId ?? 'unknown'}`,
      );
      // Fail closed: do not settle account quota further, do not infer provider
      // acceptance, and do not update campaign ledger from a contradictory or
      // unproven correlation. Evidence remains on the reservation / webhook event.
    } else if (
      reconcile.outcome === 'settled' ||
      reconcile.outcome === 'already_committed'
    ) {
      const settledMessageId =
        reconcile.reservation?.providerMessageId ?? params.providerMessageId;
      const settledDedupeKey = reconcile.reservation?.dedupeKey ?? null;
      campaignResult = await markCampaignLedgerSettledFromWebhook({
        dedupeKey: settledDedupeKey,
        providerMessageId: settledMessageId,
        now: params.clock.now(),
      });
    } else if (
      reconcile.outcome === 'uncorrelated' &&
      params.providerMessageId
    ) {
      // Uncorrelated email.sent may still update ledger by provider id only when
      // there is no conflicting reservation correlation to contradict.
      campaignResult = await applyCampaignLedgerEvent({
        eventType: params.eventType,
        providerMessageId: params.providerMessageId,
        bounceType: params.bounceType,
        now: params.clock.now(),
      });
    }
  } else if (params.providerMessageId) {
    campaignResult = await applyCampaignLedgerEvent({
      eventType: params.eventType,
      providerMessageId: params.providerMessageId,
      bounceType: params.bounceType,
      now: params.clock.now(),
    });
  }
  await params.hooks?.afterSideEffect?.('campaign_ledger');

  await requireWebhookClaim({
    svixId: params.svixId,
    claimId: params.claimId,
    clock: params.clock,
    leaseMs: params.leaseMs,
    stage: 'before_email_health',
    hooks: params.hooks,
    renew: false,
  });

  const healthNow = params.clock.now();
  if (params.recipientEmail) {
    if (params.eventType === 'email.delivered') {
      await recordEmailDelivered({
        email: params.recipientEmail,
        providerMessageId: params.providerMessageId,
        providerEventId: params.svixId,
        now: healthNow,
      });
    } else if (params.eventType === 'email.complained') {
      await recordComplaint({
        email: params.recipientEmail,
        providerMessageId: params.providerMessageId,
        providerEventId: params.svixId,
        now: healthNow,
      });
    } else if (params.eventType === 'email.suppressed') {
      await recordHardBounce({
        email: params.recipientEmail,
        providerMessageId: params.providerMessageId,
        providerEventId: params.svixId,
        reason: 'suppressed',
        now: healthNow,
      });
    } else if (params.eventType === 'email.bounced') {
      const kind = classifyBounceType(params.bounceType);
      if (kind === 'hard') {
        await recordHardBounce({
          email: params.recipientEmail,
          providerMessageId: params.providerMessageId,
          providerEventId: params.svixId,
          now: healthNow,
        });
      } else {
        await recordSoftBounce({
          email: params.recipientEmail,
          providerMessageId: params.providerMessageId,
          providerEventId: params.svixId,
          requireEventId: true,
          now: healthNow,
        });
      }
    } else if (params.eventType === 'email.failed') {
      await recordHardBounce({
        email: params.recipientEmail,
        providerMessageId: params.providerMessageId,
        providerEventId: params.svixId,
        reason: 'failed',
        now: healthNow,
      });
    }
  }
  await params.hooks?.afterSideEffect?.('email_health');

  let scope: ResendWebhookEventScope = 'unmatched';
  let outcome = 'unmatched';

  if (quotaOutcome) {
    scope = 'campaign';
    outcome = `quota_${quotaOutcome}`;
    if (campaignResult === 'updated' || campaignResult === 'noop') {
      outcome = `${outcome}+campaign_${campaignResult}`;
    }
  } else if (campaignResult === 'updated' || campaignResult === 'noop') {
    scope = 'campaign';
    outcome = `campaign_${campaignResult}`;
  }
  if (referenceOutcome && referenceOutcome !== 'unknown_message') {
    scope = scope === 'campaign' ? 'campaign' : 'reference';
    outcome =
      scope === 'campaign'
        ? `${outcome}+reference_${referenceOutcome}`
        : `reference_${referenceOutcome}`;
  }
  if (
    campaignResult === 'unmatched' &&
    !quotaOutcome &&
    (!referenceOutcome || referenceOutcome === 'unknown_message') &&
    !params.recipientEmail
  ) {
    scope = 'unmatched';
    outcome = 'unmatched';
  } else if (
    campaignResult === 'unmatched' &&
    !quotaOutcome &&
    (!referenceOutcome || referenceOutcome === 'unknown_message') &&
    params.recipientEmail
  ) {
    scope = 'unmatched';
    outcome = 'health_only';
  }

  return { scope, outcome, detail };
}

export async function processResendWebhookEvent(params: {
  svixId: string;
  event: ResendWebhookPayload;
  /**
   * Injectable clock for deterministic tests. Production omits this and uses
   * wall-clock time on every lease renew/assert.
   * @deprecated `now` alone freezes a controllable clock at that instant — prefer `clock`.
   */
  clock?: WebhookClock;
  now?: Date;
  leaseMs?: number;
  hooks?: ProcessResendWebhookHooks;
}): Promise<ProcessResendWebhookResult> {
  const clock = resolveWebhookClock({ clock: params.clock, now: params.now });
  const leaseMs = params.leaseMs ?? RESEND_WEBHOOK_CLAIM_LEASE_MS;
  const incomingEventType = params.event.type ?? '';
  const incomingProviderMessageId =
    typeof params.event.data?.email_id === 'string'
      ? params.event.data.email_id
      : null;
  const incomingClRid = extractClRidFromWebhookData(params.event.data);
  const incomingRecipient = extractRecipientEmail(params.event.data);
  const incomingBounceType = extractBounceType(params.event.data);
  const payloadFingerprint = buildResendWebhookPayloadFingerprint(params.event);

  // Must succeed before any ResendWebhookEvent create/claim/find.
  await connectDB();

  const ensured = await ensureWebhookEventRecord({
    svixId: params.svixId,
    eventType: incomingEventType,
    providerMessageId: incomingProviderMessageId,
    clRid: incomingClRid,
    recipientEmail: incomingRecipient,
    bounceType: incomingBounceType,
    payloadFingerprint,
  });

  const record =
    ensured.kind === 'created' ? ensured.record : ensured.record;

  // Processed duplicates always ACK as already_processed (even if a mismatched
  // payload arrived — original metadata stays; no reprocessing).
  if (record.status === 'processed') {
    return {
      received: true,
      status: 'already_processed',
      outcome: record.outcome ?? 'duplicate',
      scope: record.scope ?? 'ignored',
      processingStatus: 'processed',
      attemptCount: record.attemptCount,
      duplicate: true,
      retryable: false,
      detail:
        ensured.kind === 'existing' && ensured.quarantine
          ? ensured.quarantine
          : record.detail,
    };
  }

  if (ensured.kind === 'existing' && ensured.quarantine) {
    return {
      received: true,
      status: 'quarantined',
      outcome: ensured.quarantine,
      scope: record.scope ?? 'ignored',
      processingStatus: record.status,
      attemptCount: record.attemptCount,
      duplicate: true,
      retryable: false,
      detail: record.detail ?? ensured.quarantine,
    };
  }

  const claim = await claimResendWebhookEvent({
    svixId: params.svixId,
    clock,
    leaseMs,
  });

  if (!claim.ok) {
    if (claim.reason === 'already_processed') {
      return {
        received: true,
        status: 'already_processed',
        outcome: claim.entry?.outcome ?? 'duplicate',
        scope: claim.entry?.scope ?? 'ignored',
        processingStatus: 'processed',
        attemptCount: claim.entry?.attemptCount,
        duplicate: true,
        retryable: false,
      };
    }
    if (claim.reason === 'busy') {
      return {
        received: true,
        status: 'busy',
        outcome: 'claim_held',
        scope: claim.entry?.scope ?? 'ignored',
        processingStatus: claim.entry?.status,
        attemptCount: claim.entry?.attemptCount,
        duplicate: ensured.kind !== 'created',
        retryable: true,
      };
    }
    return {
      received: true,
      status: 'failed',
      outcome: 'not_found',
      scope: 'ignored',
      retryable: true,
    };
  }

  // Authoritative metadata from the claimed/persisted row (not the latest HTTP body).
  const auth = claim.entry;
  const eventType = auth.eventType || '';
  const providerMessageId = auth.providerMessageId ?? null;
  const clRid = auth.clRid ?? null;
  const recipientEmail = auth.recipientEmail ?? null;
  const bounceType = auth.bounceType ?? null;

  try {
    if (!eventType || !RESEND_CAMPAIGN_EVENT_TYPES.has(eventType)) {
      await requireWebhookClaim({
        svixId: params.svixId,
        claimId: claim.claimId,
        clock,
        leaseMs,
        stage: 'before_mark_ignored',
        hooks: params.hooks,
      });
      await params.hooks?.beforeMarkProcessed?.();
      const marked = await markWebhookProcessed({
        svixId: params.svixId,
        claimId: claim.claimId,
        scope: 'ignored',
        outcome: 'ignored_type',
        now: clock.now(),
      });
      if (!marked) {
        return {
          received: true,
          status: 'failed',
          outcome: 'lost_claim',
          scope: 'ignored',
          attemptCount: claim.attemptCount,
          retryable: true,
        };
      }
      return {
        received: true,
        status: 'processed',
        outcome: 'ignored_type',
        scope: 'ignored',
        processingStatus: 'processed',
        attemptCount: claim.attemptCount,
        duplicate: ensured.kind !== 'created',
        retryable: false,
      };
    }

    // email.sent may correlate via cl_rid alone when local providerMessageId was never saved.
    const canProcessWithoutMessageId =
      eventType === 'email.sent' && Boolean(clRid);
    if (!providerMessageId && !canProcessWithoutMessageId) {
      await requireWebhookClaim({
        svixId: params.svixId,
        claimId: claim.claimId,
        clock,
        leaseMs,
        stage: 'before_mark_no_email_id',
        hooks: params.hooks,
      });
      await params.hooks?.beforeMarkProcessed?.();
      const marked = await markWebhookProcessed({
        svixId: params.svixId,
        claimId: claim.claimId,
        scope: 'unmatched',
        outcome: 'no_email_id',
        now: clock.now(),
      });
      if (!marked) {
        return {
          received: true,
          status: 'failed',
          outcome: 'lost_claim',
          scope: 'unmatched',
          attemptCount: claim.attemptCount,
          retryable: true,
        };
      }
      return {
        received: true,
        status: 'processed',
        outcome: 'no_email_id',
        scope: 'unmatched',
        processingStatus: 'processed',
        attemptCount: claim.attemptCount,
        duplicate: ensured.kind !== 'created',
        retryable: false,
      };
    }

    const { scope, outcome, detail } = await applyWebhookSideEffects({
      svixId: params.svixId,
      claimId: claim.claimId,
      leaseMs,
      clock,
      eventType,
      providerMessageId,
      clRid,
      recipientEmail,
      bounceType,
      hooks: params.hooks,
    });

    await requireWebhookClaim({
      svixId: params.svixId,
      claimId: claim.claimId,
      clock,
      leaseMs,
      stage: 'before_mark_processed',
      hooks: params.hooks,
      renew: true,
    });
    await params.hooks?.beforeMarkProcessed?.();

    const marked = await markWebhookProcessed({
      svixId: params.svixId,
      claimId: claim.claimId,
      scope,
      outcome,
      now: clock.now(),
      detail: detail ?? null,
    });

    if (!marked) {
      return {
        received: true,
        status: 'failed',
        outcome: 'lost_claim',
        scope,
        attemptCount: claim.attemptCount,
        retryable: true,
        detail:
          'lost_claim_after_side_effects: retry will complete if effects are idempotent',
      };
    }

    return {
      received: true,
      status: 'processed',
      outcome,
      scope,
      processingStatus: 'processed',
      attemptCount: claim.attemptCount,
      duplicate: ensured.kind !== 'created',
      retryable: false,
    };
  } catch (error: unknown) {
    if (error instanceof LostWebhookClaimError) {
      return {
        received: true,
        status: 'failed',
        outcome: 'lost_claim',
        scope: 'ignored',
        attemptCount: claim.attemptCount,
        retryable: true,
        detail: sanitizeLedgerError(error.message),
      };
    }

    await markWebhookFailed({
      svixId: params.svixId,
      claimId: claim.claimId,
      error,
      now: clock.now(),
    });
    return {
      received: true,
      status: 'failed',
      outcome: 'processing_error',
      scope: 'ignored',
      processingStatus: 'failed',
      attemptCount: claim.attemptCount,
      retryable: true,
      detail: sanitizeLedgerError(
        error instanceof Error ? error.message : 'Unknown error',
      ),
    };
  }
}
