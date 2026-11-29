import { buildRegistrationsBySource } from '@/lib/adminKpiStats';

describe('registrationsBySource role separation', () => {
  it('keeps job-seeker, recruiter, and labelled all-roles totals distinct', () => {
    const bySource = buildRegistrationsBySource({
      jobSeekers: [{ sourceCategory: 'organic_search', count: 5 }],
      recruiters: [{ sourceCategory: 'referral', count: 2 }],
      allRolesTotal: [
        { sourceCategory: 'organic_search', count: 5 },
        { sourceCategory: 'referral', count: 2 },
      ],
    });

    expect(bySource.jobSeekers).toEqual([
      { sourceCategory: 'organic_search', count: 5 },
    ]);
    expect(bySource.recruiters).toEqual([
      { sourceCategory: 'referral', count: 2 },
    ]);
    expect(bySource.allRolesTotal).toHaveLength(2);
    // Must not collapse into a single unlabelled array
    expect(bySource).toHaveProperty('jobSeekers');
    expect(bySource).toHaveProperty('recruiters');
    expect(bySource).toHaveProperty('allRolesTotal');
  });
});
