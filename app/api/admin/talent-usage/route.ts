import { NextRequest, NextResponse } from 'next/server';
import { requireRole } from '@/lib/auth';
import {
  getTalentUsageStats,
  type TalentUsagePeriodDays,
} from '@/lib/talentUsageStats';
import {
  isAdminPeriodKey,
  periodKeyFromDays,
  type AdminPeriodKey,
} from '@/lib/adminPeriod';

/**
 * GET /api/admin/talent-usage?period=last_30d&includeAdmin=1
 * Also accepts legacy ?days=7|30|90
 */
export async function GET(request: NextRequest) {
  try {
    await requireRole(request, ['admin']);

    const { searchParams } = new URL(request.url);
    const periodParam = searchParams.get('period');
    const daysRaw = Number(searchParams.get('days') || 0);

    let period: AdminPeriodKey = 'last_30d';
    if (periodParam && isAdminPeriodKey(periodParam)) {
      period = periodParam;
    } else if (daysRaw) {
      period = periodKeyFromDays(daysRaw) ?? 'last_30d';
    }

    const includeAdmin =
      searchParams.get('includeAdmin') === '1' ||
      searchParams.get('includeAdmin') === 'true';

    const stats = await getTalentUsageStats({
      period,
      days: ([7, 30, 90].includes(daysRaw)
        ? daysRaw
        : undefined) as TalentUsagePeriodDays | undefined,
      includeAdmin,
    });

    return NextResponse.json(stats, { status: 200 });
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : 'Unknown error';
    if (message === 'Unauthorized') {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }
    if (message === 'PASSWORD_RESET_REQUIRED') {
      return NextResponse.json({ error: 'PASSWORD_RESET_REQUIRED' }, { status: 403 });
    }
    if (message === 'Forbidden') {
      return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
    }
    console.error('[admin/talent-usage]', error);
    return NextResponse.json(
      { error: message || 'Internal server error' },
      { status: 500 }
    );
  }
}
