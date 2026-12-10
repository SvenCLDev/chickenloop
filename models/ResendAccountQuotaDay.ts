import mongoose, { Schema, Document, Model } from 'mongoose';

export type QuotaClass =
  | 'transactional_normal'
  | 'transactional_critical'
  | 'campaign';

export type SettlementOutcome = 'committed' | 'released';

export interface IClassCounter {
  committed: number;
  inflight: number;
}

export interface IInflightHolding {
  quotaClass: QuotaClass;
  heldAt: Date;
  holdClaimOwnerId?: string;
}

export interface ISettledReservation {
  outcome: SettlementOutcome;
  quotaClass: QuotaClass;
  settledAt: Date;
  neverHeld?: boolean;
}

export interface IResendAccountQuotaDay extends Document {
  utcDay: string;
  committedCount: number;
  inflightCount: number;
  byClass: {
    transactional_normal: IClassCounter;
    transactional_critical: IClassCounter;
    campaign: IClassCounter;
  };
  inflightHoldings: Record<string, IInflightHolding>;
  settledReservations: Record<string, ISettledReservation>;
  createdAt: Date;
  updatedAt: Date;
}

const ClassCounterSchema = new Schema<IClassCounter>(
  {
    committed: { type: Number, required: true, default: 0, min: 0 },
    inflight: { type: Number, required: true, default: 0, min: 0 },
  },
  { _id: false }
);

const InflightHoldingSchema = new Schema<IInflightHolding>(
  {
    quotaClass: {
      type: String,
      enum: ['transactional_normal', 'transactional_critical', 'campaign'],
      required: true,
    },
    heldAt: { type: Date, required: true },
    holdClaimOwnerId: { type: String, required: false },
  },
  { _id: false }
);

const SettledReservationSchema = new Schema<ISettledReservation>(
  {
    outcome: {
      type: String,
      enum: ['committed', 'released'],
      required: true,
    },
    quotaClass: {
      type: String,
      enum: ['transactional_normal', 'transactional_critical', 'campaign'],
      required: true,
    },
    settledAt: { type: Date, required: true },
    neverHeld: { type: Boolean, required: false },
  },
  { _id: false }
);

const ResendAccountQuotaDaySchema = new Schema<IResendAccountQuotaDay>(
  {
    utcDay: {
      type: String,
      required: true,
      match: /^\d{4}-\d{2}-\d{2}$/,
    },
    committedCount: { type: Number, required: true, default: 0, min: 0 },
    inflightCount: { type: Number, required: true, default: 0, min: 0 },
    byClass: {
      transactional_normal: {
        type: ClassCounterSchema,
        required: true,
        default: () => ({ committed: 0, inflight: 0 }),
      },
      transactional_critical: {
        type: ClassCounterSchema,
        required: true,
        default: () => ({ committed: 0, inflight: 0 }),
      },
      campaign: {
        type: ClassCounterSchema,
        required: true,
        default: () => ({ committed: 0, inflight: 0 }),
      },
    },
    inflightHoldings: {
      type: Map,
      of: InflightHoldingSchema,
      default: () => ({}),
    },
    settledReservations: {
      type: Map,
      of: SettledReservationSchema,
      default: () => ({}),
    },
  },
  {
    timestamps: true,
    minimize: false,
  }
);

ResendAccountQuotaDaySchema.index({ utcDay: 1 }, { unique: true });

export const ResendAccountQuotaDay: Model<IResendAccountQuotaDay> =
  mongoose.models.ResendAccountQuotaDay ||
  mongoose.model<IResendAccountQuotaDay>(
    'ResendAccountQuotaDay',
    ResendAccountQuotaDaySchema
  );

export default ResendAccountQuotaDay;
