import mongoose, { Schema, Document, Model } from 'mongoose';

/**
 * Durable campaign email send ledger (Phase 3C.4.2 / 3C.4.4).
 * Unique on dedupeKey → one logical message per campaign/wave/recruiter.
 * Never store raw confirmation tokens or full confirmation URLs.
 *
 * Status meanings:
 * - pending: not yet claimed
 * - claimed: worker holds lease; may or may not have budgetHeld
 * - submit_fenced: durable exclusive right to call the provider with the currently
 *   linked digestTokenId. Lease expiry alone must NOT allow reclaim or token
 *   supersession (provider may still be in flight). Recovery is reconciliation
 *   or an explicit safe operation — never automatic lease-based retry/retoken.
 * - submitted: provider accepted (messageId set); not proof of delivery
 * - delivered: provider delivered event received
 * - failed: definite pre-submit failure or permanent provider failure
 * - suppressed: address suppressed / hard bounce / complaint
 * - budget_deferred: daily operational / account-quota capacity exhausted — retry next UTC day
 * - uncertain: provider call may have started; await webhook reconciliation (no blind resend)
 *
 * Budget: a logical message consumes at most one daily slot (budgetHeld).
 * A slot is an attempted-send reservation, not confirmed delivery.
 * Hard bounce does not free the slot for another recruiter.
 *
 * Submission fence transitions:
 *   claimed → submit_fenced (atomic; requires unexpired claimId + digestTokenId)
 *   submit_fenced → submitted | uncertain | failed (owning claim only)
 *   submit_fenced is NOT reclaimable via ordinary claim/lease expiry.
 */

export type CampaignEmailLedgerWave =
  | 'announcement'
  | 'cat3_confirm'
  | 'cat3_reminder';

export type CampaignEmailLedgerStatus =
  | 'pending'
  | 'claimed'
  | 'submit_fenced'
  | 'submitted'
  | 'delivered'
  | 'failed'
  | 'suppressed'
  | 'budget_deferred'
  | 'uncertain'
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
  /** When eligibility was last snapshotted under claim (Cat3 prepare). */
  eligibilitySnapshotAt?: Date | null;
  /** JobConfirmToken _id for the digest token bound to jobIds (never raw token). */
  digestTokenId?: mongoose.Types.ObjectId | null;
  claimId?: string | null;
  claimExpiresAt?: Date | null;
  /** When the submission fence was acquired (exclusive provider submit right). */
  submissionFenceAt?: Date | null;
  /** True once this logical message has consumed a daily budget slot. */
  budgetHeld?: boolean;
  /**
   * True once this logical message has consumed a lifetime pilot recipient slot
   * (`CampaignEmailBudgetDay` utcDay=__pilot_total__). Retained across resume
   * so retries cannot exceed the authorized recipient cap.
   */
  pilotHeld?: boolean;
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
        'submit_fenced',
        'submitted',
        'delivered',
        'failed',
        'suppressed',
        'budget_deferred',
        'uncertain',
        'sent',
      ],
      default: 'pending',
      index: true,
    },
    attemptCount: { type: Number, required: true, default: 0, min: 0 },
    jobIds: { type: [String], default: [] },
    eligibilitySnapshotAt: { type: Date, default: null },
    digestTokenId: {
      type: Schema.Types.ObjectId,
      ref: 'JobConfirmToken',
      default: null,
    },
    claimId: { type: String, default: null },
    claimExpiresAt: { type: Date, default: null },
    submissionFenceAt: { type: Date, default: null },
    budgetHeld: { type: Boolean, default: false },
    pilotHeld: { type: Boolean, default: false },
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
