import crypto from 'crypto';
import connectDB from '../db';
import {
  ResendAccountQuotaDay,
  type IResendAccountQuotaDay,
  type QuotaClass,
} from '../../models/ResendAccountQuotaDay';
import {
  ResendQuotaReservation,
  type IResendQuotaReservation,
  type ReservationStatus,
} from '../../models/ResendQuotaReservation';

export const RESEND_PROVIDER_DAILY_LIMIT = 100;
export const ACCOUNT_OPERATIONAL_CEILING = 85;
export const ACCOUNT_CRITICAL_RESERVE = 15;
export const CAMPAIGN_DAILY_HARD_CAP = 75;
export const ROUTINE_PLANNING_ALLOWANCE = 10;

export const HOLD_CLAIM_LEASE_MS = 15_000;
export const PREP_CLAIM_LEASE_MS = 30_000;

export type QuotaErrorCode =
  | 'QUOTA_DB_UNAVAILABLE'
  | 'QUOTA_EXHAUSTED'
  | 'QUOTA_RESERVE_FAILED'
  | 'QUOTA_UNCERTAIN'
  | 'CAMPAIGN_PAST_DEADLINE'
  | 'CAMPAIGN_DISABLED'
  | 'CAT3_NOT_APPROVED'
  | 'CAMPAIGN_STOPPED'
  | 'CAMPAIGN_PILOT_CAP';

export interface ResolveQuotaClassInput {
  category: string;
  eventType?: string | null;
  explicitQuotaClass?: QuotaClass;
}

export function resolveQuotaClass(input: ResolveQuotaClassInput): QuotaClass {
  if (input.explicitQuotaClass === 'campaign') {
    return 'campaign';
  }
  const normalizedEventType = (input.eventType ?? '').trim();
  if (
    input.category === 'CRITICAL_TRANSACTIONAL' &&
    normalizedEventType === 'password_reset'
  ) {
    return 'transactional_critical';
  }
  return 'transactional_normal';
}

export function buildPasswordResetDedupeKey(jtiOrRequestId: string): string {
  const trimmed = jtiOrRequestId.trim();
  if (!trimmed) {
    throw new Error('Password reset jti/requestId is required for dedupeKey');
  }
  return `password_reset:${trimmed}`.slice(0, 256);
}

export function deriveDedupeKey(params: {
  dedupeKey?: string;
  idempotencyKey?: string;
  category: string;
  eventType?: string | null;
  userId?: string | null;
  recipientKey: string;
}): string {
  const explicit = (params.dedupeKey ?? params.idempotencyKey ?? '').trim();
  if (explicit) {
    return explicit.slice(0, 256);
  }
  const eventPart = (params.eventType ?? 'default').trim() || 'default';
  const userPart = (params.userId ?? 'anon').trim() || 'anon';
  const uniqueSuffix = crypto.randomUUID();
  return `tx:${params.category}:${eventPart}:${userPart}:${params.recipientKey}:${uniqueSuffix}`.slice(
    0,
    256
  );
}

export function utcDayKey(date: Date = new Date()): string {
  return date.toISOString().slice(0, 10);
}

export function hashDedupeKeyForTag(dedupeKey: string): string {
  return crypto.createHash('sha256').update(dedupeKey).digest('hex');
}

function getCapacityCeilingForClass(quotaClass: QuotaClass): number {
  if (quotaClass === 'transactional_critical') {
    return RESEND_PROVIDER_DAILY_LIMIT;
  }
  return ACCOUNT_OPERATIONAL_CEILING;
}

function getMapEntry<T>(
  mapLike: Map<string, T> | Record<string, T> | undefined,
  key: string
): T | undefined {
  if (!mapLike) return undefined;
  if (mapLike instanceof Map) {
    return mapLike.get(key);
  }
  return Object.prototype.hasOwnProperty.call(mapLike, key)
    ? mapLike[key]
    : undefined;
}

async function ensureDayDocument(day: string): Promise<IResendAccountQuotaDay> {
  const doc = await ResendAccountQuotaDay.findOneAndUpdate(
    { utcDay: day },
    {
      $setOnInsert: {
        utcDay: day,
        committedCount: 0,
        inflightCount: 0,
        byClass: {
          transactional_normal: { committed: 0, inflight: 0 },
          transactional_critical: { committed: 0, inflight: 0 },
          campaign: { committed: 0, inflight: 0 },
        },
        inflightHoldings: {},
        settledReservations: {},
      },
    },
    { upsert: true, new: true }
  );
  if (!doc) {
    throw new Error(`Failed to ensure ResendAccountQuotaDay for ${day}`);
  }
  return doc;
}

export interface EnsureReservationParams {
  dedupeKey: string;
  category: string;
  eventType?: string | null;
  userId?: string | null;
  recipientFingerprint?: string | null;
  explicitQuotaClass?: QuotaClass;
  now?: Date;
}

export async function ensureReservationAndPinDay(
  params: EnsureReservationParams
): Promise<IResendQuotaReservation> {
  await connectDB();
  const now = params.now ?? new Date();
  const quotaClass = resolveQuotaClass({
    category: params.category,
    eventType: params.eventType,
    explicitQuotaClass: params.explicitQuotaClass,
  });

  let reservation = await ResendQuotaReservation.findOne({
    dedupeKey: params.dedupeKey,
  });

  if (!reservation) {
    const newId = crypto.randomUUID();
    try {
      reservation = await ResendQuotaReservation.create({
        reservationId: newId,
        dedupeKey: params.dedupeKey,
        utcDay: null,
        quotaClass,
        status: 'intent',
        claimOwnerId: null,
        claimExpiresAt: null,
        holdClaimedAt: null,
        submitPreparedAt: null,
        providerCallStartedAt: null,
        providerAcceptedAt: null,
        providerMessageId: null,
        idempotencyKey: params.dedupeKey,
        category: params.category,
        eventType: (params.eventType ?? '').trim() || 'unspecified',
        userId: params.userId ?? null,
        recipientFingerprint: params.recipientFingerprint ?? null,
        lastErrorCode: null,
        lastErrorMessage: null,
        reconcileNotes: null,
      });
    } catch (err: unknown) {
      const mongoErr = err as { code?: number };
      if (mongoErr?.code === 11000) {
        const existing = await ResendQuotaReservation.findOne({
          dedupeKey: params.dedupeKey,
        });
        if (existing) {
          reservation = existing;
        } else {
          throw err;
        }
      } else {
        throw err;
      }
    }
  }

  if (!reservation.utcDay) {
    const pinnedDay = utcDayKey(now);
    const updated = await ResendQuotaReservation.findOneAndUpdate(
      {
        reservationId: reservation.reservationId,
        $or: [{ utcDay: null }, { utcDay: { $exists: false } }],
      },
      { $set: { utcDay: pinnedDay } },
      { new: true }
    );
    reservation =
      updated ??
      (await ResendQuotaReservation.findOne({
        reservationId: reservation.reservationId,
      })) ??
      reservation;
  }

  if (reservation.utcDay) {
    await ensureDayDocument(reservation.utcDay);
  }

  return reservation;
}

