/**
 * Phase 3B.1 — API route wiring (mocked; no live MongoDB).
 * Confirms paginated /api/jobs delegates to getJobs, jobs-list?limit uses homepage helper,
 * and legacy branches compose the enforced filter when the flag is on.
 */

jest.mock('@/lib/db', () => ({
  __esModule: true,
  default: jest.fn(async () => undefined),
}));

const mockGetPaginatedJobs = jest.fn();
jest.mock('@/lib/jobs', () => {
  const actual = jest.requireActual('@/lib/jobs');
  return {
    ...actual,
    getJobs: (...args: unknown[]) => mockGetPaginatedJobs(...args),
  };
});

const mockGetHomepageLatestJobs = jest.fn();
jest.mock('@/lib/homepageJobs', () => ({
  getHomepageLatestJobs: (...args: unknown[]) => mockGetHomepageLatestJobs(...args),
}));

import { NextRequest } from 'next/server';
import { JOB_EXPIRY_ENFORCE_ENV } from '@/lib/jobs/jobValidity';
import { andWithEnforcedPubliclyActiveJobFilter } from '@/lib/jobs/jobValidity';
import { buildPubliclyActiveJobFilter } from '@/lib/jobs/jobValidity';

describe('Phase 3B.1 API listing wiring (mocked)', () => {
  const originalFlag = process.env[JOB_EXPIRY_ENFORCE_ENV];

  afterEach(() => {
    jest.clearAllMocks();
    if (originalFlag === undefined) {
      delete process.env[JOB_EXPIRY_ENFORCE_ENV];
    } else {
      process.env[JOB_EXPIRY_ENFORCE_ENV] = originalFlag;
    }
  });

  it('paginated GET /api/jobs delegates to getJobs (inherits buildBaseQuery enforcement)', async () => {
    mockGetPaginatedJobs.mockResolvedValue({
      jobs: [],
      hasMore: false,
      totalCount: 0,
      availableCountries: [],
      availableCities: [],
      availableCategories: [],
      availableEmploymentTypes: [],
      availableActivities: [],
      availableLanguages: [],
    });

    const { GET } = await import('@/app/api/jobs/route');
    const req = new NextRequest('http://localhost/api/jobs?page=1&limit=20');
    const res = await GET(req);
    expect(res.status).toBe(200);
    expect(mockGetPaginatedJobs).toHaveBeenCalledWith(
      expect.objectContaining({ page: 1, limit: 20 }),
    );
  });

  it('GET /api/jobs-list?limit= uses getHomepageLatestJobs (inherits listing filter)', async () => {
    mockGetHomepageLatestJobs.mockResolvedValue([]);
    const { GET } = await import('@/app/api/jobs-list/route');
    const req = new NextRequest('http://localhost/api/jobs-list?limit=6');
    const res = await GET(req);
    expect(res.status).toBe(200);
    expect(mockGetHomepageLatestJobs).toHaveBeenCalledWith(6);
  });

  it('legacy composition helper wraps queries only when enforce is on', () => {
    delete process.env[JOB_EXPIRY_ENFORCE_ENV];
    const now = new Date('2026-06-15T12:00:00.000Z');
    const base = { published: { $ne: false }, country: 'ES' };
    expect(andWithEnforcedPubliclyActiveJobFilter(base, now)).toBe(base);

    process.env[JOB_EXPIRY_ENFORCE_ENV] = 'true';
    expect(andWithEnforcedPubliclyActiveJobFilter(base, now)).toEqual({
      $and: [buildPubliclyActiveJobFilter(now, { legacyMode: 'grandfather' }), base],
    });
  });
});
