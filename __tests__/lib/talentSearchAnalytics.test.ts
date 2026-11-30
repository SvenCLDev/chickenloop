jest.mock('@/lib/db', () => ({
  __esModule: true,
  default: jest.fn().mockResolvedValue(undefined),
}));

jest.mock('@/models/User', () => ({
  __esModule: true,
  default: {
    findById: jest.fn().mockReturnValue({
      select: jest.fn().mockReturnValue({
        lean: jest.fn().mockResolvedValue({ companyId: null }),
      }),
    }),
  },
}));

jest.mock('@/models/TalentSearchAnalytics', () => ({
  __esModule: true,
  default: {
    create: jest.fn(),
  },
  TALENT_SEARCH_ANALYTICS_EVENTS: [
    'talent_search',
    'talent_search_page',
    'talent_profile_view',
    'email_revealed',
    'phone_revealed',
    'contact_email_clicked',
    'contact_phone_clicked',
    'candidate_contacted',
  ],
}));

import mongoose from 'mongoose';
import TalentSearchAnalytics from '@/models/TalentSearchAnalytics';
import {
  getActiveFilterKeys,
  labelForFilterKey,
  listEventForPage,
  logTalentSearchEvent,
  resolveCompanyIdForAnalytics,
  snapshotCandidateFilters,
} from '@/lib/talentSearchAnalytics';

describe('talentSearchAnalytics helpers', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('classifies page 1 as talent_search and later pages as talent_search_page', () => {
    expect(listEventForPage(1)).toBe('talent_search');
    expect(listEventForPage(undefined)).toBe('talent_search');
    expect(listEventForPage(2)).toBe('talent_search_page');
  });

  it('snapshots only non-empty filters and omits default sort', () => {
    expect(
      snapshotCandidateFilters({
        kw: 'kitesurf',
        workArea: ['Instruction'],
        sort: 'last_active',
        page: 1,
        verifiedOnly: false,
      })
    ).toEqual({
      kw: 'kitesurf',
      workArea: ['Instruction'],
    });

    expect(
      snapshotCandidateFilters({
        page: 3,
        sort: 'updated',
      })
    ).toEqual({
      sort: 'updated',
      page: 3,
    });
  });

  it('lists active filter keys without pagination', () => {
    expect(
      getActiveFilterKeys({
        kw: 'RYA',
        sport: ['kitesurfing'],
        page: 2,
        sort: 'last_active',
      })
    ).toEqual(['kw', 'sport']);
  });

  it('labels known filter keys', () => {
    expect(labelForFilterKey('verifiedOnly')).toBe('Verified only');
    expect(labelForFilterKey('custom')).toBe('custom');
  });

  it('stores companyId when available and omits when unavailable', () => {
    const valid = '507f1f77bcf86cd799439011';
    const resolved = resolveCompanyIdForAnalytics(valid);
    expect(resolved).toBeInstanceOf(mongoose.Types.ObjectId);
    expect(String(resolved)).toBe(valid);

    expect(resolveCompanyIdForAnalytics(null)).toBeNull();
    expect(resolveCompanyIdForAnalytics(undefined)).toBeNull();
    expect(resolveCompanyIdForAnalytics('')).toBeNull();
    expect(resolveCompanyIdForAnalytics('not-an-object-id')).toBeNull();
  });

  it('omits dedupeKey on ordinary search/view create payloads', async () => {
    (TalentSearchAnalytics.create as jest.Mock).mockResolvedValue({});
    const recruiterId = '507f1f77bcf86cd799439022';

    await logTalentSearchEvent({
      event: 'talent_search',
      recruiterId,
      role: 'recruiter',
      filters: { kw: 'kite' },
      resultCount: 3,
      companyId: null,
    });
    await logTalentSearchEvent({
      event: 'talent_profile_view',
      recruiterId,
      role: 'recruiter',
      candidateId: '507f1f77bcf86cd799439011',
      companyId: null,
    });

    expect(TalentSearchAnalytics.create).toHaveBeenCalledTimes(2);
    for (const [payload] of (TalentSearchAnalytics.create as jest.Mock).mock.calls) {
      expect(payload).not.toHaveProperty('dedupeKey');
      expect(Object.prototype.hasOwnProperty.call(payload, 'dedupeKey')).toBe(
        false
      );
    }
  });

  it('allows multiple ordinary events without treating them as dedupe conflicts', async () => {
    (TalentSearchAnalytics.create as jest.Mock).mockResolvedValue({});
    const recruiterId = '507f1f77bcf86cd799439022';

    const results = await Promise.all([
      logTalentSearchEvent({
        event: 'talent_search',
        recruiterId,
        role: 'recruiter',
        companyId: null,
      }),
      logTalentSearchEvent({
        event: 'talent_search',
        recruiterId,
        role: 'recruiter',
        companyId: null,
      }),
      logTalentSearchEvent({
        event: 'talent_search_page',
        recruiterId,
        role: 'recruiter',
        companyId: null,
      }),
    ]);

    expect(results).toEqual([
      { inserted: true },
      { inserted: true },
      { inserted: true },
    ]);
    expect(TalentSearchAnalytics.create).toHaveBeenCalledTimes(3);
    for (const [payload] of (TalentSearchAnalytics.create as jest.Mock).mock.calls) {
      expect(payload).not.toHaveProperty('dedupeKey');
    }
  });

  it('treats duplicate dedupeKey as success no-op', async () => {
    const err = Object.assign(new Error('E11000 duplicate'), { code: 11000 });
    (TalentSearchAnalytics.create as jest.Mock).mockRejectedValueOnce(err);

    const result = await logTalentSearchEvent({
      event: 'email_revealed',
      recruiterId: '507f1f77bcf86cd799439022',
      role: 'recruiter',
      candidateId: '507f1f77bcf86cd799439011',
      dedupeKey: 'email_revealed:r:cv',
    });

    expect(result).toEqual({ inserted: false });
  });

  it('persists jobId and dedupeKey without contact PII fields', async () => {
    (TalentSearchAnalytics.create as jest.Mock).mockResolvedValueOnce({});
    const jobId = '507f1f77bcf86cd799439033';
    const recruiterId = '507f1f77bcf86cd799439022';
    const cvId = '507f1f77bcf86cd799439011';

    const result = await logTalentSearchEvent({
      event: 'candidate_contacted',
      recruiterId,
      role: 'recruiter',
      candidateId: cvId,
      jobId,
      dedupeKey: `candidate_contacted:${recruiterId}:${cvId}:${jobId}`,
      companyId: null,
    });

    expect(result).toEqual({ inserted: true });
    expect(TalentSearchAnalytics.create).toHaveBeenCalledWith(
      expect.objectContaining({
        event: 'candidate_contacted',
        dedupeKey: `candidate_contacted:${recruiterId}:${cvId}:${jobId}`,
        jobId: expect.any(mongoose.Types.ObjectId),
      })
    );
    const payload = (TalentSearchAnalytics.create as jest.Mock).mock.calls[0][0];
    expect(payload).not.toHaveProperty('email');
    expect(payload).not.toHaveProperty('phone');
  });
});

