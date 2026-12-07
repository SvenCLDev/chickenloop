/**
 * Recruiter email-health helpers for campaign suppression (Phase 3C.4.4 / 3C.4.6.2).
 */

import mongoose from 'mongoose';
import RecruiterEmailHealth, {
  isRecruiterEmailSuppressedForCampaign,
  normalizeRecruiterEmail,
  type RecruiterEmailHealthStatus,
} from '@/models/RecruiterEmailHealth';
import ResendWebhookEffectDedup, {
  softBounceEffectKey,
} from '@/models/ResendWebhookEffectDedup';

export { normalizeRecruiterEmail, isRecruiterEmailSuppressedForCampaign };

const SOFT_BOUNCE_SUPPRESS_AFTER = 3;

export async function getRecruiterEmailHealth(email: string) {
  const emailNormalized = normalizeRecruiterEmail(email);
  return RecruiterEmailHealth.findOne({ emailNormalized }).lean();
}

export async function isEmailSuppressedForCampaignSend(
  email: string,
): Promise<boolean> {
  const row = await getRecruiterEmailHealth(email);
  if (!row) return false;
  return isRecruiterEmailSuppressedForCampaign(row.status);
}

export async function recordEmailDelivered(params: {
  email: string;
  userId?: string | null;
  providerMessageId?: string | null;
  providerEventId?: string | null;
  now?: Date;
}): Promise<void> {
  const emailNormalized = normalizeRecruiterEmail(params.email);
  const now = params.now ?? new Date();
  await RecruiterEmailHealth.findOneAndUpdate(
    { emailNormalized },
    {
      $set: {
        emailNormalized,
        userId:
          params.userId && mongoose.Types.ObjectId.isValid(params.userId)
            ? new mongoose.Types.ObjectId(params.userId)
            : undefined,
        lastDeliveredAt: now,
        lastEventType: 'email.delivered',
        lastProviderMessageId: params.providerMessageId ?? null,
        lastProviderEventId: params.providerEventId ?? null,
        consecutiveSoftBounces: 0,
      },
      $setOnInsert: {
        status: 'active',
        needsReview: false,
      },
    },
    { upsert: true },
  );
  // Do not downgrade hard_bounce/suppressed to active on a late delivered event
  // for a different message — only clear soft streak when currently soft/active.
  await RecruiterEmailHealth.updateOne(
    {
      emailNormalized,
      status: { $in: ['active', 'soft_bounce'] },
    },
    { $set: { status: 'active', consecutiveSoftBounces: 0 } },
  );
}

export async function recordHardBounce(params: {
  email: string;
  userId?: string | null;
  providerMessageId?: string | null;
  providerEventId?: string | null;
  reason?: string;
  now?: Date;
}): Promise<void> {
  const emailNormalized = normalizeRecruiterEmail(params.email);
  const now = params.now ?? new Date();
  await RecruiterEmailHealth.findOneAndUpdate(
    { emailNormalized },
    {
      $set: {
        emailNormalized,
        userId:
          params.userId && mongoose.Types.ObjectId.isValid(params.userId)
            ? new mongoose.Types.ObjectId(params.userId)
            : undefined,
        status: 'hard_bounce',
        needsReview: true,
        reviewNote:
          'Hard bounce — verify whether contact left, address changed, or is obsolete. Do not infer company closure.',
        lastBounceAt: now,
        suppressedAt: now,
        suppressionReason: params.reason ?? 'hard_bounce',
        lastEventType: 'email.bounced',
        lastProviderMessageId: params.providerMessageId ?? null,
        lastProviderEventId: params.providerEventId ?? null,
      },
      $setOnInsert: { consecutiveSoftBounces: 0 },
    },
    { upsert: true },
  );
}

/**
 * Soft-bounce counter with at-most-once semantics per webhook svixId.
 *
 * Fence: unique ResendWebhookEffectDedup key `soft_bounce:<svixId>` (TTL 14d).
 * Insert fence first; only the winning insert may $inc. No email-only $inc fallback.
 *
 * Crash after fence insert but before $inc → under-count (fail-safe for suppression).
 * Replay after fence exists → no increment.
 * appliedWebhookEventIds is no longer written (bounded dedupe collection replaces it).
 */