export interface ReserveQuotaResult {
  ok: boolean;
  reservation: IResendQuotaReservation;
  code?: QuotaErrorCode;
  error?: string;
  adoptedExistingHolding?: boolean;
}

export async function reserveQuotaSlot(params: {
  reservationId: string;
  ownerId: string;
  now?: Date;
}): Promise<ReserveQuotaResult> {
  await connectDB();
  const now = params.now ?? new Date();
  const found = await ResendQuotaReservation.findOne({
    reservationId: params.reservationId,
  });

  if (!found) {
    throw new Error(`Reservation not found: ${params.reservationId}`);
  }

  let current: IResendQuotaReservation = found;

  if (!current.utcDay) {
    const pinnedDay = utcDayKey(now);
    const pinned = await ResendQuotaReservation.findOneAndUpdate(
      {
        reservationId: current.reservationId,
        $or: [{ utcDay: null }, { utcDay: { $exists: false } }],
      },
      { $set: { utcDay: pinnedDay } },
      { new: true }
    );
    if (pinned) {
      current = pinned;
    }
  }

  let dayKey = current.utcDay!;
  let dayDoc = await ensureDayDocument(dayKey);
  const resId = current.reservationId;

  const existingSettlement = getMapEntry(dayDoc.settledReservations, resId);
  if (existingSettlement) {
    if (existingSettlement.outcome === 'committed') {
      const settled =
        (await ResendQuotaReservation.findOneAndUpdate(
          { reservationId: resId, providerCallStartedAt: { $ne: null } },
          {
            $set: {
              status: 'committed',
              claimOwnerId: null,
              claimExpiresAt: null,
            },
          },
          { new: true }
        )) ?? current;
      return { ok: true, reservation: settled };
    }
    const released =
      (await ResendQuotaReservation.findOneAndUpdate(
        {
          reservationId: resId,
          status: { $in: ['intent', 'hold_pending', 'capacity_denied', 'release_pending'] },
        },
        {
          $set: {
            status: 'released',
            claimOwnerId: null,
            claimExpiresAt: null,
          },
        },
        { new: true }
      )) ?? current;
    return {
      ok: false,
      reservation: released,
      code: 'QUOTA_RESERVE_FAILED',
      error: 'Reservation was already settled as released',
    };
  }

  // Already past hold: short-circuit unless expired account_reserved needs takeover.
  if (
    current.status === 'submit_prepared' ||
    current.status === 'provider_inflight' ||
    current.status === 'provider_accepted' ||
    current.status === 'committed' ||
    current.status === 'uncertain'
  ) {
    return { ok: true, reservation: current };
  }

  if (current.status === 'account_reserved') {
    const leaseExpired =
      current.claimExpiresAt != null &&
      current.claimExpiresAt.getTime() <= now.getTime();
    const ownedByCaller = current.claimOwnerId === params.ownerId;

    if (ownedByCaller) {
      return { ok: true, reservation: current, adoptedExistingHolding: true };
    }

    if (!leaseExpired) {
      // Live foreign claim — do not fight the owner.
      return { ok: true, reservation: current };
    }

    // Expired account_reserved lease: transfer ownership; adopt existing holding (no $inc).
    const took = await reclaimExpiredLease({
      reservationId: resId,
      targetStatus: 'account_reserved',
      newOwnerId: params.ownerId,
      now,
    });
    if (took) {
      current = took;
      dayDoc = await ensureDayDocument(current.utcDay!);
      const holding = getMapEntry(dayDoc.inflightHoldings, resId);
      if (!holding) {
        const flagged = await ResendQuotaReservation.findOneAndUpdate(
          {
            reservationId: resId,
            claimOwnerId: params.ownerId,
            status: 'account_reserved',
          },
          {
            $set: {
              status: 'reconcile_needed',
              reconcileNotes:
                'account_reserved reclaim found no day holding — fail closed',
            },
          },
          { new: true }
        );
        return {
          ok: false,
          reservation: flagged ?? current,
          code: 'QUOTA_RESERVE_FAILED',
          error: 'account_reserved reclaim missing holding',
        };
      }
      return { ok: true, reservation: current, adoptedExistingHolding: true };
    }

    // Lost reclaim race — return current row for caller to observe.
    current =
      (await ResendQuotaReservation.findOne({ reservationId: resId })) ??
      current;
    return { ok: true, reservation: current };
  }

  if (current.status === 'intent') {
    const claimed = await ResendQuotaReservation.findOneAndUpdate(
      { reservationId: resId, status: 'intent' },
      {
        $set: {
          status: 'hold_pending',
          claimOwnerId: params.ownerId,
          claimExpiresAt: new Date(now.getTime() + HOLD_CLAIM_LEASE_MS),
          holdClaimedAt: now,
        },
      },
      { new: true }
    );
    if (claimed) {
      current = claimed;
    } else {
      current =
        (await ResendQuotaReservation.findOne({ reservationId: resId })) ??
        current;
    }
  }

  // Next-UTC-day retry for never-held capacity_denied (same dedupeKey).
  if (
    current.status === 'capacity_denied' &&
    current.utcDay &&
    current.utcDay !== utcDayKey(now)
  ) {
    const repin = await repinCapacityDeniedToCurrentUtcDay({
      reservationId: resId,
      ownerId: params.ownerId,
      now,
    });
    if (!repin.ok || !repin.reservation) {
      return {
        ok: false,
        reservation: repin.reservation ?? current,
        code: repin.code ?? 'QUOTA_RESERVE_FAILED',
        error: repin.error,
      };
    }
    current = repin.reservation;
    dayKey = current.utcDay!;
    dayDoc = await ensureDayDocument(dayKey);
  }

  const existingHoldingBeforeHold = getMapEntry(dayDoc.inflightHoldings, resId);
  if (current.status === 'capacity_denied' && existingHoldingBeforeHold) {
    return recoverCapacityDeniedHolding({
      reservationId: resId,
      ownerId: params.ownerId,
      now,
    });
  }

  if (current.status === 'capacity_denied') {
    const reclaimed = await ResendQuotaReservation.findOneAndUpdate(
      {
        reservationId: resId,
        status: 'capacity_denied',
        $or: [
          { providerCallStartedAt: null },
          { providerCallStartedAt: { $exists: false } },
        ],
      },
      {
        $set: {
          status: 'hold_pending',
          claimOwnerId: params.ownerId,
          claimExpiresAt: new Date(now.getTime() + HOLD_CLAIM_LEASE_MS),
          holdClaimedAt: now,
          lastErrorCode: null,
        },
      },
      { new: true }
    );
    if (reclaimed) {
      current = reclaimed;
    } else {
      current =
        (await ResendQuotaReservation.findOne({ reservationId: resId })) ??
        current;
    }
  }

  if (
    current.status === 'hold_pending' &&
    current.claimOwnerId !== params.ownerId &&
    current.claimExpiresAt &&
    current.claimExpiresAt.getTime() <= now.getTime()
  ) {
    const tookLease = await ResendQuotaReservation.findOneAndUpdate(
      {
        reservationId: resId,
        status: 'hold_pending',
        claimExpiresAt: { $lte: now },
        $or: [
          { providerCallStartedAt: null },
          { providerCallStartedAt: { $exists: false } },
        ],
      },
      {
        $set: {
          claimOwnerId: params.ownerId,
          claimExpiresAt: new Date(now.getTime() + HOLD_CLAIM_LEASE_MS),
          holdClaimedAt: now,
        },
      },
      { new: true }
    );
    if (tookLease) {
      current = tookLease;
    }
  }

  const effectiveClass = current.quotaClass;
  const ceiling = getCapacityCeilingForClass(effectiveClass);

  const capacityPredicate: Record<string, unknown> =
    effectiveClass === 'campaign'
      ? {
          $and: [
            {
              $lt: [
                { $add: ['$committedCount', '$inflightCount'] },
                ceiling,
              ],
            },
            {
              $lt: [
                {
                  $add: [
                    '$byClass.campaign.committed',
                    '$byClass.campaign.inflight',
                  ],
                },
                CAMPAIGN_DAILY_HARD_CAP,
              ],
            },
          ],
        }
      : {
          $lt: [{ $add: ['$committedCount', '$inflightCount'] }, ceiling],
        };

  const heldDayDoc = await ResendAccountQuotaDay.findOneAndUpdate(
    {
      utcDay: dayKey,
      [`inflightHoldings.${resId}`]: { $exists: false },
      [`settledReservations.${resId}`]: { $exists: false },
      $expr: capacityPredicate,
    },
    {
      $inc: {
        inflightCount: 1,
        [`byClass.${effectiveClass}.inflight`]: 1,
      },
      $set: {
        [`inflightHoldings.${resId}`]: {
          quotaClass: effectiveClass,
          heldAt: now,
          holdClaimOwnerId: params.ownerId,
        },
      },
    },
    { new: true }
  );

  if (heldDayDoc) {
    const promoted = await ResendQuotaReservation.findOneAndUpdate(
      {
        reservationId: resId,
        status: 'hold_pending',
        claimOwnerId: params.ownerId,
      },
      {
        $set: {
          status: 'account_reserved',
          claimOwnerId: params.ownerId,
          claimExpiresAt: new Date(now.getTime() + PREP_CLAIM_LEASE_MS),
        },
      },
      { new: true }
    );

    if (!promoted) {
      const reloaded =
        (await ResendQuotaReservation.findOne({ reservationId: resId })) ??
        current;
      return {
        ok: false,
        reservation: reloaded,
        code: 'QUOTA_RESERVE_FAILED',
        error: 'Lost hold_pending ownership before promoting to account_reserved',
      };
    }

    return { ok: true, reservation: promoted, adoptedExistingHolding: false };
  }

  dayDoc = await ensureDayDocument(dayKey);
  const settlementAfterNull = getMapEntry(dayDoc.settledReservations, resId);
  if (settlementAfterNull) {
    const reloaded =
      (await ResendQuotaReservation.findOne({ reservationId: resId })) ??
      current;
    return {
      ok: settlementAfterNull.outcome === 'committed',
      reservation: reloaded,
      code:
        settlementAfterNull.outcome === 'committed'
          ? undefined
          : 'QUOTA_RESERVE_FAILED',
      error:
        settlementAfterNull.outcome === 'committed'
          ? undefined
          : 'Reservation settled as released',
    };
  }

  const existingHolding = getMapEntry(dayDoc.inflightHoldings, resId);
  if (existingHolding) {
    if (existingHolding.quotaClass !== current.quotaClass) {
      const flagged =
        (await ResendQuotaReservation.findOneAndUpdate(
          { reservationId: resId },
          {
            $set: {
              status: 'reconcile_needed',
              reconcileNotes: `Holding quotaClass (${existingHolding.quotaClass}) != reservation quotaClass (${current.quotaClass})`,
            },
          },
          { new: true }
        )) ?? current;
      return {
        ok: false,
        reservation: flagged,
        code: 'QUOTA_RESERVE_FAILED',
        error: 'Quota class mismatch on existing holding',
      };
    }

    const promoted = await ResendQuotaReservation.findOneAndUpdate(
      {
        reservationId: resId,
        status: 'hold_pending',
        claimOwnerId: params.ownerId,
      },
      {
        $set: {
          status: 'account_reserved',
          claimOwnerId: params.ownerId,
          claimExpiresAt: new Date(now.getTime() + PREP_CLAIM_LEASE_MS),
        },
      },
      { new: true }
    );

    const finalRes =
      promoted ??
      (await ResendQuotaReservation.findOne({ reservationId: resId })) ??
      current;

    if (finalRes.status === 'account_reserved' || finalRes.status === 'submit_prepared') {
      return { ok: true, reservation: finalRes, adoptedExistingHolding: true };
    }

    return {
      ok: false,
      reservation: finalRes,
      code: 'QUOTA_RESERVE_FAILED',
      error: 'Unable to promote adopted holding under current claim owner',
    };
  }

  const exhausted = await ResendQuotaReservation.findOneAndUpdate(
    {
      reservationId: resId,
      status: 'hold_pending',
      claimOwnerId: params.ownerId,
    },
    {
      $set: {
        status: 'capacity_denied',
        claimOwnerId: null,
        claimExpiresAt: null,
        lastErrorCode: 'QUOTA_EXHAUSTED',
        lastErrorMessage: `Daily quota ceiling (${ceiling}) reached for ${effectiveClass}`,
      },
    },
    { new: true }
  );

  const finalExhausted =
    exhausted ??
    (await ResendQuotaReservation.findOne({ reservationId: resId })) ??
    current;

  return {
    ok: false,
    reservation: finalExhausted,
    code: 'QUOTA_EXHAUSTED',
    error: `Daily quota ceiling (${ceiling}) reached for ${effectiveClass}`,
  };
}

