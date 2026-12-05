/**
 * Phase 3B.3 — public job detail soft-expiry, related jobs, apply eligibility,
 * JobPosting JSON-LD gate, sitemap query shape, metadata robots semantics.
 *
 * Mocked / query-shape / helper tests. Does not execute against a live MongoDB.
 */

import { readFileSync } from 'fs';
import { join } from 'path';
import mongoose from 'mongoose';
import {
  JOB_EXPIRED_CODE,
  JOB_EXPIRED_MESSAGE,
  JOB_EXPIRY_ENFORCE_ENV,
  andWithEnforcedPubliclyActiveJobFilter,
  buildPubliclyActiveJobFilter,
  canAcceptPublicApplication,
  isPublishedJobSoftExpired,
} from '@/lib/jobs/jobValidity';
import {
  buildOtherJobsAtCompanyQuery,
  buildOtherJobsInCountryQuery,
} from '@/lib/jobs/relatedPublicJobsQuery';
import {
  buildJobJsonLd,
  shouldEmitPublicJobPostingJsonLd,
} from '@/lib/seo/jobJsonLd';

describe('Phase 3B.3 soft-expiry detail / SEO / apply', () => {
  const now = new Date('2026-06-15T12:00:00.000Z');
  const past = new Date('2026-01-01T00:00:00.000Z');
  const future = new Date('2026-12-01T00:00:00.000Z');
  const originalFlag = process.env[JOB_EXPIRY_ENFORCE_ENV];
  const expectedActive = () =>
    buildPubliclyActiveJobFilter(now, { legacyMode: 'grandfather' });

  afterEach(() => {
    if (originalFlag === undefined) {
      delete process.env[JOB_EXPIRY_ENFORCE_ENV];
    } else {
      process.env[JOB_EXPIRY_ENFORCE_ENV] = originalFlag;
    }
  });

  describe('isPublishedJobSoftExpired / canAcceptPublicApplication', () => {
    describe('enforcement disabled', () => {
      beforeEach(() => {
        delete process.env[JOB_EXPIRY_ENFORCE_ENV];
      });

      it('never treats jobs as soft-expired (legacy detail behaviour)', () => {
        expect(
          isPublishedJobSoftExpired(
            { published: true, validThrough: past },
            now,
          ),
        ).toBe(false);
        expect(
          isPublishedJobSoftExpired(
            { published: true, validThrough: 'not-a-date' },
            now,
          ),
        ).toBe(false);
      });

      it('accepts applications for any non-unpublished job', () => {
        expect(
          canAcceptPublicApplication(
            { published: true, validThrough: past },
            now,
          ),
        ).toBe(true);
        expect(
          canAcceptPublicApplication({ published: true }, now),
        ).toBe(true);
        expect(
          canAcceptPublicApplication(
            { published: false, validThrough: future },
            now,
          ),
        ).toBe(false);
      });
    });

    describe('enforcement enabled', () => {
      beforeEach(() => {
        process.env[JOB_EXPIRY_ENFORCE_ENV] = 'true';
      });

      it('active published job is not soft-expired and accepts applications', () => {
        const job = { published: true, validThrough: future };
        expect(isPublishedJobSoftExpired(job, now)).toBe(false);
        expect(canAcceptPublicApplication(job, now)).toBe(true);
      });

      it('expired published job is soft-expired and rejects applications', () => {
        const job = { published: true, validThrough: past };
        expect(isPublishedJobSoftExpired(job, now)).toBe(true);
        expect(canAcceptPublicApplication(job, now)).toBe(false);
      });

      it('exact expiry boundary is soft-expired (inactive)', () => {
        const job = { published: true, validThrough: now };
        expect(isPublishedJobSoftExpired(job, now)).toBe(true);
        expect(canAcceptPublicApplication(job, now)).toBe(false);
      });

      it('closesAt past soft-expires even with future validThrough', () => {
        const job = {
          published: true,
          validThrough: future,
          closesAt: past,
        };
        expect(isPublishedJobSoftExpired(job, now)).toBe(true);
        expect(canAcceptPublicApplication(job, now)).toBe(false);
      });

      it('unpublished is not soft-expired; applications rejected', () => {
        const job = { published: false, validThrough: future };
        expect(isPublishedJobSoftExpired(job, now)).toBe(false);
        expect(canAcceptPublicApplication(job, now)).toBe(false);
      });

      it('grandfathered legacy job (null validThrough) remains active', () => {
        const job = { published: true, validThrough: null, closesAt: null };
        expect(isPublishedJobSoftExpired(job, now)).toBe(false);
        expect(canAcceptPublicApplication(job, now)).toBe(true);
      });

      it('invalid expiry dates fail closed', () => {
        expect(
          isPublishedJobSoftExpired(
            { published: true, validThrough: 'garbage' },
            now,
          ),
        ).toBe(true);
        expect(
          canAcceptPublicApplication(
            { published: true, validThrough: 'garbage' },
            now,
          ),
        ).toBe(false);
        expect(
          isPublishedJobSoftExpired(
            { published: true, validThrough: future, closesAt: 'bad' },
            now,
          ),
        ).toBe(true);
      });
    });
  });

  describe('related-job query builders', () => {
    const currentId = new mongoose.Types.ObjectId().toString();
    const companyId = new mongoose.Types.ObjectId().toString();

    it('enforcement off: preserves company/country + published $ne false + excludes current', () => {
      delete process.env[JOB_EXPIRY_ENFORCE_ENV];
      const companyQ = buildOtherJobsAtCompanyQuery(currentId, companyId, now);
      expect(companyQ).toEqual({
        companyId: new mongoose.Types.ObjectId(companyId),
        _id: { $ne: new mongoose.Types.ObjectId(currentId) },
        published: { $ne: false },
      });
      const countryQ = buildOtherJobsInCountryQuery(currentId, 'pt', now);
      expect(countryQ).toEqual({
        country: 'PT',
        _id: { $ne: new mongoose.Types.ObjectId(currentId) },
        published: { $ne: false },
      });
    });

    it('enforcement on: wraps with publicly-active filter; preserves relevance predicates', () => {
      process.env[JOB_EXPIRY_ENFORCE_ENV] = 'true';
      const companyBase = {
        companyId: new mongoose.Types.ObjectId(companyId),
        _id: { $ne: new mongoose.Types.ObjectId(currentId) },
        published: { $ne: false },
      };
      expect(buildOtherJobsAtCompanyQuery(currentId, companyId, now)).toEqual({
        $and: [expectedActive(), companyBase],
      });
      const countryBase = {
        country: 'ES',
        _id: { $ne: new mongoose.Types.ObjectId(currentId) },
        published: { $ne: false },
      };
      expect(buildOtherJobsInCountryQuery(currentId, 'es', now)).toEqual({
        $and: [expectedActive(), countryBase],
      });
    });

    it('does not mutate a reused base when composing via andWithEnforced', () => {
      process.env[JOB_EXPIRY_ENFORCE_ENV] = 'true';
      const base = {
        companyId: new mongoose.Types.ObjectId(companyId),
        published: { $ne: false },
      };
      const composed = andWithEnforcedPubliclyActiveJobFilter(base, now);
      expect(composed).not.toBe(base);
      expect(base).toEqual({
        companyId: new mongoose.Types.ObjectId(companyId),
        published: { $ne: false },
      });
    });
  });

  describe('JobPosting JSON-LD gate', () => {
    const baseJob = {
      _id: '507f1f77bcf86cd799439011',
      title: 'Kite Instructor',
      description: 'Teach kitesurfing on the Atlantic coast.',
      city: 'Lagos',
      country: 'PT',
      type: 'full_time',
      company: 'Wave Co',
      datePosted: '2026-05-01',
      validThrough: future,
      published: true,
    };

    it('enforcement off: emits for published jobs including expired dates', () => {
      delete process.env[JOB_EXPIRY_ENFORCE_ENV];
      const expired = { ...baseJob, validThrough: past };
      expect(shouldEmitPublicJobPostingJsonLd(expired, now)).toBe(true);
      expect(buildJobJsonLd(expired)).not.toBeNull();
      expect(shouldEmitPublicJobPostingJsonLd({ ...baseJob, published: false }, now)).toBe(
        false,
      );
    });

    it('enforcement on: emits only for publicly-active jobs', () => {
      process.env[JOB_EXPIRY_ENFORCE_ENV] = 'true';
      expect(shouldEmitPublicJobPostingJsonLd(baseJob, now)).toBe(true);
      expect(
        shouldEmitPublicJobPostingJsonLd({ ...baseJob, validThrough: past }, now),
      ).toBe(false);
      expect(
        shouldEmitPublicJobPostingJsonLd({ ...baseJob, published: false }, now),
      ).toBe(false);
      expect(
        shouldEmitPublicJobPostingJsonLd(
          { ...baseJob, validThrough: null, closesAt: null },
          now,
        ),
      ).toBe(true);
    });

    it('does not fabricate validThrough for grandfathered jobs', () => {
      process.env[JOB_EXPIRY_ENFORCE_ENV] = 'true';
      const legacy = {
        ...baseJob,
        validThrough: undefined,
        closesAt: null,
      };
      expect(shouldEmitPublicJobPostingJsonLd(legacy, now)).toBe(true);
      const jsonLd = buildJobJsonLd(legacy) as Record<string, unknown> | null;
      expect(jsonLd).not.toBeNull();
      expect(jsonLd).not.toHaveProperty('validThrough');
    });

    it('active jobs still include real validThrough when present', () => {
      process.env[JOB_EXPIRY_ENFORCE_ENV] = 'true';
      const jsonLd = buildJobJsonLd(baseJob) as Record<string, unknown> | null;
      expect(jsonLd?.validThrough).toBe('2026-12-01');
    });
  });

  describe('sitemap query composition', () => {
    it('enforcement off: published $ne false only', () => {
      delete process.env[JOB_EXPIRY_ENFORCE_ENV];
      const base = { published: { $ne: false } };
      expect(andWithEnforcedPubliclyActiveJobFilter(base, now)).toBe(base);
    });

    it('enforcement on: wraps with publicly-active grandfather filter', () => {
      process.env[JOB_EXPIRY_ENFORCE_ENV] = 'true';
      const base = { published: { $ne: false } };
      expect(andWithEnforcedPubliclyActiveJobFilter(base, now)).toEqual({
        $and: [expectedActive(), base],
      });
    });
  });

  describe('source wiring safeguards', () => {
    it('detail page uses soft-expiry helpers, related query builders, and noindex for expired', () => {
      const pageSource = readFileSync(
        join(
          process.cwd(),
          'app/[locale]/job/[country]/[slug]/page.tsx',
        ),
        'utf8',
      );
      expect(pageSource).toContain('isPublishedJobSoftExpired');
      expect(pageSource).toContain('canAcceptPublicApplication');
      expect(pageSource).toContain('shouldEmitPublicJobPostingJsonLd');
      expect(pageSource).toContain('buildOtherJobsAtCompanyQuery');
      expect(pageSource).toContain('buildOtherJobsInCountryQuery');
      expect(pageSource).toContain('This position is no longer available.');
      expect(pageSource).toContain('index: false as const, follow: true as const');
      // Soft-expired must remain accessible — detail lookup must not use listing filter alone
      expect(pageSource).not.toMatch(
        /getJob\([^)]*andWithEnforcedPubliclyActiveJobFilter/,
      );
    });

    it('sitemap composes enforced filter at request time', () => {
      const sitemapSource = readFileSync(
        join(process.cwd(), 'app/sitemap.ts'),
        'utf8',
      );
      expect(sitemapSource).toContain('andWithEnforcedPubliclyActiveJobFilter');
      expect(sitemapSource).toContain('sitemapNow');
      expect(sitemapSource).toContain('Job.find(jobSitemapQuery)');
    });

    it('applications POST gates with canAcceptPublicApplication and race re-check', () => {
      const routeSource = readFileSync(
        join(process.cwd(), 'app/api/applications/route.ts'),
        'utf8',
      );
      expect(routeSource).toContain('canAcceptPublicApplication');
      expect(routeSource).toContain('JOB_EXPIRED_CODE');
      expect(routeSource).toContain('andWithEnforcedPubliclyActiveJobFilter');
      expect(routeSource).toContain('stillEligible');
      expect(routeSource).toContain('JOB_EXPIRED_CODE');
      expect(routeSource).toContain('JOB_EXPIRED_MESSAGE');
      expect(JOB_EXPIRED_CODE).toBe('JOB_EXPIRED');
      expect(JOB_EXPIRED_MESSAGE).toContain('no longer available');
      // Recruiter contact path must remain untouched by public apply expiry gate placement
      expect(routeSource).toContain('RECRUITER CONTACTING A CANDIDATE');
    });

    it('JobApplySection accepts jobAcceptingApplications and hides external methods', () => {
      const applySource = readFileSync(
        join(
          process.cwd(),
          'app/[locale]/jobs/[id]/JobApplySection.tsx',
        ),
        'utf8',
      );
      expect(applySource).toContain('jobAcceptingApplications');
      expect(applySource).toContain(
        'jobAcceptingApplications && (applyByEmail || applyByWebsite || applyByWhatsApp)',
      );
    });

    it('ID redirect keeps published soft-expired jobs redirectable (no listing filter)', () => {
      const redirectSource = readFileSync(
        join(process.cwd(), 'app/[locale]/jobs/[id]/page.tsx'),
        'utf8',
      );
      expect(redirectSource).toContain('job.published === false');
      expect(redirectSource).not.toContain('andWithEnforcedPubliclyActiveJobFilter');
      expect(redirectSource).not.toContain('isPublishedJobSoftExpired');
    });
  });

  describe('metadata robots semantics (helper-level)', () => {
    it('soft-expired implies noindex,follow when enforce on; active does not', () => {
      process.env[JOB_EXPIRY_ENFORCE_ENV] = 'true';
      const expired = isPublishedJobSoftExpired(
        { published: true, validThrough: past },
        now,
      );
      const active = isPublishedJobSoftExpired(
        { published: true, validThrough: future },
        now,
      );
      expect(expired).toBe(true);
      expect(active).toBe(false);
      // Mirrors page robots construction
      const robotsFor = (softExpired: boolean, isUnpublishedAdmin: boolean) =>
        isUnpublishedAdmin
          ? { index: false as const, follow: false as const }
          : softExpired
            ? { index: false as const, follow: true as const }
            : undefined;
      expect(robotsFor(expired, false)).toEqual({ index: false, follow: true });
      expect(robotsFor(active, false)).toBeUndefined();
    });

    it('enforcement off: soft-expired false so robots stay undefined for published', () => {
      delete process.env[JOB_EXPIRY_ENFORCE_ENV];
      expect(
        isPublishedJobSoftExpired({ published: true, validThrough: past }, now),
      ).toBe(false);
    });
  });
});
