import mongoose, { Schema, Document, Model } from 'mongoose';

/**
 * Durable campaign email send ledger (Phase 3C.4.2 / 3C.4.4).
 * Unique on dedupeKey → one logical message per campaign/wave/recruiter.
 * Never store raw confirmation tokens or full confirmation URLs.
 *
 * Status meanings:
 * - pending: not yet claimed
 * - claimed: worker holds lease; may or may not have budgetHeld
 * - submitted: provider accepted (messageId set); not proof of delivery
 * - delivered: provider delivered event received
 * - failed: definite pre-submit failure or permanent provider failure
 * - suppressed: address suppressed / hard bounce / complaint
 * - budget_deferred: daily operational budget exhausted
 *
 * Budget: a logical message consumes at most one daily slot (budgetHeld).
 * A slot is an attempted-send reservation, not confirmed delivery.
 * Hard bounce does not free the slot for another recruiter.
 */

export type CampaignEmailLedgerWave =
  | 'announcement'
  | 'cat3_confirm'
  | 'cat3_reminder';

export type CampaignEmailLedgerStatus =
  | 'pending'
  | 'claimed'
  | 'submitted'
  | 'delivered'
  | 'failed'
  | 'suppressed'
  | 'budget_deferred'
  /** @deprecated prefer `submitted` — retained for older rows */
  | 'sent';

export type CampaignEmailRecipientCategory =
  | 'audience_a_cat2_only'
  | 'audience_b_cat3';

export interface ICampaignEmailLedger extends Document {
  campaignId: string;
  wave: CampaignEmailLedgerWave;
  recruiterId: mongoose.Types.ObjectId;
  recipientCategory: CampaignEmailRecipientCategory;
  dedupeKey: string;
  status: CampaignEmailLedgerStatus;
  attemptCount: number;
  jobIds: string[];
  claimId?: string | null;
  claimExpiresAt?: Date | null;
  /** True once this logical message has consumed a daily budget slot. */
  budgetHeld?: boolean;
  /** Claim that first established budgetHeld (stale workers must not release). */
  budgetReservedByClaimId?: string | null;
  utcBudgetDay?: string | null;
  providerMessageId?: string | null;
  /** Set when provider submission is known to have started/succeeded. */
  providerSubmittedAt?: Date | null;
  deliveredAt?: Date | null;
  lastErrorCode?: string | null;
  lastErrorMessage?: string | null;
  sentAt?: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

const CampaignEmailLedgerSchema = new Schema(
  {
    campaignId: { type: String, required: true, index: true },
    wave: {
      type: String,
      required: true,
      enum: ['announcement', 'cat3_confirm', 'cat3_reminder'],
    },
    recruiterId: {
      type: Schema.Types.ObjectId,
      ref: 'User',
      required: true,
      index: true,
    },
    recipientCategory: {
      type: String,
      required: true,
      enum: ['audience_a_cat2_only', 'audience_b_cat3'],
    },
    dedupeKey: {
      type: String,
      required: true,
      unique: true,
      index: true,
    },
    status: {
      type: String,
      required: true,
      enum: [
        'pending',
        'claimed',
        'submitted',
        'delivered',
        'failed',
        'suppressed',
        'budget_deferred',
        'sent',
      ],
      default: 'pending',
      index: true,
    },
    attemptCount: { type: Number, required: true, default: 0, min: 0 },
    jobIds: { type: [String], default: [] },
    claimId: { type: String, default: null },
    claimExpiresAt: { type: Date, default: null },
    budgetHeld: { type: Boolean, default: false },
    budgetReservedByClaimId: { type: String, default: null },
    utcBudgetDay: { type: String, default: null },
    providerMessageId: { type: String, default: null, index: true, sparse: true },
    providerSubmittedAt: { type: Date, default: null },
    deliveredAt: { type: Date, default: null },
    lastErrorCode: { type: String, default: null },
    lastErrorMessage: { type: String, default: null },
    sentAt: { type: Date, default: null },
  },
  { timestamps: true },
);

CampaignEmailLedgerSchema.index({ campaignId: 1, wave: 1, status: 1 });
CampaignEmailLedgerSchema.index({ campaignId: 1, utcBudgetDay: 1, status: 1 });

const CampaignEmailLedger =
  (mongoose.models.CampaignEmailLedger as Model<ICampaignEmailLedger>) ||
  mongoose.model<ICampaignEmailLedger>(
    'CampaignEmailLedger',
    CampaignEmailLedgerSchema,
  );

export default CampaignEmailLedger;
