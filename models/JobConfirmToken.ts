import mongoose, { Schema, Document, Model } from 'mongoose';

export const JOB_CONFIRM_TOKEN_PURPOSE = 'job_validity_confirm' as const;
export type JobConfirmTokenPurpose = typeof JOB_CONFIRM_TOKEN_PURPOSE;

export interface IJobConfirmToken extends Document {
  /** SHA-256 hex digest of the raw token. Never store the raw token. */
  tokenHash: string;
  jobId: mongoose.Types.ObjectId;
  recruiterId: mongoose.Types.ObjectId;
  purpose: JobConfirmTokenPurpose;
  expiresAt: Date;
  /**
   * Set when the token is permanently consumed (successful confirm or permanent failure).
   * In-progress standalone claims use claimId/claimExpiresAt instead.
   */
  usedAt?: Date | null;
  /**
   * Standalone-fallback lease owner id (random). Only this holder may complete/release
   * until claimExpiresAt; after that another request may reclaim.
   */
  claimId?: string | null;
  /** When the current standalone claim lease expires (reclaimable afterward). */
  claimExpiresAt?: Date | null;
  /** True after shared confirmation service succeeds for this token. */
  confirmSucceeded?: boolean | null;
  /** Last confirmation failure code/message for recovery diagnostics (no secrets). */
  lastErrorCode?: string | null;
  lastErrorMessage?: string | null;
  createdAt: Date;
  updatedAt: Date;
}

const JobConfirmTokenSchema = new Schema(
  {
    tokenHash: {
      type: String,
      required: true,
      unique: true,
      index: true,
    },
    jobId: {
      type: Schema.Types.ObjectId,
      ref: 'Job',
      required: true,
      index: true,
    },
    recruiterId: {
      type: Schema.Types.ObjectId,
      ref: 'User',
      required: true,
      index: true,
    },
    purpose: {
      type: String,
      required: true,
      enum: [JOB_CONFIRM_TOKEN_PURPOSE],
      default: JOB_CONFIRM_TOKEN_PURPOSE,
      index: true,
    },
    expiresAt: {
      type: Date,
      required: true,
      index: true,
    },
    usedAt: {
      type: Date,
      default: null,
      index: true,
    },
    claimId: {
      type: String,
      default: null,
      index: true,
    },
    claimExpiresAt: {
      type: Date,
      default: null,
      index: true,
    },
    confirmSucceeded: {
      type: Boolean,
      default: null,
    },
    lastErrorCode: {
      type: String,
      default: null,
    },
    lastErrorMessage: {
      type: String,
      default: null,
    },
  },
  { timestamps: true }
);

// TTL: remove documents once expiresAt has passed (MongoDB TTL monitor).
JobConfirmTokenSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

const JobConfirmToken =
  (mongoose.models.JobConfirmToken as Model<IJobConfirmToken>) ||
  mongoose.model<IJobConfirmToken>('JobConfirmToken', JobConfirmTokenSchema);

export default JobConfirmToken;
