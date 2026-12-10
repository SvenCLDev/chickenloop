import mongoose, { Schema, Document, Model } from 'mongoose';

/**
 * Durable Resend/Svix webhook event log (Phase 3C.4.6 / 3C.4.6.2).
 * Unique on svixId. Supports claim leases so failed/interrupted processing can retry.
 * First persisted payload metadata is authoritative for retries.
 * Never store raw confirmation tokens, confirmation URLs, or email bodies.
 */

export type ResendWebhookEventScope =
  | 'reference'
  | 'campaign'
  | 'unmatched'
  | 'ignored';

export type ResendWebhookProcessingStatus =
  | 'pending'
  | 'processing'
  | 'processed'
  | 'failed';

export interface IResendWebhookEvent extends Document {
  /** Svix delivery id — unique provider event key */
  svixId: string;
  /** Authoritative event type from first persisted delivery */
  eventType: string;
  /** Safe fingerprint of type/message/recipient/bounce — not a full payload */
  payloadFingerprint?: string | null;
  providerMessageId?: string | null;
  /**
   * Authoritative `cl_rid` tag from first delivery (quota reservationId), if present.
   * Used for email.sent correlation when local providerMessageId was never persisted.
   */
  clRid?: string | null;
  /** Authoritative recipient from first delivery (normalized), if present */
  recipientEmail?: string | null;
  /** Authoritative bounce.type from first delivery, if present */
  bounceType?: string | null;
  status: ResendWebhookProcessingStatus;
  attemptCount: number;
  claimId?: string | null;
  claimExpiresAt?: Date | null;
  lastAttemptedAt?: Date | null;
  processedAt?: Date | null;
  scope: ResendWebhookEventScope;
  outcome?: string | null;
  /** Safe diagnostic only — no tokens/URLs/bodies */
  detail?: string | null;
  lastErrorCode?: string | null;
  lastErrorMessage?: string | null;
  createdAt: Date;
  updatedAt: Date;
}

const ResendWebhookEventSchema = new Schema(
  {
    svixId: { type: String, required: true, unique: true, index: true },
    eventType: { type: String, required: true, index: true },
    payloadFingerprint: { type: String, default: null },
    providerMessageId: { type: String, default: null, index: true, sparse: true },
    clRid: { type: String, default: null, index: true, sparse: true },
    recipientEmail: { type: String, default: null },
    bounceType: { type: String, default: null },
    status: {
      type: String,
      required: true,
      enum: ['pending', 'processing', 'processed', 'failed'],
      default: 'pending',
      index: true,
    },
    attemptCount: { type: Number, required: true, default: 0, min: 0 },
    claimId: { type: String, default: null },
    claimExpiresAt: { type: Date, default: null },
    lastAttemptedAt: { type: Date, default: null },
    processedAt: { type: Date, default: null },
    scope: {
      type: String,
      required: true,
      enum: ['reference', 'campaign', 'unmatched', 'ignored'],
      default: 'ignored',
    },
    outcome: { type: String, default: null },
    detail: { type: String, default: null },
    lastErrorCode: { type: String, default: null },
    lastErrorMessage: { type: String, default: null },
  },
  { timestamps: true },
);

ResendWebhookEventSchema.index({ status: 1, claimExpiresAt: 1 });

const ResendWebhookEvent =
  (mongoose.models.ResendWebhookEvent as Model<IResendWebhookEvent>) ||
  mongoose.model<IResendWebhookEvent>(
    'ResendWebhookEvent',
    ResendWebhookEventSchema,
  );

export default ResendWebhookEvent;
