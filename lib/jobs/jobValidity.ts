/**
 * Job validity / expiry helpers (Phase 1 + Phase 3A eligibility).
 * UTC-based date arithmetic; no DB side effects.
 *
 * Phase 3A adds publicly-active predicates and a Mongo filter builder.
 * Phase 3B.1–3B.2 wire listing, discovery, and public stats paths behind
 * `JOB_EXPIRY_ENFORCE` (default off).
 */

export const JOB_VALIDITY_DAYS = 90;
const MS_PER_DAY = 24 * 60 * 60 * 1000;

/** Env flag for Phase 3B+ query-time enforcement. Default off when unset/invalid. */
export const JOB_EXPIRY_ENFORCE_ENV = 'JOB_EXPIRY_ENFORCE';

export type JobValidityFields = {
  validThrough?: Date | string | null;
  closesAt?: Date | string | null;
  datePosted?: Date | string | null;
  published?: boolean | null;
  expiredAt?: Date | string | null;
};

/**
 * Legacy missing-`validThrough` policy for public eligibility.
 * - grandfather: missing/null validThrough does not itself make a job inactive (temporary).
 * - strict: validThrough must be present and strictly after `now` (post-campaign).
 */
export type JobExpiryLegacyMode = 'grandfather' | 'strict';

export type PubliclyActiveOptions = {
  legacyMode?: JobExpiryLegacyMode;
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

// ---------------------------------------------------------------------------
// Phase 3A/3B — public eligibility helpers, integrated into shared listings,
// category/company/map discovery, and job-market stats behind JOB_EXPIRY_ENFORCE
// (default off).
// ---------------------------------------------------------------------------

/**
 * Whether `JOB_EXPIRY_ENFORCE` is enabled.
 * Only the exact case-insensitive string `"true"` enables; unset/empty/`"false"`/other → false.
 * Does not alter any queries by itself — callers decide whether to apply filters.
 */
export function isJobExpiryEnforcementEnabled(
  env: Record<string, string | undefined> = process.env,
): boolean {
  const raw = env[JOB_EXPIRY_ENFORCE_ENV];
  if (raw == null) return false;
  return String(raw).trim().toLowerCase() === 'true';
}

/**
 * Publication predicate for Phase 3A public eligibility: strict `published === true`.
 * (Existing list/sitemap queries still use `$ne: false` until Phase 3B wiring.)
 */
export function isJobPublishedForPublic(job: Pick<JobValidityFields, 'published'>): boolean {
  return job.published === true;
}

/** Mongo publication clause matching {@link isJobPublishedForPublic}. Fresh object each call. */
export function buildPublishedJobFilter(): Record<string, unknown> {
  return { published: true };
}

/**
 * Classify a date field for eligibility: absent (missing/null/''), invalid, or valid Date.
 * Invalid is never treated as absent — present garbage fails closed.
 */
export type EligibilityDateClass =
  | { kind: 'absent' }
  | { kind: 'invalid' }
  | { kind: 'valid'; date: Date };

export function classifyEligibilityDate(value: unknown): EligibilityDateClass {
  if (value == null || value === '') {
    return { kind: 'absent' };
  }
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) return { kind: 'invalid' };
    return { kind: 'valid', date: value };
  }
  if (typeof value === 'string' || typeof value === 'number') {
    const d = new Date(value);
    if (Number.isNaN(d.getTime())) return { kind: 'invalid' };
    return { kind: 'valid', date: d };
  }
  return { kind: 'invalid' };
}

/** True when a classified date is present, parseable, and strictly after `now`. */
function isStrictlyAfterNow(classified: EligibilityDateClass, now: Date): boolean {
  return classified.kind === 'valid' && classified.date.getTime() > now.getTime();
}

/**
 * closesAt gate (both legacy modes): absent/null allowed; invalid or <= now rejected.
 */
function isClosesAtPubliclyOk(closesAtValue: unknown, now: Date): boolean {
  const closesAt = classifyEligibilityDate(closesAtValue);
  if (closesAt.kind === 'absent') return true;
  if (closesAt.kind === 'invalid') return false;
  return closesAt.date.getTime() > now.getTime();
}

/**
 * validThrough gate: grandfather allows absent/null; strict requires future date.
 * Invalid always rejected. Past / equal-to-now rejected when a valid date is present.
 */
function isValidThroughPubliclyOk(
  validThroughValue: unknown,
  now: Date,
  legacyMode: JobExpiryLegacyMode,
): boolean {
  const validThrough = classifyEligibilityDate(validThroughValue);
  if (validThrough.kind === 'invalid') return false;
  if (legacyMode === 'strict') {
    return isStrictlyAfterNow(validThrough, now);
  }
  // grandfather
  if (validThrough.kind === 'absent') return true;
  return validThrough.date.getTime() > now.getTime();
}

/**
 * In-memory: whether a job is publicly active at `now`.
 * Does not mutate `job`. Does not invent dates from `datePosted`.
 * Does not consult `JOB_EXPIRY_ENFORCE` — callers gate enforcement separately.
 */
