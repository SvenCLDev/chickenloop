import {
  normalizeAcquisitionCategory,
  parseAcquisitionPayload,
  acquisitionForUserCreate,
  acquisitionAbsentFilter,
  isAcquisitionUserIdAllowed,
} from '@/lib/acquisition';

describe('acquisition', () => {
  it('normalises paid search from utm_medium', () => {
    expect(
      normalizeAcquisitionCategory({ utm_source: 'google', utm_medium: 'cpc' })
    ).toBe('paid_search');
  });

  it('normalises organic search from referrer host', () => {
    expect(
      normalizeAcquisitionCategory({
        referrer: 'https://www.google.com/search?q=chickenloop',
      })
    ).toBe('organic_search');
  });

  it('treats empty evidence as direct when no referrer/utm', () => {
    expect(normalizeAcquisitionCategory({})).toBe('direct');
  });

  it('parses and rejects empty payloads', () => {
    expect(parseAcquisitionPayload({})).toBeNull();
    expect(parseAcquisitionPayload(null)).toBeNull();
    const parsed = parseAcquisitionPayload({
      utm_source: 'newsletter',
      utm_medium: 'email',
      capturedAt: '2026-01-01T00:00:00.000Z',
    });
    expect(parsed?.sourceCategory).toBe('email');
    expect(parsed?.utm_source).toBe('newsletter');
  });

  it('ignores spoofed client sourceCategory and derives server-side', () => {
    const parsed = parseAcquisitionPayload({
      sourceCategory: 'organic_search',
      utm_source: 'google',
      utm_medium: 'cpc',
      referrer: 'https://evil.example/spoof',
      capturedAt: '2026-01-01T00:00:00.000Z',
    });
    expect(parsed).not.toBeNull();
    // cpc → paid_search; client claimed organic_search must be ignored
    expect(parsed!.sourceCategory).toBe('paid_search');
    expect(parsed!.utm_source).toBe('google');
    expect(parsed!.utm_medium).toBe('cpc');
  });

  it('ignores misleading sourceCategory when only referrer evidence exists', () => {
    const parsed = parseAcquisitionPayload({
      sourceCategory: 'paid_search',
      referrer: 'https://linkedin.com/feed',
      capturedAt: '2026-01-01T00:00:00.000Z',
    });
    expect(parsed!.sourceCategory).toBe('social');
  });

  it('does not accept sourceCategory alone without UTM/referrer evidence', () => {
    expect(
      parseAcquisitionPayload({
        sourceCategory: 'organic_search',
        capturedAt: '2026-01-01T00:00:00.000Z',
      })
    ).toBeNull();
  });

  it('builds user create doc without null fields', () => {
    const doc = acquisitionForUserCreate({
      sourceCategory: 'referral',
      utm_source: null,
      referrer: 'https://example.com',
      capturedAt: '2026-01-01T00:00:00.000Z',
    });
    expect(doc.sourceCategory).toBe('referral');
    expect(doc.referrer).toBe('https://example.com');
    expect(doc).not.toHaveProperty('utm_source');
  });

  describe('OAuth attribution ownership + set-once', () => {
    it('allows absent or matching userId and rejects spoofed ownership', () => {
      expect(isAcquisitionUserIdAllowed(undefined, 'user-a')).toBe(true);
      expect(isAcquisitionUserIdAllowed(null, 'user-a')).toBe(true);
      expect(isAcquisitionUserIdAllowed('user-a', 'user-a')).toBe(true);
      expect(isAcquisitionUserIdAllowed('user-b', 'user-a')).toBe(false);
    });

    it('builds set-once filter scoped to authenticated user', () => {
      const filter = acquisitionAbsentFilter('507f1f77bcf86cd799439011');
      expect(filter._id).toBe('507f1f77bcf86cd799439011');
      expect(Array.isArray(filter.$or)).toBe(true);
      expect(filter.$or).toEqual(
        expect.arrayContaining([
          { acquisition: { $exists: false } },
          { acquisition: null },
          { 'acquisition.sourceCategory': { $exists: false } },
          { 'acquisition.sourceCategory': null },
          { 'acquisition.sourceCategory': '' },
        ])
      );
    });
  });
});