export async function recoverCapacityDeniedHolding(params: {
  reservationId: string;
  ownerId: string;
  now?: Date;
}): Promise<ReserveQuotaResult> {
  await connectDB();
  const now = params.now ?? new Date();
  const reservation = await ResendQuotaReservation.findOne({
    reservationId: params.reservationId,
  });
  if (!reservation) {
    throw new Error(`Reservation not found: ${params.reservationId}`);
  }
  if (!reservation.utcDay) {
    return {
      ok: false,
      reservation,
      code: 'QUOTA_RESERVE_FAILED',
      error: 'Missing pinned utcDay on reservation',
    };
  }

  const dayDoc = await ensureDayDocument(reservation.utcDay);
  const settlement = getMapEntry(dayDoc.settledReservations, reservation.reservationId);
  if (settlement) {
    const nextStatus: ReservationStatus =
      settlement.outcome === 'committed' ? 'committed' : 'released';
    const updated =
      (await ResendQuotaReservation.findOneAndUpdate(
        { reservationId: reservation.reservationId },
        { $set: { status: nextStatus, claimOwnerId: null, claimExpiresAt: null } },
        { new: true }
      )) ?? reservation;
    return {
      ok: settlement.outcome === 'committed',
      reservation: updated,
      code: settlement.outcome === 'committed' ? undefined : 'QUOTA_RESERVE_FAILED',
    };
  }

  const holding = getMapEntry(dayDoc.inflightHoldings, reservation.reservationId);
  if (!holding) {
    return {
      ok: false,
      reservation,
      code: 'QUOTA_EXHAUSTED',
      error: 'No inflight holding present to recover',
    };
  }

  if (holding.quotaClass !== reservation.quotaClass) {
    const flagged =
      (await ResendQuotaReservation.findOneAndUpdate(
        { reservationId: reservation.reservationId },
        {
          $set: {
            status: 'reconcile_needed',
            reconcileNotes: `Recover class mismatch: holding=${holding.quotaClass}, reservation=${reservation.quotaClass}`,
          },
        },
        { new: true }
      )) ?? reservation;
    return {
      ok: false,
      reservation: flagged,
      code: 'QUOTA_RESERVE_FAILED',
      error: 'Quota class mismatch during capacity_denied holding recovery',
    };
  }

  const claimed = await ResendQuotaReservation.findOneAndUpdate(
    { reservationId: reservation.reservationId, status: 'capacity_denied' },
    {
      $set: {
        status: 'hold_pending',
        claimOwnerId: params.ownerId,
        claimExpiresAt: new Date(now.getTime() + HOLD_CLAIM_LEASE_MS),
        holdClaimedAt: now,
        lastErrorCode: null,
        lastErrorMessage: null,
      },
    },
    { new: true }
  );

  if (!claimed) {
    const reloaded =
      (await ResendQuotaReservation.findOne({
        reservationId: reservation.reservationId,
      })) ?? reservation;
    return {
      ok: false,
      reservation: reloaded,
      code: 'QUOTA_RESERVE_FAILED',
      error: 'Could not claim capacity_denied reservation for holding recovery',
    };
  }

  const promoted = await ResendQuotaReservation.findOneAndUpdate(
    {
      reservationId: reservation.reservationId,
      status: 'hold_pending',
      claimOwnerId: params.ownerId,
    },
    {
      $set: {
        status: 'account_reserved',
        claimOwnerId: params.ownerId,
        claimExpiresAt: new Date(now.getTime() + PREP_CLAIM_LEASE_MS),
      },
    },
    { new: true }
  );

  return {
    ok: Boolean(promoted),
    reservation: promoted ?? claimed,
    adoptedExistingHolding: true,
    code: promoted ? undefined : 'QUOTA_RESERVE_FAILED',
    error: promoted ? undefined : 'Failed to promote recovered holding',
  };
}

