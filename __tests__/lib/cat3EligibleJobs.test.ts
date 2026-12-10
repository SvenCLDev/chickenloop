/**
 * @jest-environment node
 *
 * MongoMemoryServer (suite) — Cat3 eligibility State A / State B predicate.
 */

import mongoose from 'mongoose';
import Job from '@/models/Job';
import Company from '@/models/Company';
import {
  buildCat3EligibleJobsMongoFilter,
  buildOutstandingCat3ValidThroughMongoClause,
  isOutstandingCat3ValidThrough,
  maxDatePostedForCat3Age,
  queryCat3EligibleJobsForRecruiter,
  queryCat3EligibleJobIdsForRecruiter,
} from '@/lib/jobs/cat3EligibleJobs';
import {
  LEGACY_VALIDITY_CAMPAIGN_START,
  LEGACY_VALIDITY_GRACE_END,
} from '@/lib/jobs/legacyValidityBackfill';
import { JOB_VALIDITY_DAYS } from '@/lib/jobs/jobValidity';
import { evaluateCat2AnnouncementSendEligibility } from '@/lib/jobs/cat2EligibleJobs';

describe('isOutstandingCat3ValidThrough / mongo clause', () => {
  it('accepts State A absent/null and State B exact grace end', () => {
    expect(isOutstandingCat3ValidThrough(null)).toBe(true);
    expect(isOutstandingCat3ValidThrough(undefined)).toBe(true);
    expect(isOutstandingCat3ValidThrough(LEGACY_VALIDITY_GRACE_END)).toBe(true);
    expect(
      isOutstandingCat3ValidThrough(new Date(LEGACY_VALIDITY_GRACE_END.getTime())),
    ).toBe(true);
  });

  it('rejects other populated validThrough values', () => {
    expect(
      isOutstandingCat3ValidThrough(new Date('2026-12-23T23:59:59.999Z')),
    ).toBe(false);
    expect(
      isOutstandingCat3ValidThrough(new Date('2026-12-24T00:00:00.001Z')),
    ).toBe(false);
    expect(
      isOutstandingCat3ValidThrough(new Date('2027-01-01T00:00:00.000Z')),
    ).toBe(false);
    expect(isOutstandingCat3ValidThrough('2026-12-24T00:00:00.000Z')).toBe(
      false,
    );
  });

  it('mongo clause includes null, absent, and exact grace end only', () => {
    const clause = buildOutstandingCat3ValidThroughMongoClause();
    expect(clause).toEqual({
      $or: [
        { validThrough: null },
        { validThrough: { $exists: false } },
        { validThrough: LEGACY_VALIDITY_GRACE_END },
      ],
    });
  });
});

