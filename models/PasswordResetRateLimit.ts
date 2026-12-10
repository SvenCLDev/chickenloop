import mongoose, { Schema, Document, Model } from 'mongoose';

/**
 * Distributed hard rate limit for password-reset requests.
 * Bucket key is typically `ip:<hash>` or `email:<normalized>` for a UTC day window.
 * Fail-closed callers treat missing DB as deny.
 */

export interface IPasswordResetRateLimit extends Document {
  /** Unique bucket key, e.g. `ip:sha256:…:2026-12-08` */
  key: string;
  count: number;
  /** UTC day YYYY-MM-DD for operational clarity */
  utcDay: string;
  createdAt: Date;
  updatedAt: Date;
}

const PasswordResetRateLimitSchema = new Schema(
  {
    key: { type: String, required: true, unique: true, index: true },
    count: { type: Number, required: true, default: 0, min: 0 },
    utcDay: { type: String, required: true, index: true },
  },
  { timestamps: true },
);

/** TTL: keep counters ~48h so UTC-day buckets age out. */
export const PASSWORD_RESET_RATE_LIMIT_TTL_SECONDS = 2 * 24 * 60 * 60;

PasswordResetRateLimitSchema.index(
  { updatedAt: 1 },
  { expireAfterSeconds: PASSWORD_RESET_RATE_LIMIT_TTL_SECONDS },
);

const PasswordResetRateLimit =
  (mongoose.models.PasswordResetRateLimit as Model<IPasswordResetRateLimit>) ||
  mongoose.model<IPasswordResetRateLimit>(
    'PasswordResetRateLimit',
    PasswordResetRateLimitSchema,
  );

export default PasswordResetRateLimit;
