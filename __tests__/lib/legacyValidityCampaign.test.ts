/**
 * @jest-environment node
 */
import { EmailCategory } from '@/lib/email';
import {
  LEGACY_VALIDITY_CAMPAIGN_TOKEN_EXPIRES_AT,
  LEGACY_VALIDITY_GRACE_END,
  LEGACY_VALIDITY_LAST_CONFIRMATION_DAY_LABEL,
  assessCampaignTokenTtl,
  buildCampaignDedupeKey,
  buildKickoffMessages,
  buildReminderMessages,
  dedupeCampaignMessages,
  getLegacyValidityCampaignEmailCategory,
  planCampaignDelivery,
  selectLegacyValidityCampaignAudiences,
  type DryRunProposedChange,
} from '@/lib/jobs/legacyValidityCampaign';
import {
  LEGACY_VALIDITY_GRACE_DAYS,
  proposeCat2ValidThrough,
  proposeCat3ValidThrough,
} from '@/lib/jobs/legacyValidityBackfill';
import { jobValidityPolicyAnnouncementEmail } from '@/lib/email/templates/jobValidityPolicyAnnouncement';
import {
  jobValidityCat3CampaignEmail,
  jobValidityCat3ReminderEmail,
} from '@/lib/email/templates/jobValidityCat3Campaign';
import {
  LEGACY_VALIDITY_EXPIRY_FROM_LABEL,
  renderCampaignMessagePreview,
} from '@/lib/email/renderLegacyValidityCampaign';
import {
  campaignEventTypeForWave,
  resolveCampaignEmailCategory,
} from '@/lib/email/sendLegacyValidityCampaign';

function row(
  partial: Partial<DryRunProposedChange> & {
    jobId: string;
    recruiterId: string;
    category: string;
  },
): DryRunProposedChange {
  return {
    companyId: 'co1',
    proposedValidThrough: LEGACY_VALIDITY_GRACE_END.toISOString(),
    datePosted: '2026-01-01T00:00:00.000Z',
    closesAt: null,
    ...partial,
  };
}

describe('legacyValidityCampaign deadline alignment', () => {
  it('Cat3 validity / token absolute expiry is 24 December 00:00 UTC', () => {
    expect(LEGACY_VALIDITY_GRACE_DAYS).toBe(15);
    expect(LEGACY_VALIDITY_GRACE_END.toISOString()).toBe('2026-12-24T00:00:00.000Z');
    expect(LEGACY_VALIDITY_CAMPAIGN_TOKEN_EXPIRES_AT.toISOString()).toBe(
      '2026-12-24T00:00:00.000Z',
    );
    expect(proposeCat3ValidThrough().toISOString()).toBe('2026-12-24T00:00:00.000Z');
  });

  it('Cat2 remains datePosted + 90 days', () => {
    const dp = new Date('2026-10-01T12:00:00.000Z');
    expect(proposeCat2ValidThrough(dp).toISOString()).toBe('2026-12-30T12:00:00.000Z');
  });

  it('copy uses 23 December as last confirmation day and 24 December expiry-from', () => {
    expect(LEGACY_VALIDITY_LAST_CONFIRMATION_DAY_LABEL).toBe('23 December 2026');
    expect(LEGACY_VALIDITY_EXPIRY_FROM_LABEL).toBe('24 December 2026');
    const email = jobValidityCat3CampaignEmail({
      lastConfirmationDayLabel: LEGACY_VALIDITY_LAST_CONFIRMATION_DAY_LABEL,
      expiryFromLabel: LEGACY_VALIDITY_EXPIRY_FROM_LABEL,
      dashboardUrl: 'https://chickenloop.com/recruiter',
      digestConfirmUrl: 'https://chickenloop.com/en/jobs/confirm/t',
      jobs: [
        {
          jobId: 'j1',
          jobTitle: 'Role',
        },
      ],
    });
    expect(email.subject).toContain('by 23 December 2026');
    expect(email.html).toContain('Please confirm by');
    expect(email.html).toContain('23 December 2026');
    expect(email.html).toContain('expire from');
    expect(email.html).toContain('24 December 2026');
    expect(email.html).toContain('Confirm all listed jobs');
    expect(email.html).not.toContain('each jobs');
  });
});

