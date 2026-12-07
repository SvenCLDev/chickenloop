import mongoose, { Schema, Document, Model } from 'mongoose';

/**
 * Narrow email-health record for recruiter addresses (Phase 3C.4.4).
 * Used to suppress automated campaign sends after hard bounce / complaint.
 * A bounce is not proof the recruiter left or the company closed.
 */

export type RecruiterEmailHealthStatus =
  | 'active'
  | 'soft_bounce'
  | 'hard_bounce'
  | 'suppressed'
  | 'needs_review';

export interface IRecruiterEmailHealth extends Document {
  /** Normalized lowercase trimmed email */
  emailNormalized: string;
  userId?: mongoose.Types.ObjectId | null;
  status: RecruiterEmailHealthStatus;
  consecutiveSoftBounces: number;
  /**
   * Svix/provider event ids already applied to soft-bounce counting.
   * Prevents webhook retries from double-incrementing consecutiveSoftBounces.
   */
  appliedWebhookEventIds?: string[];
  lastEventType?: string | null;
  lastProviderMessageId?: string | null;
  lastProviderEventId?: string | null;
  lastBounceAt?: Date | null;
  lastDeliveredAt?: Date | null;
  suppressedAt?: Date | null;
  suppressionReason?: string | null;
  needsReview: boolean;
  reviewNote?: string | null;
  createdAt: Date;
  updatedAt: Date;
}

const RecruiterEmailHealthSchema = new Schema(
  {
    emailNormalized: {
      type: String,
      required: true,
      unique: true,
      index: true,
      lowercase: true,
      trim: true,
    },
    userId: {
      type: Schema.Types.ObjectId,
      ref: 'User',
      default: null,
      index: true,
    },
    status: {
      type: String,
      required: true,
      enum: ['active', 'soft_bounce', 'hard_bounce', 'suppressed', 'needs_review'],
      default: 'active',
      index: true,
    },
    consecutiveSoftBounces: { type: Number, required: true, default: 0, min: 0 },
    appliedWebhookEventIds: { type: [String], default: [] },
    lastEventType: { type: String, default: null },
    lastProviderMessageId: { type: String, default: null },
    lastProviderEventId: { type: String, default: null },
    lastBounceAt: { type: Date, default: null },
    lastDeliveredAt: { type: Date, default: null },
    suppressedAt: { type: Date, default: null },
    suppressionReason: { type: String, default: null },
    needsReview: { type: Boolean, required: true, default: false, index: true },
    reviewNote: { type: String, default: null },
  },
  { timestamps: true },
);

RecruiterEmailHealthSchema.index({ status: 1, needsReview: 1 });

const RecruiterEmailHealth =
  (mongoose.models.RecruiterEmailHealth as Model<IRecruiterEmailHealth>) ||
  mongoose.model<IRecruiterEmailHealth>(
    'RecruiterEmailHealth',
    RecruiterEmailHealthSchema,
  );

export default RecruiterEmailHealth;

export function normalizeRecruiterEmail(email: string): string {
  return email.trim().toLowerCase();
}

export function isRecruiterEmailSuppressedForCampaign(
  status: RecruiterEmailHealthStatus,
): boolean {
  return (
    status === 'hard_bounce' ||
    status === 'suppressed' ||
    status === 'needs_review'
  );
}
