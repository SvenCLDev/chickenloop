import mongoose from 'mongoose';
import {
  getActiveFilterKeys,
  labelForFilterKey,
  listEventForPage,
  resolveCompanyIdForAnalytics,
  snapshotCandidateFilters,
} from '@/lib/talentSearchAnalytics';

describe('talentSearchAnalytics helpers', () => {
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
});

