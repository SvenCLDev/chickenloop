import mongoose from 'mongoose';
import connectDB from '@/lib/db';
import CV from '@/models/CV';
import User from '@/models/User';
import ReferenceVerificationToken from '@/models/ReferenceVerificationToken';
import { applyReferenceEmailBounceToCv } from '@/lib/talentNetwork/applyReferenceEmailBounce';
import { sendReferenceEmailBounced } from '@/lib/email/sendReferenceEmailBounced';
import { findSeasonalExperienceForToken } from '@/lib/talentNetwork/mergeSeasonalExperience';

export type HandleReferenceEmailBounceInput = {
  resendMessageId: string;
  bounceType?: string;
};

/**
 * Ownership stages for webhook claim fencing (Phase 3C.4.6.3).
 * Callers should throw (e.g. LostWebhookClaimError) to abort immediately.
 * These are check-then-act guards — not atomic with the subsequent Mongo write.
 */
export type ReferenceBounceOwnershipStage =
  | 'before_load'
  | 'before_token_persist'
  | 'before_cv_persist'
  | 'before_notify';

export type HandleReferenceEmailBounceOptions = {
  /**
   * Fresh ownership assertion at meaningful boundaries.
   * Must throw on lost claim — do not return false and continue.
   */
  assertOwnership?: (
    stage: ReferenceBounceOwnershipStage,
  ) => Promise<void> | void;
  /**
   * @deprecated Prefer assertOwnership('before_notify'). Kept for older callers.
   * Return false / throw to skip notify.
   */
  beforeNotify?: () => Promise<boolean> | boolean;
};

export type HandleReferenceEmailBounceResult =
  | {
      ok: true;
      outcome:
        | 'updated'
        | 'noop'
        | 'unknown_message'
        | 'updated_notify_skipped';
    }
  | { ok: false; error: string };

/**
 * Correlate a Resend bounce/fail event to a reference token and notify the job seeker.
 *
 * Notification remains best-effort / preferentially at-most-once after durable bounce
 * mark. Ownership checks before notify reduce stale-worker duplicates but a
 * check-then-send TOCTOU remains (not exactly-once).
 */
export async function handleReferenceEmailBounce(
  input: HandleReferenceEmailBounceInput,
  options?: HandleReferenceEmailBounceOptions,
): Promise<HandleReferenceEmailBounceResult> {
  const messageId = input.resendMessageId?.trim();
  if (!messageId) {
    return { ok: false, error: 'Missing Resend message id' };
  }

  await options?.assertOwnership?.('before_load');

  await connectDB();

  const tokenDoc = await ReferenceVerificationToken.findOne({
    resendMessageId: messageId,
  });

  if (!tokenDoc) {
    return { ok: true, outcome: 'unknown_message' };
  }

  const cv = await CV.findById(tokenDoc.cvId);
  if (!cv) {
    await options?.assertOwnership?.('before_token_persist');
    tokenDoc.bouncedAt = tokenDoc.bouncedAt ?? new Date();
    tokenDoc.bounceType = input.bounceType ?? tokenDoc.bounceType ?? 'bounced';
    tokenDoc.expiresAt = new Date();
    await tokenDoc.save();
    return { ok: true, outcome: 'noop' };
  }

  const applyResult = applyReferenceEmailBounceToCv(cv, tokenDoc, {
    bounceType: input.bounceType,
  });

  if (applyResult.status === 'noop') {
    return { ok: true, outcome: 'noop' };
  }

  // Persist sequentially so a lost claim between token and CV stops CV write + notify.
  await options?.assertOwnership?.('before_token_persist');
  await tokenDoc.save();

  await options?.assertOwnership?.('before_cv_persist');
  await cv.save();

  if (applyResult.status === 'missing_entry') {
    return { ok: true, outcome: 'noop' };
  }

  const jobSeeker = await User.findById(cv.jobSeeker).select('name email').lean();
  const notifyEmail =
    (typeof jobSeeker?.email === 'string' && jobSeeker.email.trim()) ||
    (typeof cv.email === 'string' && cv.email.trim()) ||
    '';

  if (notifyEmail) {
    await options?.assertOwnership?.('before_notify');

    if (options?.beforeNotify) {
      const allowed = await options.beforeNotify();
      if (!allowed) {
        return { ok: true, outcome: 'updated_notify_skipped' };
      }
    }

    const entry = findSeasonalExperienceForToken(cv.seasonalExperience, {
      _id: tokenDoc._id as mongoose.Types.ObjectId,
      experienceEntryId: tokenDoc.experienceEntryId,
      schoolName: tokenDoc.schoolName,
      managerEmail: tokenDoc.managerEmail,
      seasonLabel: tokenDoc.seasonLabel,
    });

    // Remaining race: ownership checked above; send is external and not atomic with claim.
    await sendReferenceEmailBounced({
      jobSeekerEmail: notifyEmail,
      jobSeekerName: jobSeeker?.name || cv.fullName,
      jobSeekerUserId: cv.jobSeeker ? String(cv.jobSeeker) : undefined,
      schoolName: applyResult.schoolName,
      seasonLabel: applyResult.seasonLabel || entry?.seasonTag,
      managerEmail: applyResult.managerEmail,
    });
  }

  return { ok: true, outcome: 'updated' };
}