describe('cat3EligibleJobs authoritative predicate (poster-based)', () => {
  const recruiterId = new mongoose.Types.ObjectId();
  const otherRecruiterId = new mongoose.Types.ObjectId();
  const companyId = new mongoose.Types.ObjectId();
  const otherCompanyId = new mongoose.Types.ObjectId();
  const orphanCompanyId = new mongoose.Types.ObjectId();
  const now = new Date('2026-12-10T12:00:00.000Z');

  beforeEach(async () => {
    await Job.deleteMany({});
    await Company.deleteMany({});
    await Company.create({
      _id: companyId,
      name: 'Owned Co',
      ownerRecruiter: recruiterId,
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
      title: 'Legacy Role',
      description: 'd',
      recruiter: recruiterId,
      companyId,
      city: 'Amsterdam',
      country: 'NL',
      type: 'full_time',
      published: true,
      status: 'published',
      // Age >= 90d at campaign start 2026-12-09
      datePosted: new Date('2026-08-01T00:00:00.000Z'),
      ...overrides,
    });
    return _id;
  }

  it('1. State A: validThrough absent + no confirmation — eligible', async () => {
    const id = await seedJob();
    await Job.collection.updateOne({ _id: id }, { $unset: { validThrough: '' } });
    const ids = await queryCat3EligibleJobIdsForRecruiter({
      recruiterId: String(recruiterId),
      now,
    });
    expect(ids).toEqual([String(id)]);
  });

  it('2. State A: validThrough null + no confirmation — eligible', async () => {
    const id = await seedJob({ validThrough: null });
    const ids = await queryCat3EligibleJobIdsForRecruiter({
      recruiterId: String(recruiterId),
      now,
    });
    expect(ids).toEqual([String(id)]);
  });

  it('3. State B: validThrough === LEGACY_VALIDITY_GRACE_END + no confirmation — eligible', async () => {
    const id = await seedJob({ validThrough: LEGACY_VALIDITY_GRACE_END });
    const ids = await queryCat3EligibleJobIdsForRecruiter({
      recruiterId: String(recruiterId),
      now,
    });
    expect(ids).toEqual([String(id)]);
  });

  it('4. State B grace-end + lastConfirmedAt populated — excluded', async () => {
    await seedJob({
      validThrough: LEGACY_VALIDITY_GRACE_END,
      lastConfirmedAt: new Date('2026-12-10T00:00:00.000Z'),
    });
    const ids = await queryCat3EligibleJobIdsForRecruiter({
      recruiterId: String(recruiterId),
      now,
    });
    expect(ids).toEqual([]);
  });

  it('5. Different populated validThrough — excluded', async () => {
    await seedJob({ validThrough: new Date('2027-01-01T00:00:00.000Z') });
    const ids = await queryCat3EligibleJobIdsForRecruiter({
      recruiterId: String(recruiterId),
      now,
    });
    expect(ids).toEqual([]);
  });

  it('6. validThrough earlier than grace end — excluded', async () => {
    await seedJob({
      validThrough: new Date(LEGACY_VALIDITY_GRACE_END.getTime() - 1),
    });
    const ids = await queryCat3EligibleJobIdsForRecruiter({
      recruiterId: String(recruiterId),
      now,
    });
    expect(ids).toEqual([]);
  });

  it('7. validThrough later than grace end — excluded', async () => {
    await seedJob({
      validThrough: new Date(LEGACY_VALIDITY_GRACE_END.getTime() + 1),
    });
    const ids = await queryCat3EligibleJobIdsForRecruiter({
      recruiterId: String(recruiterId),
      now,
    });
    expect(ids).toEqual([]);
  });

  it('8. Expired job — excluded', async () => {
    await seedJob({
      validThrough: LEGACY_VALIDITY_GRACE_END,
      expiredAt: new Date('2026-11-01T00:00:00.000Z'),
    });
    const ids = await queryCat3EligibleJobIdsForRecruiter({
      recruiterId: String(recruiterId),
      now,
    });
    expect(ids).toEqual([]);
  });

  it('9. Past or exact-now closesAt — excluded', async () => {
    await seedJob({
      validThrough: LEGACY_VALIDITY_GRACE_END,
      closesAt: new Date(now.getTime() - 1),
    });
    await seedJob({
      validThrough: null,
      closesAt: now,
    });
    const ids = await queryCat3EligibleJobIdsForRecruiter({
      recruiterId: String(recruiterId),
      now,
    });
    expect(ids).toEqual([]);
  });

  it('10. Draft-shaped job — excluded', async () => {
    await seedJob({
      validThrough: LEGACY_VALIDITY_GRACE_END,
      status: 'draft',
      published: true,
    });
    const ids = await queryCat3EligibleJobIdsForRecruiter({
      recruiterId: String(recruiterId),
      now,
    });
    expect(ids).toEqual([]);
  });

  it('11. Missing or invalid datePosted — excluded', async () => {
    const missing = await seedJob({ validThrough: LEGACY_VALIDITY_GRACE_END });
    await Job.collection.updateOne(
      { _id: missing },
      { $unset: { datePosted: '' } },
    );
    const invalid = await seedJob({ validThrough: null });
    await Job.collection.updateOne(
      { _id: invalid },
      { $set: { datePosted: 'not-a-date' } },
    );
    const ids = await queryCat3EligibleJobIdsForRecruiter({
      recruiterId: String(recruiterId),
      now,
    });
    expect(ids).toEqual([]);
  });

  it('12. Exact Cat3 age boundary and one-millisecond difference unchanged', async () => {
    const maxDp = maxDatePostedForCat3Age(
      LEGACY_VALIDITY_CAMPAIGN_START,
      JOB_VALIDITY_DAYS,
    );
    const onBoundary = await seedJob({
      validThrough: LEGACY_VALIDITY_GRACE_END,
      datePosted: maxDp,
    });
    const oneMsYounger = await seedJob({
      validThrough: null,
      datePosted: new Date(maxDp.getTime() + 1),
    });
    const ids = await queryCat3EligibleJobIdsForRecruiter({
      recruiterId: String(recruiterId),
      now,
    });
    expect(ids).toEqual([String(onBoundary)]);
    expect(ids).not.toContain(String(oneMsYounger));
  });

  it('13. Missing, null and orphan companyId — poster eligibility unchanged', async () => {
    const missing = await seedJob({ validThrough: LEGACY_VALIDITY_GRACE_END });
    await Job.collection.updateOne({ _id: missing }, { $unset: { companyId: '' } });
    const nulled = await seedJob({ validThrough: null });
    await Job.collection.updateOne({ _id: nulled }, { $set: { companyId: null } });
    const orphan = await seedJob({
      validThrough: LEGACY_VALIDITY_GRACE_END,
      companyId: orphanCompanyId,
    });
    expect(await Company.findById(orphanCompanyId).lean()).toBeNull();
    const ids = await queryCat3EligibleJobIdsForRecruiter({
      recruiterId: String(recruiterId),
      now,
    });
    expect(ids.sort()).toEqual(
      [String(missing), String(nulled), String(orphan)].sort(),
    );
  });

  it('14. Non-owner poster — remains eligible', async () => {
    const id = await seedJob({
      validThrough: LEGACY_VALIDITY_GRACE_END,
      companyId: otherCompanyId,
    });
    const ids = await queryCat3EligibleJobIdsForRecruiter({
      recruiterId: String(recruiterId),
      now,
    });
    expect(ids).toEqual([String(id)]);
  });

  it('15. Wrong or missing recruiter identity — remains excluded', async () => {
    await seedJob({
      validThrough: LEGACY_VALIDITY_GRACE_END,
      recruiter: otherRecruiterId,
    });
    expect(
      await queryCat3EligibleJobIdsForRecruiter({
        recruiterId: String(recruiterId),
        now,
      }),
    ).toEqual([]);
    expect(
      await queryCat3EligibleJobIdsForRecruiter({
        recruiterId: 'not-an-objectid',
        now,
      }),
    ).toEqual([]);
  });

  it('16. Cat2 jobs are not accidentally added to Cat3', async () => {
    const youngCat2 = await seedJob({
      validThrough: null,
      datePosted: new Date('2026-11-01T00:00:00.000Z'), // age < 90d
    });
    const ids = await queryCat3EligibleJobIdsForRecruiter({
      recruiterId: String(recruiterId),
      now,
    });
    expect(ids).not.toContain(String(youngCat2));
    expect(ids).toEqual([]);
  });

  it('includes published legacy jobs when poster owns the company', async () => {
    const id = await seedJob();
    const jobs = await queryCat3EligibleJobsForRecruiter({
      recruiterId: String(recruiterId),
      now,
    });
    expect(jobs.map((j) => j.jobId)).toEqual([String(id)]);
  });

  it('excludes unpublished and draft-shaped jobs (State A and B)', async () => {
    await seedJob({ published: false, validThrough: null });
    await seedJob({
      published: true,
      status: 'draft',
      validThrough: LEGACY_VALIDITY_GRACE_END,
    });
    const ids = await queryCat3EligibleJobIdsForRecruiter({
      recruiterId: String(recruiterId),
      now,
    });
    expect(ids).toEqual([]);
  });

  it('does not expand eligibility from caller-supplied IDs (query ignores them)', async () => {
    const real = await seedJob({ validThrough: LEGACY_VALIDITY_GRACE_END });
    const fake = new mongoose.Types.ObjectId();
    const filter = buildCat3EligibleJobsMongoFilter({
      recruiterId,
      now,
    });
    expect(JSON.stringify(filter)).not.toContain(String(fake));
    expect(JSON.stringify(filter)).not.toContain('companyId');
    const ids = await queryCat3EligibleJobIdsForRecruiter({
      recruiterId: String(recruiterId),
      now,
    });
    expect(ids).toEqual([String(real)]);
  });

  it('sorts and consolidates mixed State A and State B jobs', async () => {
    const a = await seedJob({ title: 'A', validThrough: null });
    const b = await seedJob({
      title: 'B',
      validThrough: LEGACY_VALIDITY_GRACE_END,
      companyId: otherCompanyId,
    });
    const ids = await queryCat3EligibleJobIdsForRecruiter({
      recruiterId: String(recruiterId),
      now,
    });
    expect(ids).toEqual([String(a), String(b)].sort());
  });

  it('filter clause uses exact grace-end Date from backfill constant', () => {
    const filter = buildCat3EligibleJobsMongoFilter({ recruiterId, now });
    expect(JSON.stringify(filter)).toContain(LEGACY_VALIDITY_GRACE_END.toISOString());
  });
});

describe('Cat2 mixed-audience regression with State B Cat3', () => {
  const recruiterId = new mongoose.Types.ObjectId();
  const companyId = new mongoose.Types.ObjectId();
  const now = new Date('2026-12-10T12:00:00.000Z');

  beforeEach(async () => {
    await Job.deleteMany({});
  });

  it('grace-end Cat3 job excludes the poster from Cat2 announcement', async () => {
    await Job.create({
      title: 'Grace Cat3',
      description: 'd',
      recruiter: recruiterId,
      companyId,
      city: 'Amsterdam',
      country: 'NL',
      type: 'full_time',
      published: true,
      status: 'published',
      datePosted: new Date('2026-08-01T00:00:00.000Z'),
      validThrough: LEGACY_VALIDITY_GRACE_END,
    });
    const result = await evaluateCat2AnnouncementSendEligibility({
      recruiterId: String(recruiterId),
      now,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe('CAT2_EXCLUDED_HAS_CAT3');
    }
  });
});
