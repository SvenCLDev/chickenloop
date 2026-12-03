import type { JobListFilters } from '@/lib/jobs';
import { getSiteUrl } from '@/lib/siteUrl';

/**
 * Result-affecting query params supported by `/jobs` (mirrors JobListFilters).
 * Keep in sync with lib/jobs.ts JobListFilters and jobs/page.tsx searchParams.
 */
export const JOBS_LISTING_RESULT_FILTER_KEYS = [
  'keyword',
  'location',
  'country',
  'city',
  'category',
  'employmentType',
  'activity',
  'language',
] as const satisfies ReadonlyArray<keyof JobListFilters>;

export type JobsListingResultFilterKey = (typeof JOBS_LISTING_RESULT_FILTER_KEYS)[number];

export const KITESURFING_JOBS_LANDING_HREF = '/jobs/kitesurfing-jobs' as const;

/** Absolute EN landing URL (English-only launch; no de/es variants yet). */
export function kitesurfingJobsLandingAbsoluteUrl(): string {
  return `${getSiteUrl()}/en${KITESURFING_JOBS_LANDING_HREF}`;
}

function trimFilterValue(value: unknown): string {
  if (typeof value !== 'string') return '';
  return value.trim();
}

/**
 * True only when `page` is absent/empty, or is the single explicit string "1".
 * Does not treat malformed values (abc, 0, negatives, duplicates) as page 1 —
 * those must keep the existing listing canonical unless a redirect normalises them.
 */
export function isExplicitFirstPageOrAbsent(
  pageParam: string | string[] | undefined | null
): boolean {
  if (pageParam == null) return true;
  if (Array.isArray(pageParam)) {
    // Duplicate page params are not an explicit single page=1.
    return false;
  }
  const raw = String(pageParam).trim();
  if (raw === '') return true;
  return raw === '1';
}

export function isSoleKitesurfingActivityFilter(
  filters: Partial<Record<JobsListingResultFilterKey, string | undefined>>
): boolean {
  const activity = trimFilterValue(filters.activity).toLowerCase();
  if (activity !== 'kitesurfing') return false;

  for (const key of JOBS_LISTING_RESULT_FILTER_KEYS) {
    if (key === 'activity') continue;
    if (trimFilterValue(filters[key])) return false;
  }
  return true;
}

/**
 * Whether `/jobs` metadata should canonicalize to the kitesurfing SEO landing.
 * Requires sole activity=kitesurfing and page absent or explicitly 1.
 */
export function shouldCanonicalizeJobsListingToKitesurfingLanding(options: {
  filters: Partial<Record<JobsListingResultFilterKey, string | undefined>>;
  pageParam: string | string[] | undefined | null;
}): boolean {
  return (
    isSoleKitesurfingActivityFilter(options.filters) &&
    isExplicitFirstPageOrAbsent(options.pageParam)
  );
}