export async function claimSubmitPrepared(params: {
  reservationId: string;
  ownerId: string;
  now?: Date;
}): Promise<IResendQuotaReservation | null> {
  await connectDB();
  const now = params.now ?? new Date();
  return ResendQuotaReservation.findOneAndUpdate(
    {
      reservationId: params.reservationId,
      status: 'account_reserved',
      claimOwnerId: params.ownerId,
    },
    {
      $set: {
        status: 'submit_prepared',
        claimOwnerId: params.ownerId,
        claimExpiresAt: new Date(now.getTime() + PREP_CLAIM_LEASE_MS),
        submitPreparedAt: now,
      },
    },
    { new: true }
  );
}

export interface EmailTag {
  name: string;
  value: string;
}

const SIMPLE_EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function looksLikeEmailAddress(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed) return false;
  // Allow RFC5322 display-name form: "Name" <addr@host>
  const angle = trimmed.match(/<([^>]+)>$/);
  const addr = (angle?.[1] ?? trimmed).trim();
  return SIMPLE_EMAIL_RE.test(addr);
}

function normalizeAddressList(
  value: string | string[] | undefined,
): string[] | undefined {
  if (value == null) return undefined;
  const list = Array.isArray(value) ? value : [value];
  return list.map((v) => String(v).trim()).filter(Boolean);
}

export interface PreparedEmailPayload {
  from: string;
  to: string | string[];
  subject: string;
  html?: string;
  text?: string;
  replyTo?: string | string[];
  cc?: string | string[];
  bcc?: string | string[];
  tags?: EmailTag[];
}

export interface PreparedPayloadValidationResult {
  valid: boolean;
  payload: PreparedEmailPayload;
  error?: string;
}

export function buildAndValidatePreparedPayload(params: {
  reservationId: string;
  dedupeKey: string;
  basePayload: Omit<PreparedEmailPayload, 'tags'>;
  callerTags?: EmailTag[] | null;
}): PreparedPayloadValidationResult {
  const sanitizedTags: EmailTag[] = (params.callerTags ?? [])
    .filter((t) => t && typeof t.name === 'string' && t.name.trim() !== 'cl_rid')
    .map((t) => ({ name: t.name.trim(), value: String(t.value) }));

  sanitizedTags.push({
    name: 'cl_rid',
    value: params.reservationId,
  });

  sanitizedTags.push({
    name: 'cl_dkh',
    value: hashDedupeKeyForTag(params.dedupeKey),
  });

  const toList = normalizeAddressList(params.basePayload.to) ?? [];
  const replyTo = normalizeAddressList(params.basePayload.replyTo);
  const cc = normalizeAddressList(params.basePayload.cc);
  const bcc = normalizeAddressList(params.basePayload.bcc);

  const payload: PreparedEmailPayload = {
    from: String(params.basePayload.from ?? '').trim(),
    to: toList.length === 1 ? toList[0] : toList,
    subject: String(params.basePayload.subject ?? '').trim(),
    ...(params.basePayload.html != null
      ? { html: String(params.basePayload.html) }
      : {}),
    ...(params.basePayload.text != null
      ? { text: String(params.basePayload.text) }
      : {}),
    ...(replyTo ? { replyTo: replyTo.length === 1 ? replyTo[0] : replyTo } : {}),
    ...(cc ? { cc: cc.length === 1 ? cc[0] : cc } : {}),
    ...(bcc ? { bcc: bcc.length === 1 ? bcc[0] : bcc } : {}),
    tags: sanitizedTags,
  };

  if (!payload.from || !looksLikeEmailAddress(payload.from)) {
    return {
      valid: false,
      payload,
      error: 'Invalid or missing sender (from) address',
    };
  }

  if (toList.length === 0 || !toList.every(looksLikeEmailAddress)) {
    return {
      valid: false,
      payload,
      error: 'Invalid or missing recipient address(es)',
    };
  }

  if (!payload.subject) {
    return {
      valid: false,
      payload,
      error: 'Subject is required',
    };
  }

  const hasHtml =
    typeof payload.html === 'string' && payload.html.trim().length > 0;
  const hasText =
    typeof payload.text === 'string' && payload.text.trim().length > 0;
  if (!hasHtml && !hasText) {
    return {
      valid: false,
      payload,
      error: 'Either html or text content is required',
    };
  }

  for (const [label, list] of [
    ['replyTo', replyTo],
    ['cc', cc],
    ['bcc', bcc],
  ] as const) {
    if (list && !list.every(looksLikeEmailAddress)) {
      return {
        valid: false,
        payload,
        error: `Invalid ${label} address(es)`,
      };
    }
  }

  for (const tag of sanitizedTags) {
    if (!tag.name || tag.name.length > 256 || tag.value.length > 256) {
      return {
        valid: false,
        payload,
        error: 'Invalid tag name/value length',
      };
    }
  }

  const clRidEntries = (payload.tags ?? []).filter((t) => t.name === 'cl_rid');
  if (
    clRidEntries.length !== 1 ||
    !clRidEntries[0].value ||
    clRidEntries[0].value !== params.reservationId
  ) {
    return {
      valid: false,
      payload,
      error: 'Invalid or non-unique cl_rid tag during pre-provider validation',
    };
  }

  return { valid: true, payload };
}

