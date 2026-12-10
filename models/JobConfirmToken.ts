import mongoose, { Schema, Document, Model } from 'mongoose';

export const JOB_CONFIRM_TOKEN_PURPOSE = 'job_validity_confirm' as const;
export const JOB_CONFIRM_DIGEST_PURPOSE = 'job_validity_campaign_digest' as const;
export type JobConfirmTokenPurpose =
  | typeof JOB_CONFIRM_TOKEN_PURPOSE
  | typeof JOB_CONFIRM_DIGEST_PURPOSE;

export interface IJobConfirmToken extends Document {
  /** SHA-256 hex digest of the raw token. Never store the raw token. */
  tokenHash: string;
  /**
   * Primary / first bound job (required for schema index compatibility).
   * Digest tokens also set `boundJobIds` to the full displayed set.
   */
  jobId: mongoose.Types.ObjectId;
  /**
   * When purpose is digest: exact job ids displayed in the campaign email.
   * Confirm must not expand beyond this set. Fresh eligibility uses Phase 1
   * `canConfirmJob` per id at confirm time.
   */
  boundJobIds?: mongoose.Types.ObjectId[];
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
    boundJobIds: {
      type: [{ type: Schema.Types.ObjectId, ref: 'Job' }],
      default: undefined,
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
      enum: [JOB_CONFIRM_TOKEN_PURPOSE, JOB_CONFIRM_DIGEST_PURPOSE],
      default: JOB_CONFIRM_TOKEN_PURPOSE,
      index: true,
    },
    expiresAt: {
      type: Date,
      required: true,
      // TTL only — see explicit expireAfterSeconds: 0 index below.
      // Do not also set index: true (would conflict with the TTL declaration).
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
