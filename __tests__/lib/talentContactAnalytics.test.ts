import {
  buildCandidateContactedDedupeKey,
  buildContactClickDedupeKey,
  buildRevealDedupeKey,
  CONTACT_CLICK_DEDUPE_WINDOW_SECONDS,
} from '@/lib/talentSearchAnalytics';
import {
  applyTalentDetailVisibility,
  applyTalentListVisibility,
  contactPresenceFlags,
} from '@/lib/talentVisibility';

describe('contact presence and visibility for recruiters', () => {
  it('exposes hasEmail/hasPhone without contact values on recruiter detail', () => {
    const detail = applyTalentDetailVisibility(
      {
        fullName: 'Jane Doe',
        email: 'jane@example.com',
        phone: '+341234',
        address: 'Somewhere',
        jobSeeker: { _id: 'u1', name: 'Jane', email: 'account@example.com' },
      },
      'recruiter'
    );

    expect(detail.email).toBeUndefined();
    expect(detail.phone).toBeUndefined();
    expect(detail.hasEmail).toBe(true);
    expect(detail.hasPhone).toBe(true);
    expect(detail.address).toBe('Somewhere');
    expect((detail.jobSeeker as { email?: string }).email).toBeUndefined();
  });

  it('sets hasPhone false when phone missing', () => {
    expect(contactPresenceFlags({ email: 'a@b.com', phone: '  ' })).toEqual({
      hasEmail: true,
      hasPhone: false,
    });
  });

  it('strips jobSeeker.email from recruiter list rows but keeps name', () => {
    const row = applyTalentListVisibility(
      {
        _id: '1',
        fullName: 'Jane Doe',
        email: 'cv@example.com',
        phone: '123',
        jobSeeker: { _id: 'u1', name: 'Jane', email: 'account@example.com' },
      },
      'recruiter'
    );
    expect(row.email).toBeUndefined();
    expect(row.phone).toBeUndefined();
    expect(row.jobSeeker?.email).toBeUndefined();
    expect(row.jobSeeker?.name).toBe('Jane');
    expect(row.displayName).toBe('Jane Doe');
  });

  it('strips jobSeeker.name for anonymous and community list rows', () => {
    const base = {
      _id: '1',
      fullName: 'Jane Doe',
      jobSeeker: { _id: 'u1', name: 'Jane Account', email: 'account@example.com' },
    };
    const anonymous = applyTalentListVisibility(base, 'anonymous');
    const community = applyTalentListVisibility(base, 'community');

    expect(anonymous.jobSeeker?.name).toBeUndefined();
    expect(anonymous.jobSeeker?.email).toBeUndefined();
    expect(community.jobSeeker?.name).toBeUndefined();
    expect(community.jobSeeker?.email).toBeUndefined();
  });
});

describe('contact analytics dedupe keys', () => {
  it('builds lifetime reveal keys per recruiter–CV pair', () => {
    expect(buildRevealDedupeKey('email_revealed', 'r1', 'cv1')).toBe(
      'email_revealed:r1:cv1'
    );
    expect(buildRevealDedupeKey('phone_revealed', 'r1', 'cv1')).toBe(
      'phone_revealed:r1:cv1'
    );
  });

  it('builds short-window click keys', () => {
    const now = new Date('2026-06-15T12:00:05.000Z');
    const bucket = Math.floor(
      now.getTime() / (CONTACT_CLICK_DEDUPE_WINDOW_SECONDS * 1000)
    );
    expect(buildContactClickDedupeKey('contact_email_clicked', 'r1', 'cv1', now)).toBe(
      `contact_email_clicked:r1:cv1:${bucket}`
    );
  });

  it('makes candidate_contacted dedupe job-aware', () => {
    expect(buildCandidateContactedDedupeKey('r1', 'cv1', null)).toBe(
      'candidate_contacted:r1:cv1'
    );
    expect(buildCandidateContactedDedupeKey('r1', 'cv1')).toBe(
      'candidate_contacted:r1:cv1'
    );
    const jobId = '507f1f77bcf86cd799439011';
    expect(buildCandidateContactedDedupeKey('r1', 'cv1', jobId)).toBe(
      `candidate_contacted:r1:cv1:${jobId}`
    );
  });
});
