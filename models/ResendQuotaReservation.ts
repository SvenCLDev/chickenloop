import mongoose, { Schema, Document, Model } from 'mongoose';
import type { QuotaClass } from './ResendAccountQuotaDay';

export const RESERVATION_STATUSES = [
  'intent',
  'hold_pending',
  'capacity_denied',
  'account_reserved',
  'submit_prepared',
  'release_pending',
  'provider_inflight',
  'provider_accepted',
  'committed',
  'released',
  'uncertain',
  'reconcile_needed',
] as const;

export type ReservationStatus = (typeof RESERVATION_STATUSES)[number];

export interface IResendQuotaReservation extends Document {
  reservationId: string;
  dedupeKey: string;
  utcDay: string | null;
  quotaClass: QuotaClass;
  status: ReservationStatus;

  claimOwnerId: string | null;
  claimExpiresAt: Date | null;

  holdClaimedAt: Date | null;
  submitPreparedAt: Date | null;
  providerCallStartedAt: Date | null;
  providerAcceptedAt: Date | null;
  providerMessageId: string | null;

  idempotencyKey: string;

  category: string;
  eventType: string;
  userId: string | null;
  recipientFingerprint: string | null;

  lastErrorCode: string | null;
  lastErrorMessage: string | null;
  reconcileNotes: string | null;

  createdAt: Date;
  updatedAt: Date;
}

const ResendQuotaReservationSchema = new Schema<IResendQuotaReservation>(
  {
    reservationId: {
      type: String,
      required: true,
      immutable: true,
      match: /^[0-9a-fA-F-]{36}$/,
    },
    dedupeKey: {
      type: String,
      required: true,
      immutable: true,
      maxlength: 256,
    },
    utcDay: {
      type: String,
      default: null,
      match: /^\d{4}-\d{2}-\d{2}$/,
    },
    quotaClass: {
      type: String,
      enum: ['transactional_normal', 'transactional_critical', 'campaign'],
      required: true,
    },
    status: {
      type: String,
      enum: RESERVATION_STATUSES,
      required: true,
      default: 'intent',
    },

    claimOwnerId: { type: String, default: null },
    claimExpiresAt: { type: Date, default: null },

    holdClaimedAt: { type: Date, default: null },
    submitPreparedAt: { type: Date, default: null },
    providerCallStartedAt: { type: Date, default: null },
    providerAcceptedAt: { type: Date, default: null },
    providerMessageId: { type: String, default: null },

    idempotencyKey: {
      type: String,
      required: true,
      maxlength: 256,
    },

    category: { type: String, required: true },
    eventType: { type: String, required: true },
    userId: { type: String, default: null },
    recipientFingerprint: { type: String, default: null },

    lastErrorCode: { type: String, default: null },
    lastErrorMessage: { type: String, default: null },
    reconcileNotes: { type: String, default: null },
  },
  {
    timestamps: true,
  }
);

function extractFindOneAndUpdateSetFields(
  update: unknown,
): Record<string, unknown> | null {
  if (!update) return null;
  // Aggregation pipeline update: merge $set stages (incl. $$NOW expressions).
  if (Array.isArray(update)) {
    const merged: Record<string, unknown> = {};
    for (const stage of update) {
      if (
        stage &&
        typeof stage === 'object' &&
        '$set' in (stage as Record<string, unknown>) &&
        (stage as { $set?: unknown }).$set &&
        typeof (stage as { $set: unknown }).$set === 'object'
      ) {
        Object.assign(merged, (stage as { $set: Record<string, unknown> }).$set);
      }
    }
    return merged;
  }
  if (typeof update === 'object') {
    const u = update as Record<string, unknown>;
    return (u.$set as Record<string, unknown> | undefined) ?? u;
  }
  return null;
}

ResendQuotaReservationSchema.pre('findOneAndUpdate', function () {
  const update = this.getUpdate();
  const setObj = extractFindOneAndUpdateSetFields(update);
  if (!setObj) return;

  if (
    'providerCallStartedAt' in setObj &&
    setObj.providerCallStartedAt !== null
  ) {
    const filter = this.getFilter();
    const enforcesNull =
      filter.providerCallStartedAt === null ||
      (Array.isArray(filter.$or) &&
        filter.$or.some(
          (clause: Record<string, unknown>) =>
            clause.providerCallStartedAt === null ||
            (typeof clause.providerCallStartedAt === 'object' &&
              clause.providerCallStartedAt !== null &&
              '$exists' in clause.providerCallStartedAt)
        ));

    if (!enforcesNull) {
      throw new Error(
        'Invariant violation: providerCallStartedAt may only be set when currently null/absent'
      );
    }
  }
});

ResendQuotaReservationSchema.index({ reservationId: 1 }, { unique: true });
ResendQuotaReservationSchema.index({ dedupeKey: 1 }, { unique: true });
ResendQuotaReservationSchema.index({ utcDay: 1, status: 1 });
ResendQuotaReservationSchema.index({ status: 1, updatedAt: 1 });
ResendQuotaReservationSchema.index({ providerMessageId: 1 }, { sparse: true });

export const ResendQuotaReservation: Model<IResendQuotaReservation> =
  mongoose.models.ResendQuotaReservation ||
  mongoose.model<IResendQuotaReservation>(
    'ResendQuotaReservation',
    ResendQuotaReservationSchema
  );

export default ResendQuotaReservation;
