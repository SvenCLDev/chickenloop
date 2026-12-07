/**
 * Shape favourite job payloads for GET /api/jobs/favourites.
 * When JOB_EXPIRY_ENFORCE is on, attaches server-derived eligibility fields.
 * Does not filter expired published jobs out of the list.
 */

import {
  canAcceptPublicApplication,
  isJobExpiryEnforcementEnabled,
  isPublishedJobSoftExpired,
  type JobValidityFields,
} from '@/lib/jobs/jobValidity';

export type FavouriteJobSource = {
  _id: unknown;
  title?: string;
  description?: string;
  company?: string | null;
  city?: string | null;
  country?: string | null;
  salary?: string | null;
  type?: string;
  languages?: unknown;
  qualifications?: unknown;
  sports?: unknown;
  occupationalAreas?: unknown;
  pictures?: string[] | null;
  recruiter?: unknown;
  companyId?: unknown;
  createdAt?: unknown;
  updatedAt?: unknown;
  published?: boolean | null;
  validThrough?: Date | string | null;
  closesAt?: Date | string | null;
};

export type FavouriteJobPayload = {
  _id: unknown;
  id: unknown;
  title?: string;
  description?: string;
  company?: string;
  city?: string;
  country?: string;
  salary?: string;
  type?: string;
  languages: unknown[];
  qualifications: unknown[];
  sports: unknown[];
  occupationalAreas: unknown[];
  pictures: string[];
  recruiter?: unknown;
  companyId?: unknown;
  createdAt?: unknown;
  updatedAt?: unknown;
  softExpired?: boolean;
  acceptingApplications?: boolean;
};

/**
 * Map a lean Job document into the favourites API response item.
 * When enforcement is off, omits softExpired / acceptingApplications (legacy shape).
 */
export function mapFavouriteJobForResponse(
  job: FavouriteJobSource,
  pictures: string[],
  now: Date = new Date(),
  env: Record<string, string | undefined> = process.env,
): FavouriteJobPayload {
  const base: FavouriteJobPayload = {
    _id: job._id,
    id: job._id,
    title: job.title,
    description: job.description ?? undefined,
    company: job.company ?? undefined,
    city: job.city ?? undefined,
    country: job.country ?? undefined,
    salary: job.salary ?? undefined,
    type: job.type,
    languages: Array.isArray(job.languages) ? job.languages : [],
    qualifications: Array.isArray(job.qualifications) ? job.qualifications : [],
    sports: Array.isArray(job.sports) ? job.sports : [],
    occupationalAreas: Array.isArray(job.occupationalAreas)
      ? job.occupationalAreas
      : [],
    pictures,
    recruiter: job.recruiter,
    companyId: job.companyId,
    createdAt: job.createdAt,
    updatedAt: job.updatedAt,
  };

  if (!isJobExpiryEnforcementEnabled(env)) {
    return base;
  }

  const validity: Pick<JobValidityFields, 'published' | 'validThrough' | 'closesAt'> = {
    published: job.published,
    validThrough: job.validThrough,
    closesAt: job.closesAt,
  };

  return {
    ...base,
    softExpired: isPublishedJobSoftExpired(validity, now, env),
    acceptingApplications: canAcceptPublicApplication(validity, now, env),
  };
}