export function isJobPubliclyActive(
  job: Pick<JobValidityFields, 'published' | 'validThrough' | 'closesAt' | 'datePosted'>,
  now: Date = new Date(),
  options: PubliclyActiveOptions = {},
): boolean {
  const legacyMode: JobExpiryLegacyMode = options.legacyMode ?? 'grandfather';

  if (!isJobPublishedForPublic(job)) {
    return false;
  }

  if (!isClosesAtPubliclyOk(job.closesAt, now)) {
    return false;
  }

  if (!isValidThroughPubliclyOk(job.validThrough, now, legacyMode)) {
    return false;
  }

  return true;
}

/**
 * Mongo `$or` for a date field that is absent/null OR strictly after `now`.
 * `{ field: null }` matches both missing and explicit null in MongoDB.
 */
export function dateAbsentOrAfterOrClauses(
  field: 'validThrough' | 'closesAt',
  now: Date,
): Array<Record<string, unknown>> {
  return [{ [field]: null }, { [field]: { $gt: now } }];
}

/**
 * Mongo predicate with the same semantics as {@link isJobPubliclyActive}.
 * Returns a fresh object every call (safe to nest in `$and` / `$match`).
 * Does not consult `JOB_EXPIRY_ENFORCE`.
 */
export function buildPubliclyActiveJobFilter(
  now: Date = new Date(),
  options: PubliclyActiveOptions = {},
): Record<string, unknown> {
  const legacyMode: JobExpiryLegacyMode = options.legacyMode ?? 'grandfather';

  const andClauses: Record<string, unknown>[] = [buildPublishedJobFilter()];

  if (legacyMode === 'strict') {
    andClauses.push({ validThrough: { $gt: now } });
  } else {
    andClauses.push({ $or: dateAbsentOrAfterOrClauses('validThrough', now) });
  }

  andClauses.push({ $or: dateAbsentOrAfterOrClauses('closesAt', now) });

  return { $and: andClauses };
}

/**
 * Phase 3B listing gate: when `JOB_EXPIRY_ENFORCE` is on, return the grandfather
 * publicly-active filter; otherwise null (callers keep existing published-only behaviour).
 */
export function getEnforcedPubliclyActiveJobFilter(
  now: Date = new Date(),
  env: Record<string, string | undefined> = process.env,
): Record<string, unknown> | null {
  if (!isJobExpiryEnforcementEnabled(env)) {
    return null;
  }
  return buildPubliclyActiveJobFilter(now, { legacyMode: 'grandfather' });
}

/**
 * Compose an existing Mongo predicate with the enforced eligibility filter.
 * When enforcement is off, returns `query` unchanged (same object reference).
 * When on, returns a fresh `{ $and: [eligibility, query] }` (or eligibility alone if query is empty).
 */
export function andWithEnforcedPubliclyActiveJobFilter(
  query: Record<string, unknown>,
  now: Date = new Date(),
  env: Record<string, string | undefined> = process.env,
): Record<string, unknown> {
  const eligibility = getEnforcedPubliclyActiveJobFilter(now, env);
  if (!eligibility) {
    return query;
  }
  if (Object.keys(query).length === 0) {
    return eligibility;
  }
  return { $and: [eligibility, query] };
}

/**
 * Soft-expired public detail: job is not explicitly unpublished, but fails publicly-active
 * date rules under grandfather mode when `JOB_EXPIRY_ENFORCE` is on.
 * When the flag is off, always false (legacy detail behaviour).
 * Unpublished jobs are not soft-expired — callers keep existing 404/preview handling.
 */
export function isPublishedJobSoftExpired(
  job: Pick<JobValidityFields, 'published' | 'validThrough' | 'closesAt'>,
  now: Date = new Date(),
  env: Record<string, string | undefined> = process.env,
): boolean {
  if (!isJobExpiryEnforcementEnabled(env)) {
    return false;
  }
  if (job.published === false) {
    return false;
  }
  return !isJobPubliclyActive(
    {
      published: true,
      validThrough: job.validThrough,
      closesAt: job.closesAt,
    },
    now,
    { legacyMode: 'grandfather' },
  );
}

/**
 * Whether a job may accept a new public application.
 * When enforcement is off: only unpublished jobs are rejected (legacy).
 * When on: requires publicly-active under grandfather mode.
 */
export function canAcceptPublicApplication(
  job: Pick<JobValidityFields, 'published' | 'validThrough' | 'closesAt'>,
  now: Date = new Date(),
  env: Record<string, string | undefined> = process.env,
): boolean {
  if (job.published === false) {
    return false;
  }
  if (!isJobExpiryEnforcementEnabled(env)) {
    return true;
  }
  return isJobPubliclyActive(
    {
      published: true,
      validThrough: job.validThrough,
      closesAt: job.closesAt,
    },
    now,
    { legacyMode: 'grandfather' },
  );
}

export const JOB_EXPIRED_CODE = 'JOB_EXPIRED' as const;
export const JOB_EXPIRED_MESSAGE =
  'This position is no longer available.';