describe('legacyValidityCampaign audience selection', () => {
  const proposed: DryRunProposedChange[] = [
    row({ jobId: 'j-cat1-skip', recruiterId: 'r-x', category: 'cat1_already_valid' }),
    row({ jobId: 'j-a1', recruiterId: 'r-a', category: 'cat2_young_legacy' }),
    row({ jobId: 'j-a2', recruiterId: 'r-a', category: 'cat2_young_legacy' }),
    row({ jobId: 'j-b1', recruiterId: 'r-b', category: 'cat3_grace_campaign' }),
    row({ jobId: 'j-b2', recruiterId: 'r-b', category: 'cat3_grace_campaign' }),
    row({ jobId: 'j-b-cat2', recruiterId: 'r-b', category: 'cat2_young_legacy' }),
    row({ jobId: 'j-c1', recruiterId: 'r-c', category: 'cat3_grace_campaign' }),
    row({
      jobId: 'j-orphan',
      recruiterId: null as unknown as string,
      category: 'cat3_grace_campaign',
    }),
  ];

  it('selects Cat2-only as audience A and Cat3-bearing as audience B', () => {
    const audiences = selectLegacyValidityCampaignAudiences(proposed);
    expect(audiences.stats.audienceARecruiters).toBe(1);
    expect(audiences.audienceA[0].recruiterId).toBe('r-a');
    expect(audiences.stats.audienceBRecruiters).toBe(2);
    expect(audiences.stats.audienceBCat3Jobs).toBe(3);
    expect(audiences.stats.audienceBAlsoCat2Jobs).toBe(1);
  });

  it('excludes Cat1-style rows from email audiences', () => {
    const audiences = selectLegacyValidityCampaignAudiences(proposed);
    const allJobIds = [
      ...audiences.audienceA.flatMap((b) => b.cat2Jobs.map((j) => j.jobId)),
      ...audiences.audienceB.flatMap((b) => [
        ...b.cat2Jobs.map((j) => j.jobId),
        ...b.cat3Jobs.map((j) => j.jobId),
      ]),
    ];
    expect(allJobIds).not.toContain('j-cat1-skip');
  });

  it('builds one announcement per Cat2-only recruiter and one Cat3 digest per Cat3 recruiter', () => {
    const audiences = selectLegacyValidityCampaignAudiences(proposed);
    const kickoff = buildKickoffMessages(audiences);
    expect(kickoff.filter((m) => m.wave === 'announcement')).toHaveLength(1);
    expect(kickoff.filter((m) => m.wave === 'cat3_confirm')).toHaveLength(2);
    const b = kickoff.find((m) => m.recruiterId === 'r-b');
    expect(b?.cat3JobIds).toEqual(['j-b1', 'j-b2']);
    expect(b?.dedupeKey).toBe(
      buildCampaignDedupeKey({ wave: 'cat3_confirm', recruiterId: 'r-b' }),
    );
  });

  it('does not duplicate recruiters across waves', () => {
    const audiences = selectLegacyValidityCampaignAudiences(proposed);
    const kickoff = buildKickoffMessages(audiences);
    const ids = kickoff.map((m) => m.recruiterId);
    expect(new Set(ids).size).toBe(ids.length);
    const announced = new Set(
      kickoff.filter((m) => m.wave === 'announcement').map((m) => m.recruiterId),
    );
    const cat3 = new Set(
      kickoff.filter((m) => m.wave === 'cat3_confirm').map((m) => m.recruiterId),
    );
    for (const id of cat3) {
      expect(announced.has(id)).toBe(false);
    }
  });
});

describe('legacyValidityCampaign reminders', () => {
  const proposed: DryRunProposedChange[] = [
    row({ jobId: 'j1', recruiterId: 'r1', category: 'cat3_grace_campaign' }),
    row({ jobId: 'j2', recruiterId: 'r1', category: 'cat3_grace_campaign' }),
    row({ jobId: 'j3', recruiterId: 'r2', category: 'cat3_grace_campaign' }),
    row({ jobId: 'j4', recruiterId: 'r3', category: 'cat2_young_legacy' }),
  ];

  it('filters to outstanding Cat3 jobs after partial confirmation', () => {
    const audiences = selectLegacyValidityCampaignAudiences(proposed);
    const reminders = buildReminderMessages(audiences, ['j1']);
    expect(reminders).toHaveLength(2);
    const r1 = reminders.find((m) => m.recruiterId === 'r1');
    expect(r1?.cat3JobIds).toEqual(['j2']);
    expect(reminders.find((m) => m.recruiterId === 'r3')).toBeUndefined();
  });

  it('omits recruiters who confirmed all Cat3 jobs', () => {
    const audiences = selectLegacyValidityCampaignAudiences(proposed);
    const reminders = buildReminderMessages(audiences, ['j1', 'j2', 'j3']);
    expect(reminders).toHaveLength(0);
  });

  it('excludes suppressed recruiters from reminders', () => {
    const audiences = selectLegacyValidityCampaignAudiences(proposed);
    const reminders = buildReminderMessages(audiences, [], {
      suppressedRecruiterIds: ['r1'],
    });
    expect(reminders.find((m) => m.recruiterId === 'r1')).toBeUndefined();
    expect(reminders.find((m) => m.recruiterId === 'r2')?.cat3JobIds).toEqual(['j3']);
  });
});

