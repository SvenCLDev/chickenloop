import {
  computeSearcherToViewerRate,
  summarizeAlertStatusCounts,
  summarizeSavedSearchCounts,
} from '@/lib/talentUsageStats';

describe('computeSearcherToViewerRate', () => {
  it('computes intersection over searchers', () => {
    expect(computeSearcherToViewerRate(['a', 'b', 'c'], ['b', 'c', 'd'])).toBe(
      0.667
    );
    expect(computeSearcherToViewerRate(['a'], ['a'])).toBe(1);
    expect(computeSearcherToViewerRate(['a'], ['b'])).toBe(0);
    expect(computeSearcherToViewerRate([], ['a'])).toBe(0);
  });
});

describe('summarizeSavedSearchCounts', () => {
  it('aggregates saved-search rollup fields', () => {
    expect(
      summarizeSavedSearchCounts({
        totalSavedSearches: 10,
        activeSavedSearches: 7,
        recruitersWithSavedSearch: 4,
      })
    ).toEqual({
      totalSavedSearches: 10,
      activeSavedSearches: 7,
      recruitersWithSavedSearch: 4,
    });
  });
});

describe('summarizeAlertStatusCounts', () => {
  it('aggregates Talent Alert status fields', () => {
    expect(
      summarizeAlertStatusCounts({
        eventsInPeriod: 20,
        recordedAsSent: 12,
        pending: 3,
        failed: 1,
        includedInDigest: 3,
        suppressed: 1,
      })
    ).toEqual({
      eventsInPeriod: 20,
      recordedAsSent: 12,
      pending: 3,
      failed: 1,
      includedInDigest: 3,
      suppressed: 1,
    });
  });
});
