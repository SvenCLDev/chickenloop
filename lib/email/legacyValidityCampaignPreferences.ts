/**
 * F3 — Legacy validity Cat3 campaign preference enforcement.
 *
 * Cat3 waves remain CRITICAL_TRANSACTIONAL for category/quota/footer behaviour,
 * but must still respect recruiter `applicationUpdates`. This module is
 * campaign-specific and must not be used to change global CRITICAL rules.
 */

import connectDB from '@/lib/db';
import EmailPreferences from '@/models/EmailPreferences';
import { isCat3CampaignEventType, isCat3CampaignWave } from '@/lib/email/campaignSendControls';
import type { CampaignWave } from '@/lib/jobs/legacyValidityCampaign';

export type Cat3ApplicationUpdatesDecision =
  | { status: 'allow' }
  | { status: 'suppress'; reason: string }
  | { status: 'fail_closed'; reason: string };

export function isLegacyValidityCat3PreferenceEvent(
  eventType: string | null | undefined,
): boolean {
  return isCat3CampaignEventType(eventType);
}

export function isLegacyValidityCat3PreferenceWave(
  wave: CampaignWave | string | null | undefined,
): boolean {
  return isCat3CampaignWave(wave);
}

/**
 * Evaluate `applicationUpdates` for Cat3 campaign sends.
 *
 * - Missing preference document → allow (existing default).
 * - `applicationUpdates === true` → allow.
 * - `applicationUpdates === false` → suppress (explicit opt-out only).
 * - Existing document with missing/undefined field → allow (schema default is
 *   true/required; historical lean rows without the field follow default-allow).
 * - Lookup / DB error → fail closed (do not send).
 * - Missing userId → fail closed (cannot verify preference for campaign).
 *
 * Do not use truthiness (`!applicationUpdates`): that would treat undefined as opt-out.
 */
export async function evaluateCat3CampaignApplicationUpdates(
  userId: string | undefined,
): Promise<Cat3ApplicationUpdatesDecision> {
  if (!userId || !String(userId).trim()) {
    return {
      status: 'fail_closed',
      reason: 'Missing userId for Cat3 campaign preference check',
    };
  }

  try {
    await connectDB();
    const preferences = await EmailPreferences.findOne({ userId }).lean();

    // Missing document: established default-allow (same as canSendEmail IMPORTANT path).
    if (!preferences) {
      return { status: 'allow' };
    }

    // Explicit false only — undefined/missing field on an existing doc → allow.
    if (preferences.applicationUpdates === false) {
      return {
        status: 'suppress',
        reason: 'User has disabled application update emails',
      };
    }

    return { status: 'allow' };
  } catch (error: unknown) {
    console.error(
      '[Cat3 Campaign Preferences] Failed to load applicationUpdates:',
      error,
    );
    return {
      status: 'fail_closed',
      reason: 'Failed to load email preferences for Cat3 campaign',
    };
  }
}
