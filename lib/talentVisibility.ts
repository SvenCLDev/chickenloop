import type { JWTPayload } from '@/lib/jwt';

export type TalentViewerTier = 'anonymous' | 'community' | 'recruiter';

export function resolveTalentViewerTier(
  user: Pick<JWTPayload, 'role'> | null | undefined
): TalentViewerTier {
  if (!user) return 'anonymous';
  if (user.role === 'recruiter' || user.role === 'admin') return 'recruiter';
  if (user.role === 'job-seeker') return 'community';
  return 'anonymous';
}

export function canSeeTalentContacts(tier: TalentViewerTier): boolean {
  return tier === 'recruiter';
}

export function canOpenTalentProfile(tier: TalentViewerTier): boolean {
  return tier === 'community' || tier === 'recruiter';
}

/**
 * Homepage Featured Talent: redact instructor name for anonymous viewers only.
 * Keeps photo, headline, summary, availability, and activity fields (unlike list redaction).
 */
export function applyHomepageFeaturedTalentVisibility<
  T extends { fullName?: string },
>(
  card: T,
  tier: TalentViewerTier
): T & { fullName: string; profileLinkAllowed: boolean } {
  const next = {
    ...card,
    fullName: typeof card.fullName === 'string' ? card.fullName : '',
    profileLinkAllowed: canOpenTalentProfile(tier),
  };
  if (tier === 'anonymous') {
    next.fullName = '';
  }
  return next;
}

/** Initials like "JS" from a full name. */
export function getNameInitials(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return '?';
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return `${parts[0][0]}${parts[parts.length - 1][0]}`.toUpperCase();
}

/** Display form "J. S." for anonymous directory cards. */
export function getAnonymousDisplayName(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return 'Instructor';
  if (parts.length === 1) return `${parts[0][0]?.toUpperCase() || '?'}.`;
  return `${parts[0][0]?.toUpperCase()}. ${parts[parts.length - 1][0]?.toUpperCase()}.`;
}

function regionFromCv(cv: {
  nationalityCountry?: string;
  preferredWorkCountries?: string[];
  workEligibleCountries?: string[];
}): string | undefined {
  return (
    cv.nationalityCountry ||
    cv.preferredWorkCountries?.[0] ||
    cv.workEligibleCountries?.[0] ||
    undefined
  );
}

function stripJobSeekerEmail(
  jobSeeker: Record<string, unknown> | undefined
): Record<string, unknown> | undefined {
  if (!jobSeeker || typeof jobSeeker !== 'object') return jobSeeker;
  const rest = { ...jobSeeker };
  delete rest.email;
  return rest;
}

/**
 * Presence flags only — never include actual email/phone values.
 */
export function contactPresenceFlags(cv: {
  email?: unknown;
  phone?: unknown;
}): { hasEmail: boolean; hasPhone: boolean } {
  const email = typeof cv.email === 'string' ? cv.email.trim() : '';
  const phone = typeof cv.phone === 'string' ? cv.phone.trim() : '';
  return {
    hasEmail: email.length > 0,
    hasPhone: phone.length > 0,
  };
}

/**
 * Strip / redact list-row fields.
 * Contact PII (CV email/phone, jobSeeker.email) is never returned on Talent list rows,
 * including recruiters — reveal endpoint is the authorised path for values.
 */
export function applyTalentListVisibility<T extends Record<string, unknown>>(
  cv: T,
  tier: TalentViewerTier
): T & { displayName?: string; regionLabel?: string; profileLinkAllowed?: boolean } {
  const next = { ...cv } as T & {
    displayName?: string;
    regionLabel?: string;
    profileLinkAllowed?: boolean;
    fullName?: string;
    address?: string;
    summary?: string;
    pictures?: string[];
    email?: string;
    phone?: string;
    jobSeeker?: Record<string, unknown>;
    nationalityCountry?: string;
    preferredWorkCountries?: string[];
    workEligibleCountries?: string[];
  };

  const fullName = typeof next.fullName === 'string' ? next.fullName : '';
  next.regionLabel = regionFromCv(next);
  next.profileLinkAllowed = canOpenTalentProfile(tier);

  // Never expose contact values on list for any tier
  delete next.email;
  delete next.phone;
  if (next.jobSeeker) {
    next.jobSeeker = stripJobSeekerEmail(next.jobSeeker);
  }

  if (tier === 'recruiter') {
    next.displayName = fullName;
    return next;
  }

  // Anonymous/community: also hide account name (fullName is redacted/kept separately)
  if (next.jobSeeker) {
    const js = { ...next.jobSeeker };
    delete js.name;
    next.jobSeeker = js;
  }

  delete next.address;

  if (tier === 'anonymous') {
    next.displayName = getAnonymousDisplayName(fullName);
    next.fullName = next.displayName;
    delete next.summary;
    return next;
  }

  // community (job seeker): full name, no contacts/address
  next.displayName = fullName;
  return next;
}

/**
 * Strip contact PII from detail CV for all Talent Network read tiers.
 * Recruiters get hasEmail/hasPhone flags only; values come from the reveal API.
 * Address remains visible to recruiters.
 */
export function applyTalentDetailVisibility(
  cv: Record<string, unknown>,
  tier: TalentViewerTier
): Record<string, unknown> {
  const presence = contactPresenceFlags({
    email: cv.email,
    phone: cv.phone,
  });

  if (tier === 'recruiter') {
    const next = { ...cv };
    delete next.email;
    delete next.phone;
    if (next.jobSeeker && typeof next.jobSeeker === 'object' && next.jobSeeker !== null) {
      next.jobSeeker = stripJobSeekerEmail(
        next.jobSeeker as Record<string, unknown>
      );
    }
    next.hasEmail = presence.hasEmail;
    next.hasPhone = presence.hasPhone;
    return next;
  }

  const next = { ...cv };
  delete next.email;
  delete next.phone;
  delete next.address;
  next.hasEmail = false;
  next.hasPhone = false;

  if (next.jobSeeker && typeof next.jobSeeker === 'object' && next.jobSeeker !== null) {
    next.jobSeeker = stripJobSeekerEmail(
      next.jobSeeker as Record<string, unknown>
    );
  }

  return next;
}
