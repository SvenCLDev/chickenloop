import {
  JOBS_LISTING_RESULT_FILTER_KEYS,
  isExplicitFirstPageOrAbsent,
  isSoleKitesurfingActivityFilter,
  kitesurfingJobsLandingAbsoluteUrl,
  shouldCanonicalizeJobsListingToKitesurfingLanding,
} from '@/lib/seo/jobsListingCanonical';

describe('jobsListingCanonical', () => {
  it('lists every JobListFilters key as a result-affecting filter', () => {
    expect([...JOBS_LISTING_RESULT_FILTER_KEYS].sort()).toEqual(
      [
        'activity',
        'category',
        'city',
        'country',
        'employmentType',
        'keyword',
        'language',
        'location',
      ].sort()
    );
  });

  describe('page param', () => {
    it('treats absent and empty page as first page', () => {
      expect(isExplicitFirstPageOrAbsent(undefined)).toBe(true);
      expect(isExplicitFirstPageOrAbsent(null)).toBe(true);
      expect(isExplicitFirstPageOrAbsent('')).toBe(true);
      expect(isExplicitFirstPageOrAbsent('  ')).toBe(true);
    });

    it('accepts only the explicit string "1"', () => {
      expect(isExplicitFirstPageOrAbsent('1')).toBe(true);
      expect(isExplicitFirstPageOrAbsent('2')).toBe(false);
      expect(isExplicitFirstPageOrAbsent('01')).toBe(false);
      expect(isExplicitFirstPageOrAbsent('abc')).toBe(false);
      expect(isExplicitFirstPageOrAbsent('0')).toBe(false);
      expect(isExplicitFirstPageOrAbsent('-1')).toBe(false);
      expect(isExplicitFirstPageOrAbsent('1.5')).toBe(false);
      expect(isExplicitFirstPageOrAbsent(['1'])).toBe(false);
      expect(isExplicitFirstPageOrAbsent(['1', '1'])).toBe(false);
    });
  });

  describe('shouldCanonicalizeJobsListingToKitesurfingLanding', () => {
    it('canonicalises ?activity=kitesurfing', () => {
      expect(
        shouldCanonicalizeJobsListingToKitesurfingLanding({
          filters: { activity: 'kitesurfing' },
          pageParam: undefined,
        })
      ).toBe(true);
    });

    it('canonicalises ?activity=kitesurfing&page=1', () => {
      expect(
        shouldCanonicalizeJobsListingToKitesurfingLanding({
          filters: { activity: 'kitesurfing' },
          pageParam: '1',
        })
      ).toBe(true);
    });

    it('does not canonicalise ?activity=kitesurfing&page=2', () => {
      expect(
        shouldCanonicalizeJobsListingToKitesurfingLanding({
          filters: { activity: 'kitesurfing' },
          pageParam: '2',
        })
      ).toBe(false);
    });

    it('does not canonicalise ?activity=kitesurfing&country=Spain', () => {
      expect(
        shouldCanonicalizeJobsListingToKitesurfingLanding({
          filters: { activity: 'kitesurfing', country: 'Spain' },
          pageParam: undefined,
        })
      ).toBe(false);
    });

    it('does not canonicalise ?activity=kitesurfing&keyword=instructor', () => {
      expect(
        shouldCanonicalizeJobsListingToKitesurfingLanding({
          filters: { activity: 'kitesurfing', keyword: 'instructor' },
          pageParam: undefined,
        })
      ).toBe(false);
    });

    it('does not canonicalise malformed page values even with sole kitesurfing activity', () => {
      for (const pageParam of ['abc', '0', '-1', '1.5', '01', ['1'], ['1', '2']]) {
        expect(
          shouldCanonicalizeJobsListingToKitesurfingLanding({
            filters: { activity: 'kitesurfing' },
            pageParam,
          })
        ).toBe(false);
      }
    });

    it('rejects any other non-empty result-affecting filter alongside activity', () => {
      const otherKeys = JOBS_LISTING_RESULT_FILTER_KEYS.filter((k) => k !== 'activity');
      for (const key of otherKeys) {
        expect(
          isSoleKitesurfingActivityFilter({
            activity: 'kitesurfing',
            [key]: 'x',
          })
        ).toBe(false);
      }
    });

    it('ignores whitespace-only companion filters', () => {
      expect(
        shouldCanonicalizeJobsListingToKitesurfingLanding({
          filters: {
            activity: 'kitesurfing',
            keyword: '  ',
            country: '',
          },
          pageParam: undefined,
        })
      ).toBe(true);
    });

    it('does not match other activities', () => {
      expect(
        shouldCanonicalizeJobsListingToKitesurfingLanding({
          filters: { activity: 'wingfoiling' },
          pageParam: undefined,
        })
      ).toBe(false);
    });
  });

  it('builds an absolute en landing URL', () => {
    const url = kitesurfingJobsLandingAbsoluteUrl();
    expect(url).toMatch(/\/en\/jobs\/kitesurfing-jobs$/);
    expect(url.startsWith('http')).toBe(true);
  });
});
