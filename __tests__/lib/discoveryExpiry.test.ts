/**
 * Phase 3B.2 — public discovery & statistics expiry integration (mocked / query-shape).
 * Does not execute against a live MongoDB.
 */

jest.mock('server-only', () => ({}));

import mongoose from 'mongoose';
import {
  JOB_EXPIRY_ENFORCE_ENV,
  andWithEnforcedPubliclyActiveJobFilter,
  buildPubliclyActiveJobFilter,
} from '@/lib/jobs/jobValidity';
import { buildJobMarketMatchFilter } from '@/lib/jobMarketStats';

describe('Phase 3B.2 discovery / stats expiry filters', () => {
  const now = new Date('2026-06-15T12:00:00.000Z');
  const originalFlag = process.env[JOB_EXPIRY_ENFORCE_ENV];
  const expectedActive = () =>
    buildPubliclyActiveJobFilter(now, { legacyMode: 'grandfather' });

  afterEach(() => {
    if (originalFlag === undefined) {
      delete process.env[JOB_EXPIRY_ENFORCE_ENV];
    } else {
      process.env[JOB_EXPIRY_ENFORCE_ENV] = originalFlag;
    }
  });

  describe('enforcement disabled — existing publication semantics', () => {
    beforeEach(() => {
      delete process.env[JOB_EXPIRY_ENFORCE_ENV];
    });

    it('category / map style filter remains published $ne false (same object)', () => {
      const base = { published: { $ne: false } };
      expect(andWithEnforcedPubliclyActiveJobFilter(base, now)).toBe(base);
      expect(base).toEqual({ published: { $ne: false } });
    });

    it('company job filter keeps companyId + published $ne false unchanged', () => {
      const companyOid = new mongoose.Types.ObjectId();
      const base = { companyId: companyOid, published: { $ne: false } };
      expect(andWithEnforcedPubliclyActiveJobFilter(base, now)).toBe(base);
    });

    it('job-market match filter stays published $ne false (+ optional filters)', () => {
      expect(buildJobMarketMatchFilter(undefined, now)).toEqual({
        published: { $ne: false },
      });
      expect(
        buildJobMarketMatchFilter(
          { country: 'pt', sport: 'kitesurfing', category: 'instructor' },
          now,
        ),
      ).toEqual({
        published: { $ne: false },
        country: 'PT',
        sports: 'kitesurfing',
        occupationalAreas: 'instructor',
      });
    });
  });

  describe('enforcement enabled — grandfather eligibility', () => {
    beforeEach(() => {
      process.env[JOB_EXPIRY_ENFORCE_ENV] = 'true';
    });

    it('category / map: wraps published filter with publicly-active $and', () => {
      const base = { published: { $ne: false } };
      expect(andWithEnforcedPubliclyActiveJobFilter(base, now)).toEqual({
        $and: [expectedActive(), base],
      });
      // Input not mutated
      expect(base).toEqual({ published: { $ne: false } });
    });

    it('company jobs: preserves companyId inside nested query', () => {
      const companyOid = new mongoose.Types.ObjectId();
      const base = { companyId: companyOid, published: { $ne: false } };
      const composed = andWithEnforcedPubliclyActiveJobFilter(base, now);
      expect(composed).toEqual({
        $and: [expectedActive(), base],
      });
      const nested = (composed as { $and: Record<string, unknown>[] }).$and[1];
      expect(nested.companyId).toBe(companyOid);
      expect(nested.published).toEqual({ $ne: false });
    });

    it('job-market: published true + date $or + existing geo/category filters', () => {
      const filter = buildJobMarketMatchFilter(
        { country: 'es', sport: 'kitesurfing', category: 'instructor' },
        now,
      );
      expect(filter).toEqual({
        $and: [
          expectedActive(),
          {
            published: { $ne: false },
            country: 'ES',
            sports: 'kitesurfing',
            occupationalAreas: 'instructor',
          },
        ],
      });
      const and = filter.$and as Record<string, unknown>[];
      expect(and[0]).toEqual(
        expect.objectContaining({
          $and: expect.arrayContaining([
            { published: true },
            {
              $or: [{ validThrough: null }, { validThrough: { $gt: now } }],
            },
            {
              $or: [{ closesAt: null }, { closesAt: { $gt: now } }],
            },
          ]),
        }),
      );
    });

    it('job-market countNewJobs-style composition keeps activity $or intact', () => {
      const base = buildJobMarketMatchFilter(undefined, now);
      const since = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);
      const activityOr = [
        { createdAt: { $gte: since } },
        { datePosted: { $gte: since } },
        { lastRecruiterEditAt: { $gte: since } },
      ];
      const match = {
        ...base,
        $or: activityOr,
      };
      // Top-level $and (eligibility wrap) + $or (activity window) coexist — Mongo ANDs them.
      expect(match.$and).toEqual(
        (base as { $and: unknown }).$and,
      );
      expect(match.$or).toEqual(activityOr);
      expect(JSON.stringify(match)).toContain('validThrough');
    });

    it('documents eligibility semantics encoded for discovery (structure only)', () => {
      const eligibility = expectedActive();
      const and = eligibility.$and as Record<string, unknown>[];
      expect(and[0]).toEqual({ published: true });
      expect(and[1]).toEqual({
        $or: [{ validThrough: null }, { validThrough: { $gt: now } }],
      });
      expect(and[2]).toEqual({
        $or: [{ closesAt: null }, { closesAt: { $gt: now } }],
      });
      // Boundary exclusion via $gt; missing validThrough allowed (grandfather)
      expect(JSON.stringify(eligibility)).not.toContain('$gte');
    });
  });

  describe('flag edge cases', () => {
    it('"false" does not enable discovery enforcement', () => {
      process.env[JOB_EXPIRY_ENFORCE_ENV] = 'false';
      const base = { published: { $ne: false } };
      expect(andWithEnforcedPubliclyActiveJobFilter(base, now)).toBe(base);
      expect(buildJobMarketMatchFilter({ country: 'PT' }, now)).toEqual({
        published: { $ne: false },
        country: 'PT',
      });
    });
  });
});
