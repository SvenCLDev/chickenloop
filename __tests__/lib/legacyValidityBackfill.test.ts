import {
  LEGACY_VALIDITY_CAMPAIGN_START,
  LEGACY_VALIDITY_GRACE_END,
  ageDaysAtCampaignStart,
  buildLegacyValidityRollbackPlan,
  buildLegacyValidityWriteFilter,
  buildLegacyValidityWriteUpdate,
  classifyLegacyValidityJob,
  computeRecruiterImpact,
  proposeCat2ValidThrough,
  proposeCat3ValidThrough,
} from '@/lib/jobs/legacyValidityBackfill';
import { addDaysUtc, JOB_VALIDITY_DAYS } from '@/lib/jobs/jobValidity';

describe('legacyValidityBackfill', () => {
  const campaignStart = LEGACY_VALIDITY_CAMPAIGN_START;

  it('exports grace end as campaign start + 15 days UTC', () => {
    expect(LEGACY_VALIDITY_GRACE_END.toISOString()).toBe('2026-12-24T00:00:00.000Z');
    expect(proposeCat3ValidThrough().toISOString()).toBe('2026-12-24T00:00:00.000Z');
  });

  it('Cat1: skips future validThrough', () => {
    const c = classifyLegacyValidityJob({
      _id: '1',
      published: true,
      datePosted: addDaysUtc(campaignStart, -10),
      validThrough: addDaysUtc(campaignStart, 80),
    });
    expect(c.category).toBe('cat1_already_valid');
    expect(c.willUpdate).toBe(false);
    expect(c.proposedValidThrough).toBeNull();
  });

  it('Cat2: datePosted + 90 days UTC', () => {
    const datePosted = addDaysUtc(campaignStart, -30);
    const c = classifyLegacyValidityJob({
      _id: '2',
      published: true,
      datePosted,
      validThrough: null,
      recruiter: 'r1',
      companyId: 'c1',
    });
    expect(c.category).toBe('cat2_young_legacy');
    expect(c.willUpdate).toBe(true);
    expect(c.proposedValidThrough!.toISOString()).toBe(
      proposeCat2ValidThrough(datePosted).toISOString(),
    );
    expect(c.proposedValidThrough!.getTime()).toBe(
      datePosted.getTime() + JOB_VALIDITY_DAYS * 24 * 60 * 60 * 1000,
    );
  });

  it('Cat3: campaign start + 15 days', () => {
    const datePosted = addDaysUtc(campaignStart, -120);
    const c = classifyLegacyValidityJob({
      _id: '3',
      published: true,
      datePosted,
      validThrough: null,
    });
    expect(c.category).toBe('cat3_grace_campaign');
    expect(c.proposedValidThrough!.toISOString()).toBe('2026-12-24T00:00:00.000Z');
  });

  it('exact 90-day boundary is Cat3', () => {
    const datePosted = addDaysUtc(campaignStart, -90);
    expect(ageDaysAtCampaignStart(datePosted, campaignStart)).toBe(90);
    const c = classifyLegacyValidityJob({
      _id: 'b',
      published: true,
      datePosted,
      validThrough: null,
    });
    expect(c.category).toBe('cat3_grace_campaign');
  });

  it('just under 90 days is Cat2', () => {
    const datePosted = new Date(campaignStart.getTime() - (90 * 24 * 60 * 60 * 1000 - 1));
    const c = classifyLegacyValidityJob({
      _id: 'b2',
      published: true,
      datePosted,
      validThrough: null,
    });
    expect(c.category).toBe('cat2_young_legacy');
  });

  it('Cat4: past closesAt takes precedence over Cat2/Cat3', () => {
    const c = classifyLegacyValidityJob({
      _id: '4',
      published: true,
      datePosted: addDaysUtc(campaignStart, -30),
      validThrough: null,
      closesAt: addDaysUtc(campaignStart, -1),
    });
    expect(c.category).toBe('cat4_past_closesAt');
    expect(c.willUpdate).toBe(false);
  });

  it('invalid closesAt is anomaly (not Cat2)', () => {
    const c = classifyLegacyValidityJob({
      _id: '4i',
      published: true,
      datePosted: addDaysUtc(campaignStart, -30),
      validThrough: null,
      closesAt: 'not-a-date',
    });
    expect(c.category).toBe('anomaly_invalid_closesAt');
    expect(c.willUpdate).toBe(false);
  });

  it('Cat5: missing datePosted', () => {
    const c = classifyLegacyValidityJob({
      _id: '5',
      published: true,
      validThrough: null,
      datePosted: null,
    });
    expect(c.category).toBe('cat5_missing_date');
    expect(c.willUpdate).toBe(false);
  });

  it('Cat5: invalid datePosted', () => {
    const c = classifyLegacyValidityJob({
      _id: '5i',
      published: true,
      validThrough: null,
      datePosted: 'garbage',
    });
    expect(c.category).toBe('cat5_missing_date');
  });

  it('missing/null validThrough can be updated when otherwise Cat2', () => {
    const forMissing = classifyLegacyValidityJob({
      _id: 'm',
      published: true,
      datePosted: addDaysUtc(campaignStart, -10),
    });
    const forNull = classifyLegacyValidityJob({
      _id: 'n',
      published: true,
      datePosted: addDaysUtc(campaignStart, -10),
      validThrough: null,
    });
    expect(forMissing.category).toBe('cat2_young_legacy');
    expect(forNull.category).toBe('cat2_young_legacy');
  });

  it('malformed validThrough is anomaly, not treated as missing', () => {
    const c = classifyLegacyValidityJob({
      _id: 'bad',
      published: true,
      datePosted: addDaysUtc(campaignStart, -200),
      validThrough: 'not-a-date',
    });
    expect(c.category).toBe('anomaly_malformed_validThrough');
    expect(c.willUpdate).toBe(false);
  });

  it('past existing validThrough is anomaly, not overwritten', () => {
    const c = classifyLegacyValidityJob({
      _id: 'past',
      published: true,
      datePosted: addDaysUtc(campaignStart, -200),
      validThrough: addDaysUtc(campaignStart, -1),
    });
    expect(c.category).toBe('anomaly_past_validThrough');
    expect(c.willUpdate).toBe(false);
  });

  it('unpublished is skipped', () => {
    const c = classifyLegacyValidityJob({
      _id: 'u',
      published: false,
      datePosted: addDaysUtc(campaignStart, -200),
      validThrough: null,
    });
    expect(c.category).toBe('skip_unpublished');
    expect(c.willUpdate).toBe(false);
  });

  it('UTC arithmetic across month/year boundaries', () => {
    const from = new Date('2025-12-20T00:00:00.000Z');
    const vt = proposeCat2ValidThrough(from, 90);
    expect(vt.toISOString()).toBe('2026-03-20T00:00:00.000Z');
  });

  it('idempotent reclassify after Cat2 write would skip as Cat1', () => {
    const datePosted = addDaysUtc(campaignStart, -20);
    const written = proposeCat2ValidThrough(datePosted);
    const again = classifyLegacyValidityJob({
      _id: 'idemp',
      published: true,
      datePosted,
      validThrough: written,
    });
    expect(again.category).toBe('cat1_already_valid');
    expect(again.willUpdate).toBe(false);
  });

  it('conditional write filter requires published + datePosted + missing VT', () => {
    const datePosted = new Date('2026-10-01T00:00:00.000Z');
    const filter = buildLegacyValidityWriteFilter({ jobId: 'abc', datePosted });
    expect(filter).toEqual({
      _id: 'abc',
      published: true,
      datePosted,
      $or: [{ validThrough: null }, { validThrough: { $exists: false } }],
    });
    const update = buildLegacyValidityWriteUpdate(LEGACY_VALIDITY_GRACE_END);
    expect(update).toEqual({ $set: { validThrough: LEGACY_VALIDITY_GRACE_END } });
    expect(Object.keys(update.$set)).toEqual(['validThrough']);
  });

  it('rollback unset when previous was absent, only if written value still present', () => {
    const written = LEGACY_VALIDITY_GRACE_END;
    const plan = buildLegacyValidityRollbackPlan({
      jobId: 'j1',
      writtenValidThrough: written,
      previousValidThrough: null,
      previousWasAbsent: true,
    });
    expect(plan.kind).toBe('unset');
    expect(plan.filter).toEqual({ _id: 'j1', validThrough: written });
    expect(plan.update).toEqual({ $unset: { validThrough: '' } });
  });

  it('rollback restore prior Date only when current still matches written', () => {
    const written = LEGACY_VALIDITY_GRACE_END;
    const previous = new Date('2027-01-01T00:00:00.000Z');
    const plan = buildLegacyValidityRollbackPlan({
      jobId: 'j2',
      writtenValidThrough: written,
      previousValidThrough: previous,
      previousWasAbsent: false,
    });
    expect(plan.kind).toBe('restore');
    expect(plan.filter).toEqual({ _id: 'j2', validThrough: written });
    expect(plan.update).toEqual({ $set: { validThrough: previous } });
  });

  it('recruiter impact aggregates Cat2/Cat3 only', () => {
    const rows = [
      classifyLegacyValidityJob({
        _id: 'a',
        published: true,
        recruiter: 'r1',
        datePosted: addDaysUtc(campaignStart, -10),
        validThrough: null,
      }),
      classifyLegacyValidityJob({
        _id: 'b',
        published: true,
        recruiter: 'r1',
        datePosted: addDaysUtc(campaignStart, -200),
        validThrough: null,
      }),
      classifyLegacyValidityJob({
        _id: 'c',
        published: true,
        recruiter: 'r2',
        datePosted: addDaysUtc(campaignStart, -5),
        validThrough: null,
      }),
      classifyLegacyValidityJob({
        _id: 'd',
        published: false,
        recruiter: 'r3',
        datePosted: addDaysUtc(campaignStart, -200),
        validThrough: null,
      }),
    ];
    const impact = computeRecruiterImpact(rows);
    expect(impact.affectedRecruiters).toBe(2);
    expect(impact.totalAffectedJobs).toBe(3);
    expect(impact.perRecruiter.find((r) => r.recruiterId === 'r1')).toEqual({
      recruiterId: 'r1',
      cat2: 1,
      cat3: 1,
      total: 2,
    });
  });
});