describe('legacyValidityCampaign delivery batching', () => {
  it('batches by daily budget and dedupes', () => {
    const messages = Array.from({ length: 250 }, (_, i) => ({
      wave: 'cat3_confirm' as const,
      recruiterId: `r${i}`,
      dedupeKey: buildCampaignDedupeKey({ wave: 'cat3_confirm', recruiterId: `r${i}` }),
      jobIds: [`j${i}`],
      cat3JobIds: [`j${i}`],
    }));
    messages.push({ ...messages[0] });
    const plan = planCampaignDelivery({
      messages,
      startDateUtc: new Date('2026-12-09T00:00:00.000Z'),
      dailyBudget: 100,
    });
    expect(plan.totalMessages).toBe(250);
    expect(plan.totalBatchDays).toBe(3);
    expect(plan.waves[0].batches[0].messages).toHaveLength(100);
    expect(plan.waves[0].batches[2].messages).toHaveLength(50);
  });

  it('dedupeCampaignMessages keeps first occurrence', () => {
    const key = buildCampaignDedupeKey({ wave: 'announcement', recruiterId: 'r1' });
    const out = dedupeCampaignMessages([
      {
        wave: 'announcement',
        recruiterId: 'r1',
        dedupeKey: key,
        jobIds: ['a'],
        cat3JobIds: [],
      },
      {
        wave: 'announcement',
        recruiterId: 'r1',
        dedupeKey: key,
        jobIds: ['b'],
        cat3JobIds: [],
      },
    ]);
    expect(out).toHaveLength(1);
    expect(out[0].jobIds).toEqual(['a']);
  });
});

describe('legacyValidityCampaign preferences', () => {
  it('Cat3 confirmation and reminder use CRITICAL_TRANSACTIONAL', () => {
    expect(getLegacyValidityCampaignEmailCategory('cat3_confirm')).toBe(
      'critical_transactional',
    );
    expect(getLegacyValidityCampaignEmailCategory('cat3_reminder')).toBe(
      'critical_transactional',
    );
    expect(resolveCampaignEmailCategory('cat3_confirm')).toBe(
      EmailCategory.CRITICAL_TRANSACTIONAL,
    );
    expect(campaignEventTypeForWave('cat3_reminder')).toContain('reminder');
  });

  it('Cat2 announcement uses IMPORTANT_TRANSACTIONAL', () => {
    expect(getLegacyValidityCampaignEmailCategory('announcement')).toBe(
      'important_transactional',
    );
    expect(resolveCampaignEmailCategory('announcement')).toBe(
      EmailCategory.IMPORTANT_TRANSACTIONAL,
    );
  });

  it('announcement has no Dec 23 confirmation requirement', () => {
    const email = jobValidityPolicyAnnouncementEmail({
      recruiterName: 'Alex',
      dashboardUrl: 'https://chickenloop.com/recruiter',
    });
    expect(email.html).toContain('No immediate action is required');
    expect(email.html).not.toContain('23 December');
    expect(email.html).not.toContain('/jobs/confirm/');
  });
});