export type MarkProviderInflightResult =
  | { ok: true; reservation: IResendQuotaReservation }
  | {
      ok: false;
      reason: 'cas_failed' | 'campaign_past_deadline';
      reservation: IResendQuotaReservation | null;
    };

/**
 * Irreversible provider-boundary CAS.
 * When `campaignMustBeBefore` is set, the filter requires MongoDB `$$NOW` to be
 * strictly before that absolute deadline (same semantics as isCampaignSendAllowed).
 *
 * Timestamps (`providerCallStartedAt`, `claimExpiresAt`, `updatedAt`) are written
 * from MongoDB `$$NOW` via an aggregation update pipeline — not application clocks.
 */
export async function markProviderInflight(params: {
  reservationId: string;
  ownerId: string;
  /**
   * @deprecated Ignored for timestamp writes. Boundary times use MongoDB `$$NOW`.
   * Retained so existing callers remain source-compatible.
   */
  now?: Date;
  /**
   * Absolute campaign deadline. When provided, the CAS includes
   * `$expr: { $lt: ['$$NOW', campaignMustBeBefore] }` so a concurrent wait
   * cannot succeed after the deadline.
   */
  campaignMustBeBefore?: Date;
}): Promise<MarkProviderInflightResult> {
  await connectDB();

  const deadline = params.campaignMustBeBefore;
  if (deadline != null && (!(deadline instanceof Date) || Number.isNaN(deadline.getTime()))) {
    const existing = await ResendQuotaReservation.findOne({
      reservationId: params.reservationId,
    });
    return {
      ok: false,
      reason: 'campaign_past_deadline',
      reservation: existing,
    };
  }

  const baseFilter: Record<string, unknown> = {
    reservationId: params.reservationId,
    status: 'submit_prepared',
    claimOwnerId: params.ownerId,
    $or: [
      { providerCallStartedAt: null },
      { providerCallStartedAt: { $exists: false } },
    ],
  };

  const filter: Record<string, unknown> =
    deadline != null
      ? {
          ...baseFilter,
          $expr: { $lt: ['$$NOW', deadline] },
        }
      : baseFilter;

  // Aggregation pipeline: all boundary times from the same MongoDB $$NOW.
  // $dateAdd requires MongoDB 5.0+ (project uses MongoDB 6.x drivers / MMS).
  const pipelineUpdate = [
    {
      $set: {
        status: 'provider_inflight',
        providerCallStartedAt: '$$NOW',
        claimOwnerId: params.ownerId,
        claimExpiresAt: {
          $dateAdd: {
            startDate: '$$NOW',
            unit: 'millisecond',
            amount: PREP_CLAIM_LEASE_MS,
          },
        },
        // Keep schema timestamps consistent under pipeline updates.
        updatedAt: '$$NOW',
      },
    },
  ];

  const updated = await ResendQuotaReservation.findOneAndUpdate(
    filter,
    pipelineUpdate,
    { new: true }
  );

  if (updated) {
    return { ok: true, reservation: updated };
  }

  if (deadline != null) {
    // Diagnose: same pre-provider claim without deadline → deadline blocked the CAS.
    const stillPreProvider = await ResendQuotaReservation.findOne({
      reservationId: params.reservationId,
      status: 'submit_prepared',
      claimOwnerId: params.ownerId,
      $or: [
        { providerCallStartedAt: null },
        { providerCallStartedAt: { $exists: false } },
      ],
    });
    if (stillPreProvider) {
      return {
        ok: false,
        reason: 'campaign_past_deadline',
        reservation: stillPreProvider,
      };
    }
  }

  const existing = await ResendQuotaReservation.findOne({
    reservationId: params.reservationId,
  });
  return { ok: false, reason: 'cas_failed', reservation: existing };
}

export async function markProviderUncertain(params: {
  reservationId: string;
  ownerId: string;
  notes: string;
  errorCode?: QuotaErrorCode;
}): Promise<IResendQuotaReservation | null> {
  await connectDB();
  return ResendQuotaReservation.findOneAndUpdate(
    {
      reservationId: params.reservationId,
      status: 'provider_inflight',
      claimOwnerId: params.ownerId,
    },
    {
      $set: {
        status: 'uncertain',
        reconcileNotes: params.notes,
        lastErrorCode: params.errorCode ?? 'QUOTA_UNCERTAIN',
        lastErrorMessage: params.notes,
      },
    },
    { new: true }
  );
}

