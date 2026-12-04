/**
 * Phase 3B.1 — shared listing expiry integration (mocked; no live MongoDB).
 * Verifies query construction for buildBaseQuery and flag-gated composition helpers.
 */

import { buildBaseQuery } from '@/lib/jobs';
import {
  JOB_EXPIRY_ENFORCE_ENV,
  andWithEnforcedPubliclyActiveJobFilter,
  buildPubliclyActiveJobFilter,
  getEnforcedPubliclyActiveJobFilter,
} from '@/lib/jobs/jobValidity';

describe('Phase 3B.1 shared job listing expiry filter', () => {
  const now = new Date('2026-06-15T12:00:00.000Z');
  const originalFlag = process.env[JOB_EXPIRY_ENFORCE_ENV];

  afterEach(() => {
    if (originalFlag === undefined) {
      delete process.env[JOB_EXPIRY_ENFORCE_ENV];
    } else {
      process.env[JOB_EXPIRY_ENFORCE_ENV] = originalFlag;
    }
  });

  describe('enforcement disabled', () => {
    beforeEach(() => {
      delete process.env[JOB_EXPIRY_ENFORCE_ENV];
    });

    it('buildBaseQuery keeps published $ne false and adds no validity clauses', () => {
      expect(buildBaseQuery(undefined, { now })).toEqual({
        published: { $ne: false },
      });
      const withKeyword = buildBaseQuery({ keyword: 'kite' }, { now });
      expect(withKeyword).toEqual({
        $and: [
          { published: { $ne: false } },
          {
            $or: [
              { title: expect.any(RegExp) },
              { description: expect.any(RegExp) },
              { company: expect.any(RegExp) },
            ],
          },
        ],
      });
      const serialized = JSON.stringify(withKeyword);
      expect(serialized).not.toContain('validThrough');
      expect(serialized).not.toContain('closesAt');
    });

    it('getEnforcedPubliclyActiveJobFilter returns null', () => {
      expect(getEnforcedPubliclyActiveJobFilter(now)).toBeNull();
    });

    it('andWithEnforcedPubliclyActiveJobFilter returns the same query object', () => {
      const query = { published: { $ne: false }, country: 'PT' };
      expect(andWithEnforcedPubliclyActiveJobFilter(query, now)).toBe(query);
    });
  });

  describe('enforcement enabled (grandfather)', () => {
    beforeEach(() => {
      process.env[JOB_EXPIRY_ENFORCE_ENV] = 'true';
    });

    it('buildBaseQuery requires published:true and grandfather date clauses', () => {
      const expectedActive = buildPubliclyActiveJobFilter(now, {
        legacyMode: 'grandfather',
      });
      expect(buildBaseQuery(undefined, { now })).toEqual(expectedActive);
    });

    it('buildBaseQuery composes filters without losing keyword/location $or', () => {
      const query = buildBaseQuery(
        { keyword: 'instructor', country: 'PT', activity: 'kitesurfing' },
        { now },
      );
      expect(query.$and).toEqual(
        expect.arrayContaining([
          { published: true },
          {
            $or: [{ validThrough: null }, { validThrough: { $gt: now } }],
          },
          {
            $or: [{ closesAt: null }, { closesAt: { $gt: now } }],
          },
          {
            $or: [
              { title: expect.any(RegExp) },
              { description: expect.any(RegExp) },
              { company: expect.any(RegExp) },
            ],
          },
          { country: 'PT' },
          { sports: 'kitesurfing' },
        ]),
      );
    });

    it('exact boundary uses $gt (equal-to-now excluded)', () => {
      const query = buildBaseQuery(undefined, { now });
      const and = query.$and as Record<string, unknown>[];
      const vt = and.find(
        (c) => c.$or && JSON.stringify(c).includes('validThrough'),
      ) as { $or: unknown[] };
      expect(vt.$or).toContainEqual({ validThrough: { $gt: now } });
      expect(JSON.stringify(query)).not.toContain('$gte');
    });

    it('andWithEnforcedPubliclyActiveJobFilter wraps existing predicates in outer $and', () => {
      const query = {
        published: { $ne: false },
        $or: [{ title: /kite/i }],
      };
      const composed = andWithEnforcedPubliclyActiveJobFilter(query, now);
      expect(composed).toEqual({
        $and: [
          buildPubliclyActiveJobFilter(now, { legacyMode: 'grandfather' }),
          query,
        ],
      });
      expect(composed).not.toBe(query);
    });

    it('documents eligibility semantics encoded by the shared filter (structure)', () => {
      // These structural assertions document what Mongo will receive when enforce is on.
      // They do not execute against a live MongoDB.
      const filter = buildBaseQuery(undefined, { now });
      const and = filter.$and as Record<string, unknown>[];
      expect(and[0]).toEqual({ published: true });
      // past validThrough / past closesAt / boundary → excluded by $gt
      // missing validThrough → allowed via { validThrough: null }
      expect(and[1]).toEqual({
        $or: [{ validThrough: null }, { validThrough: { $gt: now } }],
      });
      expect(and[2]).toEqual({
        $or: [{ closesAt: null }, { closesAt: { $gt: now } }],
      });
    });
  });

  describe('flag parsing edge for listing gate', () => {
    it('"false" does not enable enforcement in buildBaseQuery', () => {
      process.env[JOB_EXPIRY_ENFORCE_ENV] = 'false';
      expect(buildBaseQuery(undefined, { now })).toEqual({
        published: { $ne: false },
      });
    });
  });
});
