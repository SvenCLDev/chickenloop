/**
 * @jest-environment node
 */

import mongoose from 'mongoose';
import Job from '@/models/Job';
import Company from '@/models/Company';
import {
  buildCat2EligibleJobsMongoFilter,
  evaluateCat2AnnouncementSendEligibility,
  queryCat2EligibleJobIdsForRecruiter,
  queryCat2EligibleJobsForRecruiter,
} from '@/lib/jobs/cat2EligibleJobs';
import { maxDatePostedForCat3Age } from '@/lib/jobs/cat3EligibleJobs';
import { LEGACY_VALIDITY_CAMPAIGN_START } from '@/lib/jobs/legacyValidityBackfill';
import { JOB_VALIDITY_DAYS } from '@/lib/jobs/jobValidity';

describe('cat2EligibleJobs send-time predicate (poster-based)', () => {
  const recruiterId = new mongoose.Types.ObjectId();
  const otherRecruiterId = new mongoose.Types.ObjectId();
  const companyId = new mongoose.Types.ObjectId();
  const otherCompanyId = new mongoose.Types.ObjectId();
  const orphanCompanyId = new mongoose.Types.ObjectId();
  const now = new Date('2026-12-10T12:00:00.000Z');
  // Young enough for Cat2: after maxDatePostedForCat3Age (2026-09-10)
  const cat2DatePosted = new Date('2026-11-01T00:00:00.000Z');
  // Old enough for Cat3
  const cat3DatePosted = new Date('2026-08-01T00:00:00.000Z');

  beforeEach(async () => {
    await Job.deleteMany({});
    await Company.deleteMany({});
    await Company.create({
      _id: companyId,
      name: 'Owned Co',
      ownerRecruiter: otherRecruiterId,
      city: 'Amsterdam',
      country: 'NL',
    });
    await Company.create({
      _id: otherCompanyId,
      name: 'Other Co',
      ownerRecruiter: otherRecruiterId,
      city: 'Berlin',
      country: 'DE',
    });
  });

  async function seedJob(overrides: Record<string, unknown> = {}) {
    const _id = new mongoose.Types.ObjectId();
    await Job.create({
      _id,
      title: 'Young Legacy Role',
      description: 'd',
      recruiter: recruiterId,
      companyId,
      city: 'Amsterdam',
      country: 'NL',
      type: 'full_time',
      published: true,
      status: 'published',
      datePosted: cat2DatePosted,
      ...overrides,
    });
    return _id;
  }

  it('includes a poster with one qualifying Cat2 job', async () => {
    const id = await seedJob();
    const jobs = await queryCat2EligibleJobsForRecruiter({
      recruiterId: String(recruiterId),
      now,
    });
    expect(jobs.map((j) => j.jobId)).toEqual([String(id)]);
    const decision = await evaluateCat2AnnouncementSendEligibility({
      recruiterId: String(recruiterId),
      now,
    });
    expect(decision).toEqual(
      expect.objectContaining({
        ok: true,
        status: 'eligible',
        cat2JobIds: [String(id)],
      }),
    );
  });

  it('skips when no Cat2-qualifying jobs remain', async () => {
    await seedJob({ published: false });
    const decision = await evaluateCat2AnnouncementSendEligibility({
      recruiterId: String(recruiterId),
      now,
    });
    expect(decision).toEqual(
      expect.objectContaining({
        ok: false,
        reason: 'no_cat2_jobs',
        code: 'CAT2_NO_QUALIFYING_JOBS',
        retryable: false,
      }),
    );
  });

  it('excludes Cat2 announcement when a qualifying Cat3 job exists (mixed)', async () => {
    await seedJob(); // Cat2
    await seedJob({ datePosted: cat3DatePosted, title: 'Old Role' }); // Cat3
    const decision = await evaluateCat2AnnouncementSendEligibility({
      recruiterId: String(recruiterId),
      now,
    });
    expect(decision).toEqual(
      expect.objectContaining({
        ok: false,
        reason: 'has_cat3_jobs',
        code: 'CAT2_EXCLUDED_HAS_CAT3',
        retryable: false,
      }),
    );
  });

  it('keeps non-owner posters eligible when other conditions pass', async () => {
    const id = await seedJob({ companyId: otherCompanyId });
    const ids = await queryCat2EligibleJobIdsForRecruiter({
      recruiterId: String(recruiterId),
      now,
    });
    expect(ids).toEqual([String(id)]);
  });

  it('does not exclude missing companyId', async () => {
    const id = await seedJob();
    await Job.collection.updateOne({ _id: id }, { $unset: { companyId: '' } });
    const decision = await evaluateCat2AnnouncementSendEligibility({
      recruiterId: String(recruiterId),
      now,
    });
    expect(decision.ok).toBe(true);
  });

  it('does not exclude orphan companyId', async () => {
    await seedJob({ companyId: orphanCompanyId });
    const company = await Company.findById(orphanCompanyId).lean();
    expect(company).toBeNull();
    const decision = await evaluateCat2AnnouncementSendEligibility({
      recruiterId: String(recruiterId),
      now,
    });
    expect(decision.ok).toBe(true);
  });

  it('excludes draft-shaped jobs', async () => {
    await seedJob({ status: 'draft', published: true });
    const ids = await queryCat2EligibleJobIdsForRecruiter({
      recruiterId: String(recruiterId),
      now,
    });
    expect(ids).toEqual([]);
  });

  it('fails closed on missing or invalid poster id', async () => {
    await seedJob();
    const decision = await evaluateCat2AnnouncementSendEligibility({
      recruiterId: 'not-an-objectid',
      now,
    });
    expect(decision).toEqual(
      expect.objectContaining({
        ok: false,
        reason: 'invalid_id',
        code: 'POSTER_ID_INVALID',
        retryable: false,
      }),
    );
  });

  it('fails closed as retryable when Cat3 exclusion query throws', async () => {
    const findSpy = jest.spyOn(Job, 'find').mockImplementationOnce(() => {
      throw new Error('cat3 db down');
    });
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);

    const decision = await evaluateCat2AnnouncementSendEligibility({
      recruiterId: String(recruiterId),
      now,
    });

    expect(decision).toEqual(
      expect.objectContaining({
        ok: false,
        reason: 'lookup_failed',
        code: 'CAT2_ELIGIBILITY_LOOKUP_FAILED',
        retryable: true,
      }),
    );
    const logged = errorSpy.mock.calls.flat().map(String).join(' ');
    expect(logged).toContain('CAT2_ELIGIBILITY_LOOKUP_FAILED');
    expect(logged).not.toContain('cat3 db down');
    findSpy.mockRestore();
    errorSpy.mockRestore();
  });

  it('fails closed as retryable when Cat2 query throws', async () => {
    const emptyLean = jest.fn().mockResolvedValue([]);
    const emptyChain = {
      select: jest.fn().mockReturnValue({
        sort: jest.fn().mockReturnValue({ lean: emptyLean }),
      }),
    };
    const findSpy = jest
      .spyOn(Job, 'find')
      .mockImplementationOnce(() => emptyChain as never)
      .mockImplementationOnce(() => {
        throw new Error('cat2 db down');
      });
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);

    const decision = await evaluateCat2AnnouncementSendEligibility({
      recruiterId: String(recruiterId),
      now,
    });

    expect(decision).toEqual(
      expect.objectContaining({
        ok: false,
        code: 'CAT2_ELIGIBILITY_LOOKUP_FAILED',
        retryable: true,
      }),
    );
    const logged = errorSpy.mock.calls.flat().map(String).join(' ');
    expect(logged).not.toContain('cat2 db down');
    findSpy.mockRestore();
    errorSpy.mockRestore();
  });

  it('filter uses recruiter identity and Cat2 age boundary without company gates', () => {
    const filter = buildCat2EligibleJobsMongoFilter({
      recruiterId,
      now,
    });
    const serialized = JSON.stringify(filter);
    expect(serialized).toContain('"recruiter"');
    expect(serialized).not.toContain('ownerRecruiter');
    expect(serialized).not.toContain('"companyId"');
    const maxDp = maxDatePostedForCat3Age(
      LEGACY_VALIDITY_CAMPAIGN_START,
      JOB_VALIDITY_DAYS,
    );
    expect(serialized).toContain(maxDp.toISOString());
  });

  describe('send-time lifecycle and age boundaries', () => {
    /**
     * Intentional send-time tightening (not a redefinition of Cat2):
     * - Original classification (`classifyLegacyValidityJob`) uses
     *   LEGACY_VALIDITY_CAMPAIGN_START for age and closesAt-at-campaign-start.
     * - Send-time Cat2 eligibility reuses that campaign-start age boundary, and
     *   additionally applies current lifecycle gates (VT / lastConfirmedAt /
     *   expiredAt / live closesAt vs `now` / draft status) consistent with Cat3 prepare.
     */
    it('documents classification campaign-start age vs send-time lifecycle tightening', () => {
      const boundary = maxDatePostedForCat3Age(
        LEGACY_VALIDITY_CAMPAIGN_START,
        JOB_VALIDITY_DAYS,
      );
      expect(LEGACY_VALIDITY_CAMPAIGN_START.toISOString()).toBe(
        '2026-12-09T00:00:00.000Z',
      );
      expect(boundary.toISOString()).toBe('2026-09-10T00:00:00.000Z');
      const filter = buildCat2EligibleJobsMongoFilter({ recruiterId, now });
      const serialized = JSON.stringify(filter);
      expect(serialized).toContain('validThrough');
      expect(serialized).toContain('lastConfirmedAt');
      expect(serialized).toContain('expiredAt');
      expect(serialized).toContain(`"closesAt":{"$gt":"${now.toISOString()}"}`);
      expect(serialized).toContain(`"$gt":"${boundary.toISOString()}"`);
    });

    it('excludes jobs with populated validThrough', async () => {
      await seedJob({ validThrough: new Date('2027-01-01T00:00:00.000Z') });
      expect(
        await queryCat2EligibleJobIdsForRecruiter({
          recruiterId: String(recruiterId),
          now,
        }),
      ).toEqual([]);
    });

    it('excludes jobs with populated lastConfirmedAt', async () => {
      await seedJob({ lastConfirmedAt: new Date('2026-12-01T00:00:00.000Z') });
      expect(
        await queryCat2EligibleJobIdsForRecruiter({
          recruiterId: String(recruiterId),
          now,
        }),
      ).toEqual([]);
    });

    it('excludes jobs with populated expiredAt', async () => {
      await seedJob({ expiredAt: new Date('2026-11-01T00:00:00.000Z') });
      expect(
        await queryCat2EligibleJobIdsForRecruiter({
          recruiterId: String(recruiterId),
          now,
        }),
      ).toEqual([]);
    });

    it('excludes jobs with closesAt in the past', async () => {
      await seedJob({ closesAt: new Date('2026-12-01T00:00:00.000Z') });
      expect(
        await queryCat2EligibleJobIdsForRecruiter({
          recruiterId: String(recruiterId),
          now,
        }),
      ).toEqual([]);
    });

    it('excludes jobs with closesAt exactly equal to now', async () => {
      await seedJob({ closesAt: now });
      expect(
        await queryCat2EligibleJobIdsForRecruiter({
          recruiterId: String(recruiterId),
          now,
        }),
      ).toEqual([]);
    });

    it('includes jobs with closesAt in the future', async () => {
      const id = await seedJob({
        closesAt: new Date('2026-12-20T00:00:00.000Z'),
      });
      expect(
        await queryCat2EligibleJobIdsForRecruiter({
          recruiterId: String(recruiterId),
          now,
        }),
      ).toEqual([String(id)]);
    });

    it('excludes datePosted exactly at the Cat2/Cat3 age boundary (Cat3 side)', async () => {
      const boundary = maxDatePostedForCat3Age(
        LEGACY_VALIDITY_CAMPAIGN_START,
        JOB_VALIDITY_DAYS,
      );
      await seedJob({ datePosted: boundary });
      expect(
        await queryCat2EligibleJobIdsForRecruiter({
          recruiterId: String(recruiterId),
          now,
        }),
      ).toEqual([]);
    });

    it('includes datePosted immediately newer than the age boundary', async () => {
      const boundary = maxDatePostedForCat3Age(
        LEGACY_VALIDITY_CAMPAIGN_START,
        JOB_VALIDITY_DAYS,
      );
      const justNewer = new Date(boundary.getTime() + 1);
      const id = await seedJob({ datePosted: justNewer });
      expect(
        await queryCat2EligibleJobIdsForRecruiter({
          recruiterId: String(recruiterId),
          now,
        }),
      ).toEqual([String(id)]);
    });

    it('excludes jobs with missing datePosted', async () => {
      const id = await seedJob();
      await Job.collection.updateOne({ _id: id }, { $unset: { datePosted: '' } });
      expect(
        await queryCat2EligibleJobIdsForRecruiter({
          recruiterId: String(recruiterId),
          now,
        }),
      ).toEqual([]);
    });

    it('excludes jobs with invalid datePosted', async () => {
      const id = await seedJob();
      // Bypass Mongoose casting — store a non-Date so $type:'date' fails closed.
      await Job.collection.updateOne(
        { _id: id },
        { $set: { datePosted: 'not-a-date' } },
      );
      expect(
        await queryCat2EligibleJobIdsForRecruiter({
          recruiterId: String(recruiterId),
          now,
        }),
      ).toEqual([]);
    });
  });
});