describe('legacyValidityCampaign templates', () => {
  it('Cat3 consolidated email uses one digest confirm action for all listed jobs', () => {
    const email = jobValidityCat3CampaignEmail({
      recruiterName: 'Alex',
      lastConfirmationDayLabel: '23 December 2026',
      expiryFromLabel: '24 December 2026',
      dashboardUrl: 'https://chickenloop.com/recruiter',
      digestConfirmUrl: 'https://chickenloop.com/en/jobs/confirm/digest-token',
      jobs: [
        {
          jobId: 'job-aaa',
          jobTitle: 'Role A',
        },
        {
          jobId: 'job-bbb',
          jobTitle: 'Role B',
        },
      ],
    });
    expect(email.subject).toContain('2 Chickenloop jobs');
    expect(email.html).toContain('digest-token');
    expect(email.html).toContain('Confirm all listed jobs');
    expect(email.html).toContain('Role A');
    expect(email.html).toContain('Role B');
    expect(email.html).not.toContain('Confirm this job');
  });

  it('reminder lists only provided outstanding jobs', () => {
    const email = jobValidityCat3ReminderEmail({
      lastConfirmationDayLabel: '23 December 2026',
      expiryFromLabel: '24 December 2026',
      dashboardUrl: 'https://chickenloop.com/recruiter',
      digestConfirmUrl: 'https://chickenloop.com/en/jobs/confirm/token-z',
      jobs: [
        {
          jobId: 'job-zzz',
          jobTitle: 'Still Open',
        },
      ],
    });
    expect(email.subject).toMatch(/^Reminder:/);
    expect(email.html).toContain('Still Open');
    expect(email.html).toContain('expire from');
    expect(email.html).toContain('Confirm all listed jobs');
  });

  it('associates synthetic digest preview with the recruiter and listed jobs', () => {
    const rendered = renderCampaignMessagePreview({
      message: {
        wave: 'cat3_confirm',
        recruiterId: 'r1',
        dedupeKey: buildCampaignDedupeKey({ wave: 'cat3_confirm', recruiterId: 'r1' }),
        jobIds: ['abc123', 'def456'],
        cat3JobIds: ['abc123', 'def456'],
      },
      titleByJobId: { abc123: 'Alpha', def456: 'Beta' },
    });
    expect(rendered.jobLines[0]).toEqual({
      jobId: 'abc123',
      jobTitle: 'Alpha',
    });
    expect(rendered.digestConfirmUrl).toContain('preview-synthetic-digest-r1');
    expect(rendered.absoluteTokenExpiresAtUtc).toBe('2026-12-24T00:00:00.000Z');
    expect(rendered.emailCategory).toBe('critical_transactional');
  });

  it('escapes HTML in job titles', () => {
    const email = jobValidityCat3CampaignEmail({
      lastConfirmationDayLabel: '23 December 2026',
      expiryFromLabel: '24 December 2026',
      dashboardUrl: 'https://example.com/recruiter',
      digestConfirmUrl: 'https://example.com/en/jobs/confirm/t',
      jobs: [
        {
          jobId: 'j1',
          jobTitle: '<script>x</script>',
        },
      ],
    });
    expect(email.html).not.toContain('<script>x</script>');
    expect(email.html).toContain('&lt;script&gt;x&lt;/script&gt;');
  });
});

describe('legacyValidityCampaign live send guard', () => {
  it('refuses live campaign sends in Phase 3C.4.2', async () => {
    const { sendLegacyValidityCampaignMessage } = await import(
      '@/lib/email/sendLegacyValidityCampaign'
    );
    await expect(
      sendLegacyValidityCampaignMessage({
        wave: 'announcement',
        recruiterId: 'r1',
        recruiterEmail: 'preview@example.com',
      }),
    ).rejects.toThrow(/refuses live campaign sends/i);
  });
});

describe('legacyValidityCampaign token TTL assessment', () => {
  it('flags default 14-day TTL from campaign start as unsuitable vs absolute deadline', () => {
    const assessment = assessCampaignTokenTtl({
      tokenTtlDays: 14,
      issuedAt: new Date('2026-12-09T00:00:00.000Z'),
      graceEnd: new Date('2026-12-24T00:00:00.000Z'),
    });
    expect(assessment.suitable).toBe(false);
    expect(assessment.recommendedExpiresAt).toBe('2026-12-24T00:00:00.000Z');
    expect(assessment.absoluteTokenExpiresAt).toBe('2026-12-24T00:00:00.000Z');
  });

  it('accepts relative TTL of 15 days from campaign start', () => {
    const assessment = assessCampaignTokenTtl({
      tokenTtlDays: 15,
      issuedAt: new Date('2026-12-09T00:00:00.000Z'),
      graceEnd: new Date('2026-12-24T00:00:00.000Z'),
    });
    expect(assessment.suitable).toBe(true);
  });
});
