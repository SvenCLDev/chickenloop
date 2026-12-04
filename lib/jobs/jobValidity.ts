/**
 * Job validity / expiry helpers (Phase 1).
 * UTC-based date arithmetic; no DB side effects.
 */

export const JOB_VALIDITY_DAYS = 90;
const MS_PER_DAY = 24 * 60 * 60 * 1000;

export type JobValidityFields = {
  validThrough?: Date | string | null;
  closesAt?: Date | string | null;
  datePosted?: Date | string | null;
  published?: boolean | null;
  expiredAt?: Date | string | null;
};

function asDate(value: Date | string | null | undefined): Date | null {
  if (value == null) return null;
  const d = value instanceof Date ? value : new Date(value);
  return Number.isNaN(d.getTime()) ? null : d;
}

/** Parse a date input; returns null if missing/invalid. */
export function parseOptionalDate(value: unknown): Date | null {
  if (value == null || value === '') return null;
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : value;
  }
  if (typeof value === 'string' || typeof value === 'number') {
    const d = new Date(value);
    return Number.isNaN(d.getTime()) ? null : d;
  }
  return null;
}

/** True when value is a finite Date (or parseable to one). */
export function isValidDateInput(value: unknown): boolean {
  return parseOptionalDate(value) != null;
}

/** Add N calendar days in UTC (fixed 24h * N; avoids local DST skew in Node). */
export function addDaysUtc(from: Date, days: number): Date {
  return new Date(from.getTime() + days * MS_PER_DAY);
}

/** Validity window end: timestamp + 90 days. */
export function calculateValidityEnd(from: Date): Date {
  return addDaysUtc(from, JOB_VALIDITY_DAYS);
}

/**
 * Effective public expiry: earlier of validThrough and closesAt when both set.
 * Missing validThrough → null (legacy: do not treat as expired in Phase 1).
 */
export function getEffectiveExpiry(
  job: Pick<JobValidityFields, 'validThrough' | 'closesAt'>,
): Date | null {
  const validThrough = asDate(job.validThrough ?? null);
  const closesAt = asDate(job.closesAt ?? null);
  if (validThrough && closesAt) {
    return validThrough.getTime() <= closesAt.getTime() ? validThrough : closesAt;
  }
  return validThrough ?? closesAt;
}

/**
 * Whether validity has lapsed at `now`.
 * Legacy jobs with no validThrough and no closesAt → false (not expired by date).
 */
export function isValidityExpired(
  job: Pick<JobValidityFields, 'validThrough' | 'closesAt'>,
  now: Date = new Date(),
): boolean {
  const effective = getEffectiveExpiry(job);
  if (!effective) return false;
  return effective.getTime() <= now.getTime();
}

/** Remaining validity window still open (has validThrough/closesAt in the future). */
export function hasRemainingValidity(
  job: Pick<JobValidityFields, 'validThrough' | 'closesAt'>,
  now: Date = new Date(),
): boolean {
  const effective = getEffectiveExpiry(job);
  if (!effective) return false;
  return effective.getTime() > now.getTime();
}

export const CLOSING_DATE_PASSED_CODE = 'CLOSING_DATE_PASSED' as const;
export const CLOSING_DATE_PASSED_MESSAGE =
  "This job's closing date has passed. Please update the closing date before confirming the job.";

export const REQUIRES_CONFIRMATION_CODE = 'REQUIRES_CONFIRMATION' as const;
export const REQUIRES_CONFIRMATION_MESSAGE =
  "This job's validity has expired. Confirm the vacancy is still open to reactivate it.";

export type ConfirmEligibility =
  | { ok: true }
  | { ok: false; reason: 'not_found' | 'closing_date_passed' };

/**
 * True when a recruiter-defined closing date exists and is at or before `confirmedAt`.
 * Missing / null closesAt → false (confirmable from a closing-date perspective).
 */
export function hasClosingDatePassed(
  closesAt: Date | string | null | undefined,
  confirmedAt: Date,
): boolean {
  const d = asDate(closesAt ?? null);
  if (!d) return false;
  return d.getTime() <= confirmedAt.getTime();
}

/**
 * Preliminary confirmation eligibility (closing-date gate).
 * Ownership / existence are enforced by the caller; the atomic Mongo filter remains authoritative.
 */