export async function commitQuotaReservation(params: {
  reservationId: string;
  providerMessageId?: string | null;
  now?: Date;
}): Promise<{
  ok: boolean;
  reconcileNeeded?: boolean;
  reservation: IResendQuotaReservation | null;
}> {
  await connectDB();
  const now = params.now ?? new Date();
  const reservation = await ResendQuotaReservation.findOne({
    reservationId: params.reservationId,
  });

  if (!reservation || !reservation.utcDay) {
    return { ok: false, reconcileNeeded: true, reservation };
  }

  const dayKey = reservation.utcDay;
  const resId = reservation.reservationId;
  let dayDoc = await ensureDayDocument(dayKey);
  const settlement = getMapEntry(dayDoc.settledReservations, resId);

  if (settlement) {
    if (settlement.outcome === 'committed') {
      const updated = await ResendQuotaReservation.findOneAndUpdate(
        { reservationId: resId },
        {
          $set: {
            status: 'committed',
            ...(params.providerMessageId
              ? { providerMessageId: params.providerMessageId }
              : {}),
            providerAcceptedAt: reservation.providerAcceptedAt ?? now,
            claimOwnerId: null,
            claimExpiresAt: null,
          },
        },
        { new: true }
      );
      return { ok: true, reservation: updated };
    }

    const flagged = await ResendQuotaReservation.findOneAndUpdate(
      { reservationId: resId },
      {
        $set: {
          status: 'reconcile_needed',
          reconcileNotes:
            'Attempted commit settlement when day settlement was already released',
        },
      },
      { new: true }
    );
    return { ok: false, reconcileNeeded: true, reservation: flagged };
  }

  const holding = getMapEntry(dayDoc.inflightHoldings, resId);
  if (!holding) {
    const flagged = await ResendQuotaReservation.findOneAndUpdate(
      { reservationId: resId },
      {
        $set: {
          status: 'reconcile_needed',
          reconcileNotes:
            'Commit settlement missing inflightHolding and settlement marker',
        },
      },
      { new: true }
    );
    return { ok: false, reconcileNeeded: true, reservation: flagged };
  }

  const cls = holding.quotaClass;
  const settledDay = await ResendAccountQuotaDay.findOneAndUpdate(
    {
      utcDay: dayKey,
      [`inflightHoldings.${resId}.quotaClass`]: cls,
      [`settledReservations.${resId}`]: { $exists: false },
      inflightCount: { $gte: 1 },
      [`byClass.${cls}.inflight`]: { $gte: 1 },
    },
    {
      $inc: {
        inflightCount: -1,
        committedCount: 1,
        [`byClass.${cls}.inflight`]: -1,
        [`byClass.${cls}.committed`]: 1,
      },
      $unset: {
        [`inflightHoldings.${resId}`]: '',
      },
      $set: {
        [`settledReservations.${resId}`]: {
          outcome: 'committed',
          quotaClass: cls,
          settledAt: now,
        },
      },
    },
    { new: true }
  );

  if (!settledDay) {
    dayDoc = await ensureDayDocument(dayKey);
    const recheckedSettlement = getMapEntry(dayDoc.settledReservations, resId);
    if (recheckedSettlement?.outcome === 'committed') {
      const updated = await ResendQuotaReservation.findOneAndUpdate(
        { reservationId: resId },
        {
          $set: {
            status: 'committed',
            ...(params.providerMessageId
              ? { providerMessageId: params.providerMessageId }
              : {}),
            claimOwnerId: null,
            claimExpiresAt: null,
          },
        },
        { new: true }
      );
      return { ok: true, reservation: updated };
    }

    const flagged = await ResendQuotaReservation.findOneAndUpdate(
      { reservationId: resId },
      {
        $set: {
          status: 'reconcile_needed',
          reconcileNotes:
            'Commit settlement CAS failed due to counter/holding state guard',
        },
      },
      { new: true }
    );
    return { ok: false, reconcileNeeded: true, reservation: flagged };
  }

  const committedRes = await ResendQuotaReservation.findOneAndUpdate(
    { reservationId: resId },
    {
      $set: {
        status: 'committed',
        providerAcceptedAt: now,
        ...(params.providerMessageId
          ? { providerMessageId: params.providerMessageId }
          : {}),
        claimOwnerId: null,
        claimExpiresAt: null,
      },
    },
    { new: true }
  );

  return { ok: true, reservation: committedRes };
}

export async function markProviderAccepted(params: {
  reservationId: string;
  ownerId: string;
  providerMessageId: string;
  now?: Date;
}): Promise<{
  ok: boolean;
  reconcileNeeded?: boolean;
  reservation: IResendQuotaReservation | null;
}> {
  await connectDB();
  const now = params.now ?? new Date();
  const accepted = await ResendQuotaReservation.findOneAndUpdate(
    {
      reservationId: params.reservationId,
      status: 'provider_inflight',
      claimOwnerId: params.ownerId,
    },
    {
      $set: {
        status: 'provider_accepted',
        providerMessageId: params.providerMessageId,
        providerAcceptedAt: now,
      },
    },
    { new: true }
  );

  if (!accepted) {
    const existing = await ResendQuotaReservation.findOne({
      reservationId: params.reservationId,
    });
    return { ok: false, reservation: existing };
  }

  return commitQuotaReservation({
    reservationId: params.reservationId,
    providerMessageId: params.providerMessageId,
    now,
  });
}

export async function releaseQuotaReservation(params: {
  reservationId: string;
  ownerId: string;
  now?: Date;
}): Promise<{
  ok: boolean;
  reconcileNeeded?: boolean;
  reservation: IResendQuotaReservation | null;
}> {
  await connectDB();
  const now = params.now ?? new Date();
  const existing = await ResendQuotaReservation.findOne({
    reservationId: params.reservationId,
  });

  if (!existing || !existing.utcDay) {
    return { ok: false, reconcileNeeded: true, reservation: existing };
  }

  // Provider boundary: never release. Do not mutate ownership for foreign workers.
  if (existing.providerCallStartedAt != null) {
    if (existing.claimOwnerId === params.ownerId) {
      const flagged = await ResendQuotaReservation.findOneAndUpdate(
        {
          reservationId: existing.reservationId,
          claimOwnerId: params.ownerId,
          providerCallStartedAt: { $ne: null },
        },
        {
          $set: {
            status: 'reconcile_needed',
            reconcileNotes:
              'Blocked attempt to release reservation with non-null providerCallStartedAt',
          },
        },
        { new: true }
      );
      return { ok: false, reconcileNeeded: true, reservation: flagged ?? existing };
    }
    return { ok: false, reservation: existing };
  }

  // Owner-fenced CAS: stale workers cannot steal release_pending.
  const prepRelease = await ResendQuotaReservation.findOneAndUpdate(
    {
      reservationId: existing.reservationId,
      claimOwnerId: params.ownerId,
      status: { $in: ['account_reserved', 'submit_prepared', 'release_pending'] },
      $or: [
        { providerCallStartedAt: null },
        { providerCallStartedAt: { $exists: false } },
      ],
    },
    {
      $set: {
        status: 'release_pending',
        claimOwnerId: params.ownerId,
        claimExpiresAt: new Date(now.getTime() + PREP_CLAIM_LEASE_MS),
      },
    },
    { new: true }
  );

  if (!prepRelease) {
    const reloaded =
      (await ResendQuotaReservation.findOne({
        reservationId: params.reservationId,
      })) ?? existing;
    return { ok: false, reservation: reloaded };
  }

  const dayKey = existing.utcDay;
  const resId = existing.reservationId;
  let dayDoc = await ensureDayDocument(dayKey);
  const settlement = getMapEntry(dayDoc.settledReservations, resId);

  if (settlement?.outcome === 'released') {
    const releasedRes = await ResendQuotaReservation.findOneAndUpdate(
      { reservationId: resId },
      {
        $set: {
          status: 'released',
          claimOwnerId: null,
          claimExpiresAt: null,
        },
      },
      { new: true }
    );
    return { ok: true, reservation: releasedRes };
  }

  const holding = getMapEntry(dayDoc.inflightHoldings, resId);
  if (!holding) {
    const flagged = await ResendQuotaReservation.findOneAndUpdate(
      { reservationId: resId },
      {
        $set: {
          status: 'reconcile_needed',
          reconcileNotes:
            'Release settlement missing inflightHolding without released settlement marker',
        },
      },
      { new: true }
    );
    return { ok: false, reconcileNeeded: true, reservation: flagged };
  }

  const cls = holding.quotaClass;
  const releasedDay = await ResendAccountQuotaDay.findOneAndUpdate(
    {
      utcDay: dayKey,
      [`inflightHoldings.${resId}.quotaClass`]: cls,
      [`settledReservations.${resId}`]: { $exists: false },
      inflightCount: { $gte: 1 },
      [`byClass.${cls}.inflight`]: { $gte: 1 },
    },
    {
      $inc: {
        inflightCount: -1,
        [`byClass.${cls}.inflight`]: -1,
      },
      $unset: {
        [`inflightHoldings.${resId}`]: '',
      },
      $set: {
        [`settledReservations.${resId}`]: {
          outcome: 'released',
          quotaClass: cls,
          settledAt: now,
          neverHeld: false,
        },
      },
    },
    { new: true }
  );

  if (!releasedDay) {
    dayDoc = await ensureDayDocument(dayKey);
    const rechecked = getMapEntry(dayDoc.settledReservations, resId);
    if (rechecked?.outcome === 'released') {
      const releasedRes = await ResendQuotaReservation.findOneAndUpdate(
        { reservationId: resId },
        {
          $set: {
            status: 'released',
            claimOwnerId: null,
            claimExpiresAt: null,
          },
        },
        { new: true }
      );
      return { ok: true, reservation: releasedRes };
    }
    const flagged = await ResendQuotaReservation.findOneAndUpdate(
      { reservationId: resId },
      {
        $set: {
          status: 'reconcile_needed',
          reconcileNotes: 'Release settlement CAS failed counter/holding guard',
        },
      },
      { new: true }
    );
    return { ok: false, reconcileNeeded: true, reservation: flagged };
  }

  const finalRes = await ResendQuotaReservation.findOneAndUpdate(
    { reservationId: resId },
    {
      $set: {
        status: 'released',
        claimOwnerId: null,
        claimExpiresAt: null,
      },
    },
    { new: true }
  );

  return { ok: true, reservation: finalRes };
}

