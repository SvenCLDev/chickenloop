import { resolveAdminPeriod } from '@/lib/adminPeriod';
import { daysAliasForPeriodKey } from '@/lib/talentUsageStats';

describe('talent usage period metadata', () => {
  it('does not expose misleading days: 30 for calendar months', () => {
    expect(daysAliasForPeriodKey('this_month')).toBeNull();
    expect(daysAliasForPeriodKey('previous_month')).toBeNull();
    expect(daysAliasForPeriodKey('last_30d')).toBe(30);
    expect(daysAliasForPeriodKey('last_7d')).toBe(7);
    expect(daysAliasForPeriodKey('last_90d')).toBe(90);
  });

  it('calendar-month windows match resolveAdminPeriod UTC boundaries', () => {
    const now = new Date('2026-04-10T08:00:00.000Z');
    const thisMonth = resolveAdminPeriod('this_month', now);
    expect(thisMonth.from.toISOString()).toBe('2026-04-01T00:00:00.000Z');
    expect(daysAliasForPeriodKey(thisMonth.key)).toBeNull();

    const prev = resolveAdminPeriod('previous_month', now);
    expect(prev.from.toISOString()).toBe('2026-03-01T00:00:00.000Z');
    expect(prev.to.toISOString()).toBe('2026-04-01T00:00:00.000Z');
    expect(daysAliasForPeriodKey(prev.key)).toBeNull();
  });
});