export async function recordSoftBounce(params: {
  email: string;
  userId?: string | null;
  providerMessageId?: string | null;
  providerEventId?: string | null;
  /**
   * Webhook path must set true so increments cannot run without a svixId fence.
   * Legacy/manual callers may omit (unfenced $inc — documented limitation).
   */
  requireEventId?: boolean;
  now?: Date;
}): Promise<{
  status: RecruiterEmailHealthStatus;
  consecutiveSoftBounces: number;
  applied?: boolean;
}> {
  const emailNormalized = normalizeRecruiterEmail(params.email);
  const now = params.now ?? new Date();
  const eventId = params.providerEventId?.trim() || null;

  const readHealth = async () => {
    const row = await RecruiterEmailHealth.findOne({ emailNormalized }).lean();
    return {
      status: (row?.status as RecruiterEmailHealthStatus) ?? 'soft_bounce',
      consecutiveSoftBounces: row?.consecutiveSoftBounces ?? 0,
    };
  };

  if (params.requireEventId && !eventId) {
    const existing = await readHealth();
    return { ...existing, applied: false };
  }

  if (eventId) {
    const key = softBounceEffectKey(eventId);
    try {
      await ResendWebhookEffectDedup.create({
        key,
        effect: 'soft_bounce',
        svixId: eventId,
      });
    } catch (error: unknown) {
      const code =
        error && typeof error === 'object' && 'code' in error
          ? (error as { code?: number }).code
          : undefined;
      if (code === 11000) {
        const existing = await readHealth();
        return { ...existing, applied: false };
      }
      throw error;
    }
  }

  const userObjectId =
    params.userId && mongoose.Types.ObjectId.isValid(params.userId)
      ? new mongoose.Types.ObjectId(params.userId)
      : undefined;

  // Won the dedupe fence (or no eventId). At most one $inc on this path.
  // Never fall back to an email-only second $inc when the primary update returns null.
  const updateBody = {
    $set: {
      emailNormalized,
      userId: userObjectId,
      lastBounceAt: now,
      lastEventType: 'email.bounced.soft',
      lastProviderMessageId: params.providerMessageId ?? null,
      lastProviderEventId: eventId,
    },
    $inc: { consecutiveSoftBounces: 1 },
    $setOnInsert: {
      status: 'soft_bounce',
      needsReview: false,
    },
  };

  type HealthDoc = {
    status: RecruiterEmailHealthStatus;
    consecutiveSoftBounces: number;
    needsReview?: boolean;
    suppressedAt?: Date | null;
    suppressionReason?: string | null;
    reviewNote?: string | null;
    save: () => Promise<unknown>;
  };

  let updated: HealthDoc | null = null;
  try {
    updated = (await RecruiterEmailHealth.findOneAndUpdate(
      { emailNormalized },
      updateBody,
      { upsert: true, new: true },
    )) as HealthDoc | null;
  } catch (error: unknown) {
    const code =
      error && typeof error === 'object' && 'code' in error
        ? (error as { code?: number }).code
        : undefined;
    if (code === 11000) {
      // Unique emailNormalized insert race: retry a single conditional update on the
      // existing row (still only after fence win). Not an email-only unguarded fallback
      // from a null primary — this is duplicate-key recovery.
      updated = (await RecruiterEmailHealth.findOneAndUpdate(
        { emailNormalized },
        {
          $set: updateBody.$set,
          $inc: updateBody.$inc,
        },
        { new: true },
      )) as HealthDoc | null;
    } else {
      throw error;
    }
  }

  if (!updated) {
    // Prefer under-count over a second unguarded $inc.
    const existing = await readHealth();
    return { ...existing, applied: false };
  }

  if (
    updated.status !== 'hard_bounce' &&
    updated.status !== 'suppressed' &&
    updated.consecutiveSoftBounces >= SOFT_BOUNCE_SUPPRESS_AFTER
  ) {
    updated.status = 'needs_review';
    updated.needsReview = true;
    updated.suppressedAt = now;
    updated.suppressionReason = 'repeated_soft_bounce';
    updated.reviewNote =
      'Repeated soft bounces — review address; do not auto-close company.';
    await updated.save();
  } else if (updated.status === 'active') {
    updated.status = 'soft_bounce';
    await updated.save();
  }

  return {
    status: updated.status,
    consecutiveSoftBounces: updated.consecutiveSoftBounces,
    applied: true,
  };
}

export async function recordComplaint(params: {
  email: string;
  userId?: string | null;
  providerMessageId?: string | null;
  providerEventId?: string | null;
  now?: Date;
}): Promise<void> {
  const emailNormalized = normalizeRecruiterEmail(params.email);
  const now = params.now ?? new Date();
  await RecruiterEmailHealth.findOneAndUpdate(
    { emailNormalized },
    {
      $set: {
        emailNormalized,
        userId:
          params.userId && mongoose.Types.ObjectId.isValid(params.userId)
            ? new mongoose.Types.ObjectId(params.userId)
            : undefined,
        status: 'suppressed',
        needsReview: true,
        reviewNote: 'Spam complaint — do not resume automated sends without review.',
        suppressedAt: now,
        suppressionReason: 'complaint',
        lastEventType: 'email.complained',
        lastProviderMessageId: params.providerMessageId ?? null,
        lastProviderEventId: params.providerEventId ?? null,
      },
    },
    { upsert: true },
  );
}

export function softBounceRetryAllowed(params: {
  consecutiveSoftBounces: number;
  now: Date;
  campaignDeadline: Date;
}): boolean {
  if (params.now.getTime() >= params.campaignDeadline.getTime()) return false;
  return params.consecutiveSoftBounces < SOFT_BOUNCE_SUPPRESS_AFTER;
}
