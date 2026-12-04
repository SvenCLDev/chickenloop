import {
  JOB_EXPIRY_ENFORCE_ENV,
  addDaysUtc,
  buildPublishedJobFilter,
  buildPubliclyActiveJobFilter,
  classifyEligibilityDate,
  dateAbsentOrAfterOrClauses,
  isJobExpiryEnforcementEnabled,
  isJobPubliclyActive,
  isJobPublishedForPublic,
} from '@/lib/jobs/jobValidity';

describe('Phase 3A publicly active eligibility', () => {
  const now = new Date('2026-06-15T12:00:00.000Z');
  const future = addDaysUtc(now, 30);
  const past = addDaysUtc(now, -1);
  const invalidDate = 'not-a-date';

  describe('isJobPublishedForPublic / buildPublishedJobFilter', () => {
    it('requires published === true (false / null / missing rejected)', () => {
      expect(isJobPublishedForPublic({ published: true })).toBe(true);
      expect(isJobPublishedForPublic({ published: false })).toBe(false);
      expect(isJobPublishedForPublic({ published: null })).toBe(false);
      expect(isJobPublishedForPublic({})).toBe(false);
      expect(buildPublishedJobFilter()).toEqual({ published: true });
    });
  });

  describe('classifyEligibilityDate', () => {
    it('distinguishes absent, invalid, and valid', () => {
      expect(classifyEligibilityDate(undefined).kind).toBe('absent');
      expect(classifyEligibilityDate(null).kind).toBe('absent');
      expect(classifyEligibilityDate('').kind).toBe('absent');
      expect(classifyEligibilityDate(invalidDate).kind).toBe('invalid');
      expect(classifyEligibilityDate(new Date('invalid')).kind).toBe('invalid');
      expect(classifyEligibilityDate(future)).toEqual({ kind: 'valid', date: future });
    });
  });

  describe('isJobPubliclyActive', () => {
    it('1. published job with future validThrough → active', () => {
      expect(
        isJobPubliclyActive(
          { published: true, validThrough: future, closesAt: null },
          now,
          { legacyMode: 'grandfather' },
        ),
      ).toBe(true);
    });

    it('2. unpublished job with future dates → inactive', () => {
      expect(
        isJobPubliclyActive(
          { published: false, validThrough: future, closesAt: future },
          now,
        ),
      ).toBe(false);
    });

    it('3. validThrough in the past → inactive', () => {
      expect(
        isJobPubliclyActive({ published: true, validThrough: past }, now),
      ).toBe(false);
    });

    it('4. validThrough exactly equal to now → inactive', () => {
      expect(
        isJobPubliclyActive({ published: true, validThrough: now }, now),
      ).toBe(false);
    });

    it('5. past closesAt with future validThrough → inactive', () => {
      expect(
        isJobPubliclyActive(
          { published: true, validThrough: future, closesAt: past },
          now,
        ),
      ).toBe(false);
    });

    it('6. closesAt exactly equal to now → inactive', () => {
      expect(
        isJobPubliclyActive(
          { published: true, validThrough: future, closesAt: now },
          now,
        ),
      ).toBe(false);
    });

    it('7. future closesAt with missing validThrough, grandfather → active', () => {
      expect(
        isJobPubliclyActive(
          { published: true, validThrough: null, closesAt: future },
          now,
          { legacyMode: 'grandfather' },
        ),
      ).toBe(true);
    });

    it('8. missing/null validThrough, grandfather → active when published and closesAt ok', () => {
      expect(
        isJobPubliclyActive(
          { published: true, validThrough: null, closesAt: null },
          now,
          { legacyMode: 'grandfather' },
        ),
      ).toBe(true);
      expect(
        isJobPubliclyActive({ published: true }, now, { legacyMode: 'grandfather' }),
      ).toBe(true);
    });

    it('9. missing/null validThrough, strict → inactive', () => {
      expect(
        isJobPubliclyActive(
          { published: true, validThrough: null, closesAt: future },
          now,
          { legacyMode: 'strict' },
        ),
      ).toBe(false);
      expect(
        isJobPubliclyActive({ published: true }, now, { legacyMode: 'strict' }),
      ).toBe(false);
    });

    it('10. missing datePosted, grandfather → unaffected (still active)', () => {
      expect(
        isJobPubliclyActive(
          {
            published: true,
            validThrough: future,
            closesAt: null,
            datePosted: null,
          },
          now,
          { legacyMode: 'grandfather' },
        ),
      ).toBe(true);
      expect(
        isJobPubliclyActive(
          { published: true, datePosted: undefined },
          now,
          { legacyMode: 'grandfather' },
        ),
      ).toBe(true);
    });

    it('11. missing datePosted, strict → still governed by validThrough', () => {
      expect(
        isJobPubliclyActive(
          { published: true, validThrough: future, datePosted: null },
          now,
          { legacyMode: 'strict' },
        ),
      ).toBe(true);
      expect(
        isJobPubliclyActive(
          { published: true, validThrough: null, datePosted: null },
          now,
          { legacyMode: 'strict' },
        ),
      ).toBe(false);
    });

    it('12a. invalid validThrough rejected in grandfather mode', () => {
      expect(
        isJobPubliclyActive(
          { published: true, validThrough: invalidDate },
          now,
          { legacyMode: 'grandfather' },
        ),
      ).toBe(false);
    });

    it('12b. invalid validThrough rejected in strict mode', () => {
      expect(
        isJobPubliclyActive(
          { published: true, validThrough: invalidDate, closesAt: future },
          now,
          { legacyMode: 'strict' },
        ),
      ).toBe(false);
    });

    it('12c. invalid closesAt rejected in both modes', () => {
      expect(
        isJobPubliclyActive(
          { published: true, validThrough: future, closesAt: invalidDate },
          now,
          { legacyMode: 'grandfather' },
        ),
      ).toBe(false);
      expect(
        isJobPubliclyActive(
          { published: true, validThrough: future, closesAt: invalidDate },
          now,
          { legacyMode: 'strict' },
        ),
      ).toBe(false);
    });

    it('13. does not mutate the input job object', () => {
      const job = {
        published: true,
        validThrough: future,
        closesAt: null as Date | null,
        datePosted: null as Date | null,
      };
      const snapshot = JSON.stringify(job);
      isJobPubliclyActive(job, now, { legacyMode: 'strict' });
      expect(JSON.stringify(job)).toBe(snapshot);
    });

    it('defaults legacyMode to grandfather', () => {
      expect(isJobPubliclyActive({ published: true, validThrough: null }, now)).toBe(
        true,
      );
    });

    it('strict requires future validThrough and allows future closesAt', () => {
      expect(
        isJobPubliclyActive(
          { published: true, validThrough: future, closesAt: future },
          now,
          { legacyMode: 'strict' },
        ),
      ).toBe(true);
      expect(
        isJobPubliclyActive(
          { published: true, validThrough: future, closesAt: past },
          now,
          { legacyMode: 'strict' },
        ),
      ).toBe(false);
      expect(
        isJobPubliclyActive(
          { published: true, validThrough: now, closesAt: null },
          now,
          { legacyMode: 'strict' },
        ),
      ).toBe(false);
    });

    it('published false / null / missing are all rejected', () => {
      expect(
        isJobPubliclyActive({ published: false, validThrough: future }, now),
      ).toBe(false);
      expect(
        isJobPubliclyActive({ published: null, validThrough: future }, now),
      ).toBe(false);
      expect(isJobPubliclyActive({ validThrough: future }, now)).toBe(false);
    });

    it('published true accepted when validity dates pass', () => {
      expect(
        isJobPubliclyActive(
          { published: true, validThrough: future, closesAt: null },
          now,
        ),
      ).toBe(true);
    });
  });

  describe('buildPubliclyActiveJobFilter', () => {
    it('returns a fresh object each call', () => {
      const a = buildPubliclyActiveJobFilter(now, { legacyMode: 'grandfather' });
      const b = buildPubliclyActiveJobFilter(now, { legacyMode: 'grandfather' });
      expect(a).toEqual(b);
      expect(a).not.toBe(b);
      (a.$and as unknown[]).push({ extra: 1 });
      expect(b.$and).toHaveLength(3);
    });

    it('requires published: true in Mongo filter', () => {
      const and = buildPubliclyActiveJobFilter(now).$and as Record<string, unknown>[];
      expect(and[0]).toEqual({ published: true });
    });

    it('grandfather: published true + absent/null-or-future validThrough + absent/null-or-future closesAt', () => {
      expect(buildPubliclyActiveJobFilter(now, { legacyMode: 'grandfather' })).toEqual({
        $and: [
          { published: true },
          {
            $or: [{ validThrough: null }, { validThrough: { $gt: now } }],
          },
          {
            $or: [{ closesAt: null }, { closesAt: { $gt: now } }],
          },
        ],
      });
    });

    it('strict: published true + required future validThrough + absent/null-or-future closesAt', () => {
      expect(buildPubliclyActiveJobFilter(now, { legacyMode: 'strict' })).toEqual({
        $and: [
          { published: true },
          { validThrough: { $gt: now } },
          {
            $or: [{ closesAt: null }, { closesAt: { $gt: now } }],
          },
        ],
      });
    });

    it('defaults to grandfather mode', () => {
      const filter = buildPubliclyActiveJobFilter(now);
      const and = filter.$and as Record<string, unknown>[];
      expect(and[1]).toEqual({
        $or: [{ validThrough: null }, { validThrough: { $gt: now } }],
      });
    });

    it('uses strict $gt for boundary exclusion (exact now not included)', () => {
      const filter = buildPubliclyActiveJobFilter(now, { legacyMode: 'grandfather' });
      const and = filter.$and as Array<Record<string, unknown>>;
      const vtOr = and[1].$or as Array<Record<string, unknown>>;
      expect(vtOr[1]).toEqual({ validThrough: { $gt: now } });
      expect(vtOr[1]).not.toHaveProperty('validThrough.$gte');
    });

    it('dateAbsentOrAfterOrClauses matches confirm-style null-or-$gt pattern', () => {
      expect(dateAbsentOrAfterOrClauses('closesAt', now)).toEqual([
        { closesAt: null },
        { closesAt: { $gt: now } },
      ]);
    });

    it('is composable inside an outer $and with extra clauses', () => {
      const active = buildPubliclyActiveJobFilter(now, { legacyMode: 'grandfather' });
      const composed = {
        $and: [active, { country: 'PT' }, { occupationalAreas: 'instructor' }],
      };
      expect(composed.$and[0]).toEqual(active);
      expect(composed.$and).toHaveLength(3);
    });
  });

  /**
   * Truth-table for supported date-value categories (absent / valid future / valid past /
   * boundary). Invalid strings are an in-memory fail-closed concern — BSON Date fields do
   * not store unparseable values, so the Mongo filter encodes absent/null vs $gt only.
   * These tests do NOT run against a live MongoDB.
   */
  describe('in-memory ↔ filter-shape truth table (structure only; not live Mongo)', () => {
    type Case = {
      name: string;
      job: {
        published?: boolean | null;
        validThrough?: Date | string | null;
        closesAt?: Date | string | null;
      };
      legacyMode: 'grandfather' | 'strict';
      expectedActive: boolean;
      /** When true, only assert in-memory (invalid not expressible as BSON Date filter). */
      inMemoryOnly?: boolean;
    };

    const cases: Case[] = [
      {
        name: 'published + future vt',
        job: { published: true, validThrough: future },
        legacyMode: 'grandfather',
        expectedActive: true,
      },
      {
        name: 'unpublished',
        job: { published: false, validThrough: future },
        legacyMode: 'grandfather',
        expectedActive: false,
      },
      {
        name: 'published null',
        job: { published: null, validThrough: future },
        legacyMode: 'grandfather',
        expectedActive: false,
      },
      {
        name: 'published missing',
        job: { validThrough: future },
        legacyMode: 'grandfather',
        expectedActive: false,
      },
      {
        name: 'past vt grandfather',
        job: { published: true, validThrough: past },
        legacyMode: 'grandfather',
        expectedActive: false,
      },
      {
        name: 'missing vt grandfather',
        job: { published: true, validThrough: null },
        legacyMode: 'grandfather',
        expectedActive: true,
      },
      {
        name: 'absent vt grandfather',
        job: { published: true },
        legacyMode: 'grandfather',
        expectedActive: true,
      },
      {
        name: 'missing vt strict',
        job: { published: true, validThrough: null },
        legacyMode: 'strict',
        expectedActive: false,
      },
      {
        name: 'past closesAt',
        job: { published: true, validThrough: future, closesAt: past },
        legacyMode: 'grandfather',
        expectedActive: false,
      },
      {
        name: 'boundary vt === now',
        job: { published: true, validThrough: now },
        legacyMode: 'grandfather',
        expectedActive: false,
      },
      {
        name: 'invalid vt grandfather (in-memory only)',
        job: { published: true, validThrough: invalidDate },
        legacyMode: 'grandfather',
        expectedActive: false,
        inMemoryOnly: true,
      },
      {
        name: 'invalid closesAt (in-memory only)',
        job: { published: true, validThrough: future, closesAt: invalidDate },
        legacyMode: 'grandfather',
        expectedActive: false,
        inMemoryOnly: true,
      },
    ];

    it.each(cases)('$name', ({ job, legacyMode, expectedActive, inMemoryOnly }) => {
      expect(isJobPubliclyActive(job, now, { legacyMode })).toBe(expectedActive);

      if (inMemoryOnly) return;

      const filter = buildPubliclyActiveJobFilter(now, { legacyMode });
      const and = filter.$and as Record<string, unknown>[];
      expect(and[0]).toEqual({ published: true });

      if (legacyMode === 'strict') {
        expect(and[1]).toEqual({ validThrough: { $gt: now } });
      } else {
        expect(and[1]).toEqual({
          $or: [{ validThrough: null }, { validThrough: { $gt: now } }],
        });
      }
      expect(and[2]).toEqual({
        $or: [{ closesAt: null }, { closesAt: { $gt: now } }],
      });
    });
  });

  describe('isJobExpiryEnforcementEnabled', () => {
    const original = process.env[JOB_EXPIRY_ENFORCE_ENV];

    afterEach(() => {
      if (original === undefined) {
        delete process.env[JOB_EXPIRY_ENFORCE_ENV];
      } else {
        process.env[JOB_EXPIRY_ENFORCE_ENV] = original;
      }
    });

    it('unset → disabled', () => {
      expect(isJobExpiryEnforcementEnabled({})).toBe(false);
    });

    it('"false" → disabled', () => {
      expect(isJobExpiryEnforcementEnabled({ [JOB_EXPIRY_ENFORCE_ENV]: 'false' })).toBe(
        false,
      );
    });

    it('"true" → enabled', () => {
      expect(isJobExpiryEnforcementEnabled({ [JOB_EXPIRY_ENFORCE_ENV]: 'true' })).toBe(
        true,
      );
    });

    it('empty string → disabled', () => {
      expect(isJobExpiryEnforcementEnabled({ [JOB_EXPIRY_ENFORCE_ENV]: '' })).toBe(false);
    });

    it('invalid values → disabled', () => {
      expect(isJobExpiryEnforcementEnabled({ [JOB_EXPIRY_ENFORCE_ENV]: '1' })).toBe(false);
      expect(isJobExpiryEnforcementEnabled({ [JOB_EXPIRY_ENFORCE_ENV]: 'yes' })).toBe(
        false,
      );
      expect(isJobExpiryEnforcementEnabled({ [JOB_EXPIRY_ENFORCE_ENV]: 'on' })).toBe(
        false,
      );
    });

    it('case-insensitive "TRUE" / " True " → enabled', () => {
      expect(isJobExpiryEnforcementEnabled({ [JOB_EXPIRY_ENFORCE_ENV]: 'TRUE' })).toBe(
        true,
      );
      expect(isJobExpiryEnforcementEnabled({ [JOB_EXPIRY_ENFORCE_ENV]: ' True ' })).toBe(
        true,
      );
    });
  });
});
