import mongoose from 'mongoose';
import connectDB from '@/lib/db';
import type { CandidateSearchParams } from '@/lib/candidateSearchParams';
import TalentSearchAnalytics, {
  TALENT_SEARCH_ANALYTICS_EVENTS,
  type TalentSearchAnalyticsEvent,
  type TalentSearchAnalyticsRole,
} from '@/models/TalentSearchAnalytics';
import User from '@/models/User';

export { TALENT_SEARCH_ANALYTICS_EVENTS, type TalentSearchAnalyticsEvent };

const FILTER_KEY_LABELS: Record<string, string> = {
  kw: 'Keyword',
  location: 'Location',
  workArea: 'Work area',
  language: 'Language',
  sport: 'Sport',
  certification: 'Certification',
  experienceLevel: 'Experience level',
  availability: 'Availability',
  preferredCountry: 'Preferred country',
  canWorkIn: 'Can work in',
  noSponsorshipIn: 'No sponsorship in',
  verifiedOnly: 'Verified only',
  sort: 'Sort',
};

/** Keys that count as “active filters” for rollups (exclude pagination). */
const TRACKED_FILTER_KEYS: (keyof CandidateSearchParams)[] = [
  'kw',
  'location',
  'workArea',
  'language',
  'sport',
  'certification',
  'experienceLevel',
  'availability',
  'preferredCountry',
  'canWorkIn',
  'noSponsorshipIn',
  'verifiedOnly',
  'sort',
];

/** Short window for mailto/tel click retry dedupe (seconds). */
export const CONTACT_CLICK_DEDUPE_WINDOW_SECONDS = 10;

function isNonEmptyFilterValue(value: unknown): boolean {
  if (value == null) return false;
  if (typeof value === 'boolean') return value === true;
  if (typeof value === 'number') return Number.isFinite(value);
  if (typeof value === 'string') return value.trim().length > 0;
  if (Array.isArray(value)) return value.length > 0;
  return false;
}

/**
 * Snapshot of search params suitable for analytics storage.
 * Keeps structured filters; strips empty values.
 */
export function snapshotCandidateFilters(
  filters: CandidateSearchParams
): Record<string, unknown> {
  const snapshot: Record<string, unknown> = {};
  for (const key of TRACKED_FILTER_KEYS) {
    const value = filters[key];
    if (!isNonEmptyFilterValue(value)) continue;
    if (key === 'sort' && (value === 'last_active' || value == null)) continue;
    snapshot[key] = value;
  }
  if (filters.page != null && filters.page > 1) {
    snapshot.page = filters.page;
  }
  return snapshot;
}

export function getActiveFilterKeys(filters: CandidateSearchParams): string[] {
  const keys: string[] = [];
  for (const key of TRACKED_FILTER_KEYS) {
    const value = filters[key];
    if (!isNonEmptyFilterValue(value)) continue;
    if (key === 'sort' && (value === 'last_active' || value == null)) continue;
    keys.push(key);
  }
  return keys;
}

export function labelForFilterKey(key: string): string {
  return FILTER_KEY_LABELS[key] ?? key;
}

export function listEventForPage(page?: number): TalentSearchAnalyticsEvent {
  return page != null && page > 1 ? 'talent_search_page' : 'talent_search';
}

/**
 * Resolve a company ObjectId from a raw user.companyId value.
 * Returns null when missing/invalid (companyId is optional on analytics events).
 */
export function resolveCompanyIdForAnalytics(
  rawCompanyId: unknown
): mongoose.Types.ObjectId | null {
  if (!rawCompanyId) return null;
  const asString = String(rawCompanyId);
  if (!mongoose.Types.ObjectId.isValid(asString)) return null;
  return new mongoose.Types.ObjectId(asString);
}

function isDuplicateKeyError(error: unknown): boolean {
  return Boolean(
    error &&
      typeof error === 'object' &&
      (error as { code?: number }).code === 11000
  );
}

/** Lifetime once-per-pair reveal key. */
export function buildRevealDedupeKey(
  event: 'email_revealed' | 'phone_revealed',
  recruiterId: string,
  cvId: string
): string {
  return `${event}:${recruiterId}:${cvId}`;
}

/** Short-window click retry key. */
export function buildContactClickDedupeKey(
  event: 'contact_email_clicked' | 'contact_phone_clicked',
  recruiterId: string,
  cvId: string,
  now: Date = new Date()
): string {
  const bucket = Math.floor(now.getTime() / (CONTACT_CLICK_DEDUPE_WINDOW_SECONDS * 1000));
  return `${event}:${recruiterId}:${cvId}:${bucket}`;
}

