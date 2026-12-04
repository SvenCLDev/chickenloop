import {
  CLOSING_DATE_PASSED_CODE,
  CLOSING_DATE_PASSED_MESSAGE,
  JOB_VALIDITY_DAYS,
  REQUIRES_CONFIRMATION_CODE,
  REQUIRES_CONFIRMATION_MESSAGE,
  addDaysUtc,
  buildConfirmationUpdate,
  buildPublishStatePatch,
  calculateValidityEnd,
  canConfirmJob,
  closesAtConfirmableOrClauses,
  getEffectiveExpiry,
  hasClosingDatePassed,
  hasRemainingValidity,
  isValidityExpired,
  parseOptionalDate,
} from '@/lib/jobs/jobValidity';

describe('jobValidity', () => {
  const t0 = new Date('2026-01-15T12:00:00.000Z');

  describe('calculateValidityEnd / addDaysUtc', () => {
    it('adds exactly 90 days in UTC', () => {
      const end = calculateValidityEnd(t0);
      expect(end.toISOString()).toBe('2026-04-15T12:00:00.000Z');
      expect(addDaysUtc(t0, JOB_VALIDITY_DAYS).getTime()).toBe(end.getTime());
    });
  });

  describe('getEffectiveExpiry', () => {
    it('uses validThrough when closesAt is absent', () => {
      const vt = calculateValidityEnd(t0);
      expect(getEffectiveExpiry({ validThrough: vt, closesAt: null })?.toISOString()).toBe(
        vt.toISOString(),
      );
    });

    it('uses earlier closesAt when it precedes validThrough', () => {
      const vt = calculateValidityEnd(t0);
      const closesAt = addDaysUtc(t0, 30);
      expect(getEffectiveExpiry({ validThrough: vt, closesAt })?.toISOString()).toBe(
        closesAt.toISOString(),
      );
    });

    it('uses validThrough when it is earlier than closesAt', () => {
      const vt = addDaysUtc(t0, 20);
      const closesAt = addDaysUtc(t0, 40);
      expect(getEffectiveExpiry({ validThrough: vt, closesAt })?.toISOString()).toBe(
        vt.toISOString(),
      );
    });

    it('returns null when both missing (legacy)', () => {
      expect(getEffectiveExpiry({ validThrough: null, closesAt: null })).toBeNull();
    });
  });

  describe('isValidityExpired / hasRemainingValidity', () => {
    it('does not treat missing validThrough as expired', () => {
      expect(isValidityExpired({ validThrough: null }, t0)).toBe(false);
      expect(hasRemainingValidity({ validThrough: null }, t0)).toBe(false);
    });

    it('detects past validThrough', () => {
      const past = addDaysUtc(t0, -1);
      expect(isValidityExpired({ validThrough: past }, t0)).toBe(true);
    });

    it('respects earlier closesAt for expiry', () => {
      const vt = addDaysUtc(t0, 90);
      const closesAt = addDaysUtc(t0, -1);
      expect(isValidityExpired({ validThrough: vt, closesAt }, t0)).toBe(true);
    });
  });

  describe('canConfirmJob / hasClosingDatePassed', () => {
    it('allows jobs with no closing date', () => {
      expect(canConfirmJob({ closesAt: null }, t0)).toEqual({ ok: true });
      expect(canConfirmJob({}, t0)).toEqual({ ok: true });
      expect(hasClosingDatePassed(null, t0)).toBe(false);
    });

    it('allows jobs with a future closing date', () => {
      expect(canConfirmJob({ closesAt: addDaysUtc(t0, 1) }, t0)).toEqual({ ok: true });
    });

    it('rejects when closesAt equals confirmation time', () => {
      expect(canConfirmJob({ closesAt: t0 }, t0)).toEqual({
        ok: false,
        reason: 'closing_date_passed',
      });
      expect(hasClosingDatePassed(t0, t0)).toBe(true);
    });

    it('rejects when closesAt is earlier than confirmation time', () => {
      expect(canConfirmJob({ closesAt: addDaysUtc(t0, -1) }, t0)).toEqual({
        ok: false,
        reason: 'closing_date_passed',
      });
    });

    it('returns not_found for missing job', () => {
      expect(canConfirmJob(null, t0)).toEqual({ ok: false, reason: 'not_found' });
    });
  });

  describe('closesAtConfirmableOrClauses', () => {
    it('requires null closesAt or strictly greater than confirmation time', () => {
      expect(closesAtConfirmableOrClauses(t0)).toEqual([
        { closesAt: null },
        { closesAt: { $gt: t0 } },
      ]);
    });
  });

  describe('buildConfirmationUpdate', () => {
    it('sets validThrough to confirmation + 90 days and clears expiredAt', () => {
      const confirmedAt = new Date('2026-06-01T10:00:00.000Z');
      const update = buildConfirmationUpdate({
        confirmedAt,
        confirmedBy: '507f1f77bcf86cd799439011',
        closesAt: addDaysUtc(confirmedAt, 120),
      });
      expect(update.validThrough.toISOString()).toBe(
        calculateValidityEnd(confirmedAt).toISOString(),
      );
      expect(update.lastConfirmedAt).toEqual(confirmedAt);
      expect(update.lastConfirmedBy).toBe('507f1f77bcf86cd799439011');
      expect(update.expiredAt).toBeNull();
      expect(update.published).toBe(true);
      expect(update.status).toBe('published');
    });

    it('does not include closesAt in the update payload', () => {
      const confirmedAt = t0;
      const closesAt = addDaysUtc(t0, 10);
      const update = buildConfirmationUpdate({ confirmedAt, closesAt });
      expect(update).not.toHaveProperty('closesAt');
      expect(update).not.toHaveProperty('datePosted');
      // effective expiry still prefers closesAt
      expect(
        getEffectiveExpiry({
          validThrough: update.validThrough,
          closesAt,
        })?.toISOString(),
      ).toBe(closesAt.toISOString());
    });
  });

  describe('buildPublishStatePatch', () => {
    it('first publication sets datePosted, validThrough, status published', () => {
      const result = buildPublishStatePatch({
        wasPublished: false,
        wantPublished: true,
        datePosted: null,
        validThrough: null,
        now: t0,
      });
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.patch.published).toBe(true);
      expect(result.patch.status).toBe('published');
      expect(result.patch.datePosted).toEqual(t0);
      expect(result.patch.validThrough).toEqual(calculateValidityEnd(t0));
      expect(result.patch.expiredAt).toBeNull();
    });

    it('unpublish sets draft and does not clear validity fields', () => {
      const vt = calculateValidityEnd(t0);
      const result = buildPublishStatePatch({
        wasPublished: true,
        wantPublished: false,
        datePosted: t0,
        validThrough: vt,
      });
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.patch).toEqual({ published: false, status: 'draft' });
      expect(result.patch).not.toHaveProperty('datePosted');
      expect(result.patch).not.toHaveProperty('validThrough');
    });

    it('republish of expired validity (no passed closesAt) requires confirmation', () => {
      const result = buildPublishStatePatch({
        wasPublished: false,
        wantPublished: true,
        datePosted: t0,
        validThrough: addDaysUtc(t0, -1),
        closesAt: null,
        now: t0,
      });
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.code).toBe(REQUIRES_CONFIRMATION_CODE);
      expect(result.error).toBe(REQUIRES_CONFIRMATION_MESSAGE);
    });

    it('republish with passed closing date asks to update closesAt before confirm', () => {
      const result = buildPublishStatePatch({
        wasPublished: false,
        wantPublished: true,
        datePosted: t0,
        validThrough: addDaysUtc(t0, 40),
        closesAt: addDaysUtc(t0, -1),
        now: t0,
      });
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.code).toBe(CLOSING_DATE_PASSED_CODE);
      expect(result.error).toBe(CLOSING_DATE_PASSED_MESSAGE);
    });

    it('republish with remaining validity preserves expiry (no silent renew)', () => {
      const vt = addDaysUtc(t0, 40);
      const result = buildPublishStatePatch({
        wasPublished: false,
        wantPublished: true,
        datePosted: t0,
        validThrough: vt,
        now: t0,
      });
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.patch.published).toBe(true);
      expect(result.patch.status).toBe('published');
      expect(result.patch).not.toHaveProperty('validThrough');
      expect(result.patch).not.toHaveProperty('datePosted');
    });

    it('republish of legacy job without validThrough does not invent dates', () => {
      const result = buildPublishStatePatch({
        wasPublished: false,
        wantPublished: true,
        datePosted: t0,
        validThrough: null,
        now: t0,
      });
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.patch).not.toHaveProperty('validThrough');
      expect(result.patch.datePosted).toBeUndefined();
    });
  });

  describe('parseOptionalDate', () => {
    it('parses ISO strings and rejects garbage', () => {
      expect(parseOptionalDate('2026-01-15T12:00:00.000Z')?.toISOString()).toBe(
        '2026-01-15T12:00:00.000Z',
      );
      expect(parseOptionalDate('not-a-date')).toBeNull();
      expect(parseOptionalDate(null)).toBeNull();
    });
  });
});