export function canConfirmJob(
  job: { closesAt?: Date | string | null } | null | undefined,
  confirmedAt: Date = new Date(),
): ConfirmEligibility {
  if (!job) {
    return { ok: false, reason: 'not_found' };
  }
  if (hasClosingDatePassed(job.closesAt, confirmedAt)) {
    return { ok: false, reason: 'closing_date_passed' };
  }
  return { ok: true };
}

/**
 * Mongo `$or` clauses for atomic confirm: closesAt missing/null OR strictly after confirmedAt.
 * `{ closesAt: null }` also matches documents where the field is absent.
 */
export function closesAtConfirmableOrClauses(confirmedAt: Date): Array<Record<string, unknown>> {
  return [{ closesAt: null }, { closesAt: { $gt: confirmedAt } }];
}

/** Fields applied on successful confirmation (caller persists). Does not modify closesAt. */
export function buildConfirmationUpdate(params: {
  confirmedAt: Date;
  confirmedBy?: string | null;
  closesAt?: Date | string | null;
}): {
  validThrough: Date;
  lastConfirmedAt: Date;
  lastConfirmedBy?: string;
  expiredAt: null;
  published: true;
  status: 'published';
} {
  const validThrough = calculateValidityEnd(params.confirmedAt);
  const update: {
    validThrough: Date;
    lastConfirmedAt: Date;
    lastConfirmedBy?: string;
    expiredAt: null;
    published: true;
    status: 'published';
  } = {
    validThrough,
    lastConfirmedAt: params.confirmedAt,
    expiredAt: null,
    published: true,
    status: 'published',
  };
  if (params.confirmedBy) {
    update.lastConfirmedBy = params.confirmedBy;
  }
  // closesAt is not modified; effective expiry still respects it via getEffectiveExpiry
  return update;
}

export type PublishTransitionResult =
  | { ok: true; patch: Record<string, unknown> }
  | {
      ok: false;
      error: string;
      code: typeof REQUIRES_CONFIRMATION_CODE | typeof CLOSING_DATE_PASSED_CODE | 'INVALID_STATE';
    };

/**
 * Compute field patch when toggling published.
 * Does not mutate the job document.
 */
export function buildPublishStatePatch(params: {
  wasPublished: boolean;
  wantPublished: boolean;
  datePosted?: Date | string | null;
  validThrough?: Date | string | null;
  closesAt?: Date | string | null;
  createdAt?: Date | string | null;
  now?: Date;
}): PublishTransitionResult {
  const now = params.now ?? new Date();
  const datePosted = asDate(params.datePosted ?? null);
  const validThrough = asDate(params.validThrough ?? null);
  const closesAt = asDate(params.closesAt ?? null);
  const createdAt = asDate(params.createdAt ?? null);

  if (!params.wantPublished) {
    return {
      ok: true,
      patch: {
        published: false,
        status: 'draft',
        // preserve datePosted, validThrough, confirmation history, expiredAt
      },
    };
  }

  // Publishing / republishing
  if (!params.wasPublished) {
    // First publication (never had datePosted)
    if (!datePosted) {
      const vt = calculateValidityEnd(now);
      return {
        ok: true,
        patch: {
          published: true,
          status: 'published',
          datePosted: now,
          publishedAt: now,
          validThrough: vt,
          expiredAt: null,
        },
      };
    }

    // Republish after unpublish
    const snapshot = { validThrough, closesAt };
    if (isValidityExpired(snapshot, now)) {
      // Closing date must be updated before confirmation can reactivate
      if (hasClosingDatePassed(closesAt, now)) {
        return {
          ok: false,
          error: CLOSING_DATE_PASSED_MESSAGE,
          code: CLOSING_DATE_PASSED_CODE,
        };
      }
      return {
        ok: false,
        error: REQUIRES_CONFIRMATION_MESSAGE,
        code: REQUIRES_CONFIRMATION_CODE,
      };
    }

    // Still within validity (or legacy with no validThrough — allow republish without renewing)
    const patch: Record<string, unknown> = {
      published: true,
      status: 'published',
      expiredAt: null,
    };
    // Do not silently set/renew validThrough for legacy missing dates on republish
    return { ok: true, patch };
  }

  // Already published — stay published; backfill datePosted only if missing (legacy edit path)
  const patch: Record<string, unknown> = {
    published: true,
    status: 'published',
  };
  if (!datePosted) {
    patch.datePosted = createdAt ?? now;
  }
  return { ok: true, patch };
}