/**
 * Job-aware contacted key: recruiter+CV+jobId when jobId present, else recruiter+CV.
 */
export function buildCandidateContactedDedupeKey(
  recruiterId: string,
  cvId: string,
  jobId?: string | null
): string {
  if (jobId && mongoose.Types.ObjectId.isValid(String(jobId))) {
    return `candidate_contacted:${recruiterId}:${cvId}:${String(jobId)}`;
  }
  return `candidate_contacted:${recruiterId}:${cvId}`;
}

async function resolveCompanyId(
  recruiterId: string,
  override?: string | null
): Promise<mongoose.Types.ObjectId | null> {
  if (override !== undefined) {
    return resolveCompanyIdForAnalytics(override);
  }
  if (!mongoose.Types.ObjectId.isValid(recruiterId)) return null;
  const recruiter = await User.findById(recruiterId).select('companyId').lean();
  return resolveCompanyIdForAnalytics(
    (recruiter as { companyId?: unknown } | null)?.companyId
  );
}

/**
 * Log a talent search/view event.
 *
 * companyId: JWT/auth context does not carry companyId (see lib/jwt JWTPayload),
 * so we look it up from User unless the caller passes an optional override.
 * Never stores email/phone values.
 */
export async function logTalentSearchEvent(options: {
  event: TalentSearchAnalyticsEvent;
  recruiterId: string;
  role: string;
  filters?: CandidateSearchParams | Record<string, unknown>;
  resultCount?: number | null;
  candidateId?: string | null;
  /** Optional when already known; otherwise looked up from User. */
  companyId?: string | null;
  jobId?: string | null;
  dedupeKey?: string | null;
}): Promise<{ inserted: boolean }> {
  try {
    const role: TalentSearchAnalyticsRole =
      options.role === 'admin' ? 'admin' : 'recruiter';

    const filtersSnapshot =
      options.filters && typeof options.filters === 'object'
        ? snapshotCandidateFilters(options.filters as CandidateSearchParams)
        : undefined;
    const activeFilterKeys =
      options.filters && typeof options.filters === 'object'
        ? getActiveFilterKeys(options.filters as CandidateSearchParams)
        : [];

    await connectDB();

    const companyId = await resolveCompanyId(options.recruiterId, options.companyId);

    let jobId: mongoose.Types.ObjectId | null = null;
    if (options.jobId && mongoose.Types.ObjectId.isValid(String(options.jobId))) {
      jobId = new mongoose.Types.ObjectId(String(options.jobId));
    }

    // Sparse unique index: omit dedupeKey entirely unless a non-empty string is set.
    // Writing null would be indexed and collide across ordinary Phase 1 events.
    const dedupeKey =
      typeof options.dedupeKey === 'string' && options.dedupeKey.trim().length > 0
        ? options.dedupeKey.trim()
        : undefined;

    await TalentSearchAnalytics.create({
      event: options.event,
      recruiterId: options.recruiterId,
      role,
      companyId,
      filters: filtersSnapshot,
      activeFilterKeys,
      resultCount:
        typeof options.resultCount === 'number' ? options.resultCount : null,
      candidateId: options.candidateId || null,
      jobId,
      ...(dedupeKey ? { dedupeKey } : {}),
    });
    return { inserted: true };
  } catch (error) {
    const hadDedupeKey =
      typeof options.dedupeKey === 'string' && options.dedupeKey.trim().length > 0;
    if (hadDedupeKey && isDuplicateKeyError(error)) {
      return { inserted: false };
    }
    console.error('[talentSearchAnalytics] Failed to log event:', error);
    return { inserted: false };
  }
}

/**
 * Atomically log a contact-related event using dedupeKey (duplicate key = no-op success).
 * Never stores email/phone values.
 */
export async function logTalentContactEventOnce(options: {
  event:
    | 'email_revealed'
    | 'phone_revealed'
    | 'contact_email_clicked'
    | 'contact_phone_clicked'
    | 'candidate_contacted';
  recruiterId: string;
  role: string;
  candidateId: string;
  companyId?: string | null;
  jobId?: string | null;
  dedupeKey: string;
}): Promise<{ inserted: boolean }> {
  return logTalentSearchEvent({
    event: options.event,
    recruiterId: options.recruiterId,
    role: options.role,
    candidateId: options.candidateId,
    companyId: options.companyId,
    jobId: options.jobId,
    dedupeKey: options.dedupeKey,
  });
}
