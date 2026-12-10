/**
 * Canary recipient parsing — poster User ObjectIds only.
 * No email override is accepted (campaign send resolves email from User).
 */

import mongoose from 'mongoose';

export type CanaryRecipient = { recruiterId: string };

/**
 * Parse poster User IDs only. Rejects id:email forms so operators cannot
 * redirect canary traffic to an arbitrary address.
 */
export function parseCanaryRecipients(raw: string | undefined): CanaryRecipient[] {
  if (!raw?.trim()) {
    throw new Error(
      'Set CANARY_RECIPIENTS to 1–2 poster User ObjectIds: id[,id] (email overrides are not accepted)',
    );
  }
  const parts = raw
    .split(',')
    .map((p) => p.trim())
    .filter(Boolean);
  if (parts.length < 1 || parts.length > 2) {
    throw new Error('CANARY_RECIPIENTS must contain 1 or 2 poster User IDs');
  }
  return parts.map((part) => {
    if (part.includes(':') || part.includes('@')) {
      // Do not echo the entry — it may contain an email address.
      throw new Error(
        'Invalid CANARY_RECIPIENTS entry: provide poster User ObjectId only (no email override)',
      );
    }
    if (!mongoose.Types.ObjectId.isValid(part)) {
      throw new Error('Invalid poster User ObjectId in CANARY_RECIPIENTS');
    }
    return { recruiterId: part };
  });
}
