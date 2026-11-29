import {
  percentDelta,
  resolveAdminPeriod,
  periodKeyFromDays,
} from '@/lib/adminPeriod';

describe('adminPeriod', () => {
  it('resolves rolling last_30d with equal prior window', () => {
    const now = new Date('2026-03-15T12:00:00.000Z');
    const w = resolveAdminPeriod('last_30d', now);
    expect(w.to.toISOString()).toBe(now.toISOString());
    expect(w.from.getTime()).toBe(now.getTime() - 30 * 24 * 60 * 60 * 1000);
    expect(w.priorTo.getTime()).toBe(w.from.getTime());
    expect(w.priorFrom.getTime()).toBe(w.from.getTime() - 30 * 24 * 60 * 60 * 1000);
  });

  it('resolves this_month and previous_month in UTC', () => {
    const now = new Date('2026-03-15T12:00:00.000Z');
    const thisMonth = resolveAdminPeriod('this_month', now);
    expect(thisMonth.from.toISOString()).toBe('2026-03-01T00:00:00.000Z');
    expect(thisMonth.to.toISOString()).toBe(now.toISOString());
    expect(thisMonth.priorFrom.toISOString()).toBe('2026-02-01T00:00:00.000Z');
    expect(thisMonth.priorTo.toISOString()).toBe('2026-03-01T00:00:00.000Z');

    const prev = resolveAdminPeriod('previous_month', now);
    expect(prev.from.toISOString()).toBe('2026-02-01T00:00:00.000Z');
    expect(prev.to.toISOString()).toBe('2026-03-01T00:00:00.000Z');
    expect(prev.priorFrom.toISOString()).toBe('2026-01-01T00:00:00.000Z');
    expect(prev.priorTo.toISOString()).toBe('2026-02-01T00:00:00.000Z');
  });

  it('handles UTC month boundaries at year start and mid-month edges', () => {
    const jan1 = new Date('2026-01-01T00:00:00.000Z');
    const thisMonth = resolveAdminPeriod('this_month', jan1);
    expect(thisMonth.from.toISOString()).toBe('2026-01-01T00:00:00.000Z');
    expect(thisMonth.to.toISOString()).toBe(jan1.toISOString());
    expect(thisMonth.priorFrom.toISOString()).toBe('2025-12-01T00:00:00.000Z');
    expect(thisMonth.priorTo.toISOString()).toBe('2026-01-01T00:00:00.000Z');

    const prev = resolveAdminPeriod('previous_month', jan1);
    expect(prev.from.toISOString()).toBe('2025-12-01T00:00:00.000Z');
    expect(prev.to.toISOString()).toBe('2026-01-01T00:00:00.000Z');
    expect(prev.priorFrom.toISOString()).toBe('2025-11-01T00:00:00.000Z');
    expect(prev.priorTo.toISOString()).toBe('2025-12-01T00:00:00.000Z');

    // Half-open: end of Feb is exclusive of March 1
    const mar1 = new Date('2026-03-01T00:00:00.000Z');
    const febWindow = resolveAdminPeriod('previous_month', mar1);
    expect(febWindow.from.toISOString()).toBe('2026-02-01T00:00:00.000Z');
    expect(febWindow.to.toISOString()).toBe('2026-03-01T00:00:00.000Z');
  });

  it('maps legacy days to period keys', () => {
    expect(periodKeyFromDays(7)).toBe('last_7d');
    expect(periodKeyFromDays(30)).toBe('last_30d');
    expect(periodKeyFromDays(90)).toBe('last_90d');
    expect(periodKeyFromDays(14)).toBeNull();
  });

  it('returns null percentDelta when prior is zero and current is positive', () => {
    expect(percentDelta(5, 0)).toBeNull();
    expect(percentDelta(0, 0)).toBe(0);
    expect(percentDelta(12, 10)).toBe(20);
  });
});
