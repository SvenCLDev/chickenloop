/**
 * Mongo query builders for related jobs on public job detail pages.
 * Applies Phase 3B.3 publicly-active eligibility when `JOB_EXPIRY_ENFORCE` is on.
 */

import mongoose from 'mongoose';
import { andWithEnforcedPubliclyActiveJobFilter } from '@/lib/jobs/jobValidity';

/**
 * Other published (and when enforced, publicly-active) jobs at the same company.
 * Excludes the current job. Caller applies sort/limit.
 */
export function buildOtherJobsAtCompanyQuery(
  currentJobId: string,
  companyId: string,
  now: Date = new Date(),
): Record<string, unknown> {
  const base: Record<string, unknown> = {
    companyId: new mongoose.Types.ObjectId(companyId),
    _id: { $ne: new mongoose.Types.ObjectId(currentJobId) },
    published: { $ne: false },
  };
  return andWithEnforcedPubliclyActiveJobFilter(base, now);
}

/**
 * Other published (and when enforced, publicly-active) jobs in the same country.
 * Excludes the current job. Caller applies sort/limit.
 */
export function buildOtherJobsInCountryQuery(
  currentJobId: string,
  country: string,
  now: Date = new Date(),
): Record<string, unknown> {
  const normalizedCountry = country.trim().toUpperCase();
  const base: Record<string, unknown> = {
    country: normalizedCountry,
    _id: { $ne: new mongoose.Types.ObjectId(currentJobId) },
    published: { $ne: false },
  };
  return andWithEnforcedPubliclyActiveJobFilter(base, now);
}