export async function abandonUnheldReservation(params: {
  reservationId: string;
  now?: Date;
}): Promise<{ ok: boolean; reservation: IResendQuotaReservation | null }> {
  await connectDB();
  const now = params.now ?? new Date();
  const reservation = await ResendQuotaReservation.findOne({
    reservationId: params.reservationId,
  });
  if (!reservation || !reservation.utcDay) {
    return { ok: false, reservation };
  }

  if (reservation.providerCallStartedAt != null) {
    return { ok: false, reservation };
  }

  const dayKey = reservation.utcDay;
  const resId = reservation.reservationId;
  await ensureDayDocument(dayKey);

  await ResendAccountQuotaDay.findOneAndUpdate(
    {
      utcDay: dayKey,
      [`inflightHoldings.${resId}`]: { $exists: false },
      [`settledReservations.${resId}`]: { $exists: false },
    },
    {
      $set: {
        [`settledReservations.${resId}`]: {
          outcome: 'released',
          quotaClass: reservation.quotaClass,
          settledAt: now,
          neverHeld: true,
        },
      },
    },
    { new: true }
  );

  const dayAfterG1 = await ensureDayDocument(dayKey);
  const g1Marker = getMapEntry(dayAfterG1.settledReservations, resId);
  if (!g1Marker || g1Marker.outcome !== 'released') {
    const reloaded = await ResendQuotaReservation.findOne({
      reservationId: resId,
    });
    return { ok: false, reservation: reloaded };
  }

  const g2Res = await ResendQuotaReservation.findOneAndUpdate(
    {
      reservationId: resId,
      status: { $in: ['intent', 'hold_pending', 'capacity_denied'] },
      $or: [
        { providerCallStartedAt: null },
        { providerCallStartedAt: { $exists: false } },
      ],
    },
    {
      $set: {
        status: 'released',
        claimOwnerId: null,
        claimExpiresAt: null,
      },
    },
    { new: true }
  );

  const finalRes =
    g2Res ?? (await ResendQuotaReservation.findOne({ reservationId: resId }));
  return { ok: Boolean(finalRes?.status === 'released'), reservation: finalRes };
}

export async function reclaimExpiredLease(params: {
  reservationId: string;
  targetStatus:
    | 'hold_pending'
    | 'account_reserved'
    | 'submit_prepared'
    | 'release_pending';
  newOwnerId: string;
  now?: Date;
}): Promise<IResendQuotaReservation | null> {
  await connectDB();
  const now = params.now ?? new Date();
  const leaseMs =
    params.targetStatus === 'hold_pending'
      ? HOLD_CLAIM_LEASE_MS
      : PREP_CLAIM_LEASE_MS;

  const timestampPatch: Record<string, Date> =
    params.targetStatus === 'hold_pending'
      ? { holdClaimedAt: now }
      : params.targetStatus === 'submit_prepared'
      ? { submitPreparedAt: now }
      : {};

  // account_reserved reclaim transfers ownership only — day holding must already exist
  // (adopt; never second $inc). Provider-boundary rows are excluded by filter.
  return ResendQuotaReservation.findOneAndUpdate(
    {
      reservationId: params.reservationId,
      status: params.targetStatus,
      claimExpiresAt: { $lte: now },
      $or: [
        { providerCallStartedAt: null },
        { providerCallStartedAt: { $exists: false } },
      ],
    },
    {
      $set: {
        claimOwnerId: params.newOwnerId,
        claimExpiresAt: new Date(now.getTime() + leaseMs),
        ...timestampPatch,
      },
    },
    { new: true }
  );
}

/**
 * Repin a never-held `capacity_denied` reservation onto the current UTC day so the
 * same logical dedupeKey can retry after midnight without a second historical pin.
 * Forbidden if holding/settlement/provider boundary evidence exists.
 */
