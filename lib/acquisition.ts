/**
 * First-touch registration attribution types and server-side validation.
 * Client persistence lives in lib/acquisitionClient.ts.
 */

export const ACQUISITION_SOURCE_CATEGORIES = [
  'organic_search',
  'paid_search',
  'social',
  'referral',
  'direct',
  'email',
  'other',
  'unknown',
] as const;

export type AcquisitionSourceCategory =
  (typeof ACQUISITION_SOURCE_CATEGORIES)[number];

export interface AcquisitionPayload {
  sourceCategory: AcquisitionSourceCategory;
  utm_source?: string | null;
  utm_medium?: string | null;
  utm_campaign?: string | null;
  utm_term?: string | null;
  utm_content?: string | null;
  referrer?: string | null;
  capturedAt: string;
}

const MAX_FIELD_LEN = 200;

const SOCIAL_HOSTS = [
  'facebook.com',
  'fb.com',
  'instagram.com',
  'linkedin.com',
  't.co',
  'twitter.com',
  'x.com',
  'youtube.com',
  'tiktok.com',
  'pinterest.com',
  'reddit.com',
];

const SEARCH_HOSTS = [
  'google.',
  'bing.com',
  'yahoo.',
  'duckduckgo.com',
  'baidu.com',
  'yandex.',
];

function trimField(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim().slice(0, MAX_FIELD_LEN);
  return trimmed.length > 0 ? trimmed : null;
}

function hostFromReferrer(referrer: string | null): string | null {
  if (!referrer) return null;
  try {
    return new URL(referrer).hostname.toLowerCase();
  } catch {
    return null;
  }
}

function hostMatches(host: string, patterns: string[]): boolean {
  return patterns.some(
    (p) => host === p || host.endsWith(`.${p}`) || host.includes(p)
  );
}

/**
 * Normalise a source category from UTM + referrer. Prefer explicit UTM evidence.
 * Returns `unknown` when there is no reliable signal (caller may omit storage).
 */
export function normalizeAcquisitionCategory(input: {
  utm_source?: string | null;
  utm_medium?: string | null;
  referrer?: string | null;
}): AcquisitionSourceCategory {
  const source = (input.utm_source || '').toLowerCase();
  const medium = (input.utm_medium || '').toLowerCase();

  if (medium === 'email' || source === 'email' || source === 'newsletter') {
    return 'email';
  }
  if (
    medium === 'cpc' ||
    medium === 'ppc' ||
    medium === 'paid' ||
    medium === 'paidsearch' ||
    medium === 'paid_search'
  ) {
    return 'paid_search';
  }
  if (
    medium === 'social' ||
    medium === 'social-organic' ||
    medium === 'social_paid' ||
    SOCIAL_HOSTS.some((h) => source.includes(h.replace('.com', '')))
  ) {
    return 'social';
  }
  if (medium === 'organic' || medium === 'seo') {
    return 'organic_search';
  }
  if (medium === 'referral') {
    return 'referral';
  }
  if (source || medium) {
    return 'other';
  }

  const host = hostFromReferrer(input.referrer ?? null);
  if (!host) {
    return 'direct';
  }
  if (hostMatches(host, SEARCH_HOSTS)) {
    return 'organic_search';
  }
  if (SOCIAL_HOSTS.some((h) => host === h || host.endsWith(`.${h}`))) {
    return 'social';
  }
  return 'referral';
}

/**
 * Validate and sanitise a client acquisition payload. Returns null if empty/invalid.
 */
export function parseAcquisitionPayload(raw: unknown): AcquisitionPayload | null {
  if (!raw || typeof raw !== 'object') return null;
  const body = raw as Record<string, unknown>;

  const utm_source = trimField(body.utm_source);
  const utm_medium = trimField(body.utm_medium);
  const utm_campaign = trimField(body.utm_campaign);
  const utm_term = trimField(body.utm_term);
  const utm_content = trimField(body.utm_content);
  const referrer = trimField(body.referrer);

  const hasEvidence =
    Boolean(utm_source) ||
    Boolean(utm_medium) ||
    Boolean(utm_campaign) ||
    Boolean(utm_term) ||
    Boolean(utm_content) ||
    Boolean(referrer);

  if (!hasEvidence) return null;

  // Never trust client-submitted sourceCategory — always derive server-side.
  let sourceCategory = normalizeAcquisitionCategory({
    utm_source,
    utm_medium,
    referrer,
  });

  if (!(ACQUISITION_SOURCE_CATEGORIES as readonly string[]).includes(sourceCategory)) {
    sourceCategory = 'unknown';
  }

  const capturedAt =
    typeof body.capturedAt === 'string' && body.capturedAt.trim()
      ? body.capturedAt.trim().slice(0, 40)
      : new Date().toISOString();

  return {
    sourceCategory,
    utm_source,
    utm_medium,
    utm_campaign,
    utm_term,
    utm_content,
    referrer,
    capturedAt,
  };
}

/** Shape stored on User.acquisition (omit nulls for cleaner docs). */
export function acquisitionForUserCreate(
  payload: AcquisitionPayload
): Record<string, unknown> {
  const doc: Record<string, unknown> = {
    sourceCategory: payload.sourceCategory,
    capturedAt: new Date(payload.capturedAt),
  };
  if (payload.utm_source) doc.utm_source = payload.utm_source;
  if (payload.utm_medium) doc.utm_medium = payload.utm_medium;
  if (payload.utm_campaign) doc.utm_campaign = payload.utm_campaign;
  if (payload.utm_term) doc.utm_term = payload.utm_term;
  if (payload.utm_content) doc.utm_content = payload.utm_content;
  if (payload.referrer) doc.referrer = payload.referrer;
  return doc;
}

/**
 * Mongo filter: only attach acquisition when the user has none yet (set-once).
 * Used by POST /api/auth/acquisition.
 */
export function acquisitionAbsentFilter(userId: string): Record<string, unknown> {
  return {
    _id: userId,
    $or: [
      { acquisition: { $exists: false } },
      { acquisition: null },
      { 'acquisition.sourceCategory': { $exists: false } },
      { 'acquisition.sourceCategory': null },
      { 'acquisition.sourceCategory': '' },
    ],
  };
}

/** True when an optional body.userId matches the authenticated user (or is absent). */
export function isAcquisitionUserIdAllowed(
  bodyUserId: unknown,
  authenticatedUserId: string
): boolean {
  if (bodyUserId == null) return true;
  return String(bodyUserId) === String(authenticatedUserId);
}
