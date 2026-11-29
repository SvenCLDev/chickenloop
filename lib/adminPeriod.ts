/**
 * Admin analytics period boundaries.
 *
 * All boundaries use UTC. Intervals are half-open: [from, to).
 */

export const ADMIN_PERIOD_KEYS = [
  'last_7d',
  'last_30d',
  'last_90d',
  'this_month',
  'previous_month',
] as const;

export type AdminPeriodKey = (typeof ADMIN_PERIOD_KEYS)[number];

export interface AdminPeriodWindow {
  key: AdminPeriodKey;
  from: Date;
  to: Date;
  priorFrom: Date;
  priorTo: Date;
}

const MS_PER_DAY = 24 * 60 * 60 * 1000;

function startOfUtcMonth(d: Date): Date {
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1));
}

function addUtcMonths(d: Date, months: number): Date {
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + months, 1));
}

/**
 * Resolve a reporting period and its immediately preceding equivalent window.
 *
 * - last_Nd: rolling wall-clock window ending at `now`, prior = previous N days
 * - this_month: [UTC month start, now); prior = full previous calendar month
 * - previous_month: [prev month start, this month start); prior = month before that
 */
export function resolveAdminPeriod(
  key: AdminPeriodKey,
  now: Date = new Date()
): AdminPeriodWindow {
  if (key === 'last_7d' || key === 'last_30d' || key === 'last_90d') {
    const days = key === 'last_7d' ? 7 : key === 'last_30d' ? 30 : 90;
    const to = new Date(now.getTime());
    const from = new Date(to.getTime() - days * MS_PER_DAY);
    const priorTo = new Date(from.getTime());
    const priorFrom = new Date(from.getTime() - days * MS_PER_DAY);
    return { key, from, to, priorFrom, priorTo };
  }

  const thisMonthStart = startOfUtcMonth(now);
  const prevMonthStart = addUtcMonths(thisMonthStart, -1);
  const prevPrevMonthStart = addUtcMonths(thisMonthStart, -2);

  if (key === 'this_month') {
    return {
      key,
      from: thisMonthStart,
      to: new Date(now.getTime()),
      priorFrom: prevMonthStart,
      priorTo: thisMonthStart,
    };
  }

  // previous_month
  return {
    key,
    from: prevMonthStart,
    to: thisMonthStart,
    priorFrom: prevPrevMonthStart,
    priorTo: prevMonthStart,
  };
}

export function isAdminPeriodKey(value: unknown): value is AdminPeriodKey {
  return (
    typeof value === 'string' &&
    (ADMIN_PERIOD_KEYS as readonly string[]).includes(value)
  );
}

/** Map legacy days=7|30|90 query params to period keys. */
export function periodKeyFromDays(days: number): AdminPeriodKey | null {
  if (days === 7) return 'last_7d';
  if (days === 30) return 'last_30d';
  if (days === 90) return 'last_90d';
  return null;
}

export function percentDelta(current: number, previous: number): number | null {
  if (previous === 0) return current === 0 ? 0 : null;
  return Math.round(((current - previous) / previous) * 1000) / 10;
}