export async function repinCapacityDeniedToCurrentUtcDay(params: {
  reservationId: string;
  ownerId: string;
  now?: Date;
}): Promise<{
  ok: boolean;
  reservation: IResendQuotaReservation | null;
  code?: QuotaErrorCode;
  error?: string;
  repinned?: boolean;
}> {
  await connectDB();
  const now = params.now ?? new Date();
  const currentDay = utcDayKey(now);
  const reservation = await ResendQuotaReservation.findOne({
    reservationId: params.reservationId,
  });
  if (!reservation) {
    return {
      ok: false,
      reservation: null,
      code: 'QUOTA_RESERVE_FAILED',
      error: 'Reservation not found',
    };
  }

  if (reservation.providerCallStartedAt != null) {
    return {
      ok: false,
      reservation,
      code: 'QUOTA_RESERVE_FAILED',
      error: 'Cannot repin after provider boundary',
    };
  }

  if (reservation.status !== 'capacity_denied') {
    return { ok: true, reservation, repinned: false };
  }

  if (!reservation.utcDay) {
    return {
      ok: false,
      reservation,
      code: 'QUOTA_RESERVE_FAILED',
      error: 'capacity_denied missing utcDay',
    };
  }

  if (reservation.utcDay === currentDay) {
    return { ok: true, reservation, repinned: false };
  }

  const oldDay = await ensureDayDocument(reservation.utcDay);
  const oldHolding = getMapEntry(oldDay.inflightHoldings, reservation.reservationId);
  const oldSettlement = getMapEntry(
    oldDay.settledReservations,
    reservation.reservationId
  );
  if (oldHolding || oldSettlement) {
    const flagged = await ResendQuotaReservation.findOneAndUpdate(
      {
        reservationId: reservation.reservationId,
        status: 'capacity_denied',
        $or: [
          { providerCallStartedAt: null },
          { providerCallStartedAt: { $exists: false } },
        ],
      },
      {
        $set: {
          status: 'reconcile_needed',
          reconcileNotes:
            'capacity_denied repin blocked: unexpected holding/settlement on prior utcDay',
        },
      },
      { new: true }
    );
    return {
      ok: false,
      reservation: flagged ?? reservation,
      code: 'QUOTA_RESERVE_FAILED',
      error: 'Unexpected holding/settlement on prior day',
    };
  }

  const repinned = await ResendQuotaReservation.findOneAndUpdate(
    {
      reservationId: reservation.reservationId,
      status: 'capacity_denied',
      utcDay: reservation.utcDay,
      $or: [
        { providerCallStartedAt: null },
        { providerCallStartedAt: { $exists: false } },
      ],
    },
    {
      $set: {
        utcDay: currentDay,
        status: 'hold_pending',
        claimOwnerId: params.ownerId,
        claimExpiresAt: new Date(now.getTime() + HOLD_CLAIM_LEASE_MS),
        holdClaimedAt: now,
        lastErrorCode: null,
        lastErrorMessage: null,
      },
    },
    { new: true }
  );

  if (!repinned) {
    const reloaded = await ResendQuotaReservation.findOne({
      reservationId: params.reservationId,
    });
    return {
      ok: false,
      reservation: reloaded,
      code: 'QUOTA_RESERVE_FAILED',
      error: 'Lost capacity_denied repin race',
    };
  }

  await ensureDayDocument(currentDay);
  return { ok: true, reservation: repinned, repinned: true };
}

export async function reconcileWebhookEmailSent(params: {
  emailId?: string | null;
  clRid?: string | null;
  now?: Date;
}): Promise<{
  outcome:
    | 'settled'
    | 'already_committed'
    | 'quarantined_conflict'
    | 'quarantined_missing_boundary_proof'
    | 'uncorrelated';
  reservation?: IResendQuotaReservation | null;
}> {
  await connectDB();
  const now = params.now ?? new Date();
  const emailId = (params.emailId ?? '').trim() || null;
  const clRid = (params.clRid ?? '').trim() || null;

  const byMsg = emailId
    ? await ResendQuotaReservation.findOne({ providerMessageId: emailId })
    : null;

  const byRid = clRid
    ? await ResendQuotaReservation.findOne({ reservationId: clRid })
    : null;

  if (byMsg && byRid && byMsg.reservationId !== byRid.reservationId) {
    const msgFlagged = await ResendQuotaReservation.findOneAndUpdate(
      { reservationId: byMsg.reservationId },
      {
        $set: {
          status: 'reconcile_needed',
          reconcileNotes: `Webhook conflict: email_id=${emailId} matched ${byMsg.reservationId}, cl_rid=${clRid} matched ${byRid.reservationId}`,
        },
      },
      { new: true }
    );
    await ResendQuotaReservation.findOneAndUpdate(
      { reservationId: byRid.reservationId },
      {
        $set: {
          status: 'reconcile_needed',
          reconcileNotes: `Webhook conflict: cl_rid=${clRid} matched ${byRid.reservationId}, email_id=${emailId} matched ${byMsg.reservationId}`,
        },
      }
    );
    return { outcome: 'quarantined_conflict', reservation: msgFlagged };
  }

  const candidate = byMsg ?? byRid;
  if (!candidate) {
    return { outcome: 'uncorrelated', reservation: null };
  }

  if (clRid && candidate.reservationId !== clRid) {
    const flagged = await ResendQuotaReservation.findOneAndUpdate(
      { reservationId: candidate.reservationId },
      {
        $set: {
          status: 'reconcile_needed',
          reconcileNotes: `Webhook cl_rid mismatch: expected ${candidate.reservationId}, got ${clRid}`,
        },
      },
      { new: true }
    );
    return { outcome: 'quarantined_conflict', reservation: flagged };
  }

  if (
    emailId &&
    candidate.providerMessageId &&
    candidate.providerMessageId !== emailId
  ) {
    const flagged = await ResendQuotaReservation.findOneAndUpdate(
      { reservationId: candidate.reservationId },
      {
        $set: {
          status: 'reconcile_needed',
          reconcileNotes: `Webhook email_id mismatch: expected ${candidate.providerMessageId}, got ${emailId}`,
        },
      },
      { new: true }
    );
    return { outcome: 'quarantined_conflict', reservation: flagged };
  }

  if (candidate.providerCallStartedAt == null) {
    const flagged = await ResendQuotaReservation.findOneAndUpdate(
      { reservationId: candidate.reservationId },
      {
        $set: {
          status: 'reconcile_needed',
          reconcileNotes:
            'Webhook email.sent matched reservation but providerCallStartedAt is null; not auto-settled',
        },
      },
      { new: true }
    );
    return {
      outcome: 'quarantined_missing_boundary_proof',
      reservation: flagged,
    };
  }

  if (candidate.status === 'committed') {
    const updated =
      emailId && !candidate.providerMessageId
        ? await ResendQuotaReservation.findOneAndUpdate(
            {
              reservationId: candidate.reservationId,
              $or: [
                { providerMessageId: null },
                { providerMessageId: { $exists: false } },
              ],
            },
            { $set: { providerMessageId: emailId } },
            { new: true }
          )
        : candidate;
    return { outcome: 'already_committed', reservation: updated };
  }

  if (emailId && !candidate.providerMessageId) {
    await ResendQuotaReservation.findOneAndUpdate(
      {
        reservationId: candidate.reservationId,
        $or: [
          { providerMessageId: null },
          { providerMessageId: { $exists: false } },
        ],
      },
      { $set: { providerMessageId: emailId } }
    );
  }

  const settled = await commitQuotaReservation({
    reservationId: candidate.reservationId,
    providerMessageId: emailId ?? candidate.providerMessageId,
    now,
  });

  return {
    outcome: settled.ok ? 'settled' : 'already_committed',
    reservation: settled.reservation,
  };
}
