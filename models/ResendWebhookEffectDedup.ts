import mongoose, { Schema, Document, Model } from 'mongoose';

/**
 * Bounded side-effect deduplication for Resend webhook replays (Phase 3C.4.6.2).
 *
 * Unique `key` (e.g. `soft_bounce:<svixId>`) ensures at-most-once application of
 * non-idempotent increments without relying on an unbounded array.
 *
 * Retention: TTL on createdAt = 14 days. This is an operational bound for delayed
 * provider retries — not a guarantee derived from Resend/Svix docs in-repo.
 * Events replayed after TTL expiry could theoretically re-apply; 14d exceeds
 * typical webhook retry windows. Prefer under-application after TTL over
 * unbounded growth or unsafe truncation of in-document arrays.
 */

export const RESEND_WEBHOOK_EFFECT_DEDUP_TTL_SECONDS = 14 * 24 * 60 * 60;

export type ResendWebhookEffectKind = 'soft_bounce';

export interface IResendWebhookEffectDedup extends Document {
  key: string;
  effect: ResendWebhookEffectKind;
  svixId: string;
  createdAt: Date;
  updatedAt: Date;
}

export function softBounceEffectKey(svixId: string): string {
  return `soft_bounce:${svixId}`;
}

const ResendWebhookEffectDedupSchema = new Schema(
  {
    key: { type: String, required: true, unique: true, index: true },
    effect: {
      type: String,
      required: true,
      enum: ['soft_bounce'],
      index: true,
    },
    svixId: { type: String, required: true, index: true },
  },
  { timestamps: true },
);

ResendWebhookEffectDedupSchema.index(
  { createdAt: 1 },
  { expireAfterSeconds: RESEND_WEBHOOK_EFFECT_DEDUP_TTL_SECONDS },
);

const ResendWebhookEffectDedup =
  (mongoose.models.ResendWebhookEffectDedup as Model<IResendWebhookEffectDedup>) ||
  mongoose.model<IResendWebhookEffectDedup>(
    'ResendWebhookEffectDedup',
    ResendWebhookEffectDedupSchema,
  );

export default ResendWebhookEffectDedup;
