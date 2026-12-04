/**
 * Recruiter-facing validity status labels (Phase 2).
 * Pure helpers — safe for client and server.
 */

import {
  getEffectiveExpiry,
  hasClosingDatePassed,
  isValidityExpired,
} from '@/lib/jobs/jobValidity';

export const EXPIRING_SOON_DAYS = 14;
const MS_PER_DAY = 24 * 60 * 60 * 1000;

export type JobConfirmUiStatus =
  | 'active'
  | 'expiring_soon'
  | 'confirmation_required'
  | 'closed';

export type JobConfirmUiStatusLabel =
  | 'Active'
  | 'Expiring soon'
  | 'Confirmation required'
  | 'Closed';

const STATUS_LABELS: Record<JobConfirmUiStatus, JobConfirmUiStatusLabel> = {
  active: 'Active',
  expiring_soon: 'Expiring soon',
  confirmation_required: 'Confirmation required',
  closed: 'Closed',
};

export function getJobConfirmUiStatusLabel(
  status: JobConfirmUiStatus,
): JobConfirmUiStatusLabel {
  return STATUS_LABELS[status];
}

/**
 * Derive recruiter dashboard validity status.
 * - Closed: recruiter closesAt is at/before now (must update closesAt first).
 * - Confirmation required: validity window has lapsed (confirm to reactivate/extend).
 * - Expiring soon: effective expiry within EXPIRING_SOON_DAYS.
 * - Active: otherwise (including legacy jobs with no expiry dates).
 */
export function getJobConfirmUiStatus(
  job: {
    validThrough?: Date | string | null;
    closesAt?: Date | string | null;
    published?: boolean | null;
  },
  now: Date = new Date(),
): JobConfirmUiStatus {
  if (hasClosingDatePassed(job.closesAt, now)) {
    return 'closed';
  }

  if (isValidityExpired(job, now)) {
    return 'confirmation_required';
  }

  const effective = getEffectiveExpiry(job);
  if (effective) {
    const msLeft = effective.getTime() - now.getTime();
    if (msLeft > 0 && msLeft <= EXPIRING_SOON_DAYS * MS_PER_DAY) {
      return 'expiring_soon';
    }
  }

  return 'active';
}

/** Whether the dashboard should offer authenticated Confirm Job. */
export function shouldShowConfirmJobButton(status: JobConfirmUiStatus): boolean {
  return status === 'expiring_soon' || status === 'confirmation_required';
}

export function formatJobExpiryDate(
  value: Date | string | null | undefined,
): string | null {
  if (value == null || value === '') return null;
  const d = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(d.getTime())) return null;
  return d.toLocaleDateString(undefined, { dateStyle: 'medium' });
}
