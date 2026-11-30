import mongoose from 'mongoose';
import connectDB from '@/lib/db';
import TalentSearchAnalytics from '@/models/TalentSearchAnalytics';
import TalentSavedSearch from '@/models/TalentSavedSearch';
import TalentAlertEvent from '@/models/TalentAlertEvent';
import User from '@/models/User';
import { labelForFilterKey } from '@/lib/talentSearchAnalytics';
import {
  isAdminPeriodKey,
  percentDelta,
  periodKeyFromDays,
  resolveAdminPeriod,
  type AdminPeriodKey,
} from '@/lib/adminPeriod';

/** @deprecated Prefer AdminPeriodKey via getTalentUsageStats({ period }). */
export type TalentUsagePeriodDays = 7 | 30 | 90;

export interface TalentUsageSummary {
  uniqueRecruitersSearching: number;
  uniqueRecruitersViewing: number;
  uniqueProfilesViewed: number;
  totalSearches: number;
  totalSearchPages: number;
  totalProfileViews: number;
  avgSearchesPerActiveRecruiter: number;
  /** Unique searchers who also viewed / unique searchers. */
  searcherToViewerRate: number;
  /**
   * @deprecated Alias of searcherToViewerRate for older admin UI consumers.
   */
  searchToViewRate: number;
}

export interface TalentUsageDailyPoint {
  date: string;
  searches: number;
  uniqueRecruiters: number;
  profileViews: number;
}

export interface TalentUsageTopFilter {
  key: string;
  label: string;
  count: number;
}

export interface TalentUsageTopKeyword {
  keyword: string;
  count: number;
}

export interface TalentUsageTopRecruiter {
  recruiterId: string;
  name: string;
  email: string;
  searches: number;
  profileViews: number;
}

export interface TalentSavedSearchStats {
  totalSavedSearches: number;
  recruitersWithSavedSearch: number;
  activeSavedSearches: number;
}

/**
 * Alert event counts from durable TalentAlertEvent status fields.
 * "recordedAsSent" means status=sent (email send recorded), not inbox delivery.
 */
export interface TalentAlertStats {
  eventsInPeriod: number;
  recordedAsSent: number;
  pending: number;
  failed: number;
  includedInDigest: number;
  suppressed: number;
}

/**
 * Candidate contact activity (Phase 2).
 * Reveals/clicks/contacted are not delivery or call completion.
 */
export interface ContactEventFamilyStats {
  totalEvents: number;
  uniqueRecruiters: number;
  uniqueCandidates: number;
  uniqueRecruiterCandidatePairs: number;
}

export interface TalentContactActivityStats {
  emailReveals: ContactEventFamilyStats;
  phoneReveals: ContactEventFamilyStats;
  emailClicks: ContactEventFamilyStats;
  phoneClicks: ContactEventFamilyStats;
  candidateContacted: ContactEventFamilyStats;
  /** Unique recruiters who revealed email or phone. */
  uniqueRecruitersWhoRevealed: number;
  /** Unique CVs whose email or phone was revealed. */
  uniqueCandidatesRevealed: number;
  /**
   * Funnel: unique recruiters at each stage (absolute counts only — not conversion %).
   */
  funnelUniqueRecruiters: {
    searched: number;
    viewedProfiles: number;
    revealedContact: number;
    initiatedContactAction: number;
    confirmedContact: number;
  };
}

function startOfUtcDay(d: Date): Date {
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
}

function toDateKey(d: Date): string {
  return d.toISOString().slice(0, 10);
}

async function summarizePeriod(
  from: Date,
  to: Date,
  roles: string[]
): Promise<TalentUsageSummary> {
  const matchBase = {
    createdAt: { $gte: from, $lt: to },
    role: { $in: roles },
  };

  const [searchStats, pageStats, viewStats, searchers, viewers, uniqueProfiles] =
    await Promise.all([
      TalentSearchAnalytics.countDocuments({ ...matchBase, event: 'talent_search' }),
      TalentSearchAnalytics.countDocuments({
        ...matchBase,
        event: 'talent_search_page',
      }),
      TalentSearchAnalytics.countDocuments({
        ...matchBase,
        event: 'talent_profile_view',
      }),
      TalentSearchAnalytics.distinct('recruiterId', {
        ...matchBase,
        event: 'talent_search',
      }),
      TalentSearchAnalytics.distinct('recruiterId', {
        ...matchBase,
        event: 'talent_profile_view',
      }),
      TalentSearchAnalytics.distinct('candidateId', {
        ...matchBase,
        event: 'talent_profile_view',
        candidateId: { $ne: null },
      }),
    ]);

  const uniqueRecruitersSearching = searchers.length;
  const uniqueRecruitersViewing = viewers.length;
  const searcherToViewerRate = computeSearcherToViewerRate(searchers, viewers);

  return {
    uniqueRecruitersSearching,
    uniqueRecruitersViewing,
    uniqueProfilesViewed: uniqueProfiles.filter(Boolean).length,
    totalSearches: searchStats,
    totalSearchPages: pageStats,
    totalProfileViews: viewStats,
    avgSearchesPerActiveRecruiter:
      uniqueRecruitersSearching > 0
        ? Math.round((searchStats / uniqueRecruitersSearching) * 10) / 10
        : 0,
    searcherToViewerRate,
    searchToViewRate: searcherToViewerRate,
  };
}

/**
 * Unique searchers who also viewed / unique searchers (3 decimal places).
 * Exported for unit tests; used by summarizePeriod.
 */
export function computeSearcherToViewerRate(
  searcherIds: Array<string | { toString(): string }>,
  viewerIds: Array<string | { toString(): string }>
): number {
  const uniqueRecruitersSearching = searcherIds.length;
  if (uniqueRecruitersSearching === 0) return 0;
  const viewerSet = new Set(viewerIds.map((id) => String(id)));
  const searchersWithView = searcherIds.filter((id) =>
    viewerSet.has(String(id))
  ).length;
  return Math.round((searchersWithView / uniqueRecruitersSearching) * 1000) / 1000;
}

/** Pure mapper for TalentAlertEvent status tallies (testable without DB). */
export function summarizeAlertStatusCounts(counts: {
  eventsInPeriod: number;
  recordedAsSent: number;
  pending: number;
  failed: number;
  includedInDigest: number;
  suppressed: number;
}): TalentAlertStats {
  return {
    eventsInPeriod: counts.eventsInPeriod,
    recordedAsSent: counts.recordedAsSent,
    pending: counts.pending,
    failed: counts.failed,
    includedInDigest: counts.includedInDigest,
    suppressed: counts.suppressed,
  };
}

/** Pure mapper for saved-search rollup counts (testable without DB). */
export function summarizeSavedSearchCounts(counts: {
  totalSavedSearches: number;
  activeSavedSearches: number;
  recruitersWithSavedSearch: number;
}): TalentSavedSearchStats {
  return {
    totalSavedSearches: counts.totalSavedSearches,
    activeSavedSearches: counts.activeSavedSearches,
    recruitersWithSavedSearch: counts.recruitersWithSavedSearch,
  };
}

async function dailySeries(
  from: Date,
  to: Date,
  roles: string[]
): Promise<TalentUsageDailyPoint[]> {
  const rows = await TalentSearchAnalytics.aggregate<{
    _id: { day: string; event: string };
    count: number;
    recruiters: mongoose.Types.ObjectId[];
  }>([
    {
      $match: {
        createdAt: { $gte: from, $lt: to },
        role: { $in: roles },
        event: { $in: ['talent_search', 'talent_profile_view'] },
      },
    },
    {
      $group: {
        _id: {
          day: {
            $dateToString: {
              format: '%Y-%m-%d',
              date: '$createdAt',
              timezone: 'UTC',
            },
          },
          event: '$event',
        },
        count: { $sum: 1 },
        recruiters: { $addToSet: '$recruiterId' },
      },
    },
  ]);

  const byDay = new Map<string, TalentUsageDailyPoint>();
  for (
    let cursor = startOfUtcDay(from);
    cursor < to;
    cursor = new Date(cursor.getTime() + 24 * 60 * 60 * 1000)
  ) {
    const key = toDateKey(cursor);
    byDay.set(key, {
      date: key,
      searches: 0,
      uniqueRecruiters: 0,
      profileViews: 0,
    });
  }

  for (const row of rows) {
    const point = byDay.get(row._id.day);
    if (!point) continue;
    if (row._id.event === 'talent_search') {
      point.searches = row.count;
      point.uniqueRecruiters = row.recruiters?.length ?? 0;
    } else if (row._id.event === 'talent_profile_view') {
      point.profileViews = row.count;
    }
  }

  return Array.from(byDay.values()).sort((a, b) => a.date.localeCompare(b.date));
}

async function topFilters(
  from: Date,
  to: Date,
  roles: string[],
  limit = 15
): Promise<TalentUsageTopFilter[]> {
  const rows = await TalentSearchAnalytics.aggregate<{ _id: string; count: number }>([
    {
      $match: {
        createdAt: { $gte: from, $lt: to },
        role: { $in: roles },
        event: 'talent_search',
      },
    },
    { $unwind: '$activeFilterKeys' },
    { $group: { _id: '$activeFilterKeys', count: { $sum: 1 } } },
    { $sort: { count: -1 } },
    { $limit: limit },
  ]);

  return rows.map((row) => ({
    key: row._id,
    label: labelForFilterKey(row._id),
    count: row.count,
  }));
}

async function topKeywords(
  from: Date,
  to: Date,
  roles: string[],
  limit = 15
): Promise<TalentUsageTopKeyword[]> {
  const rows = await TalentSearchAnalytics.aggregate<{ _id: string; count: number }>([
    {
      $match: {
        createdAt: { $gte: from, $lt: to },
        role: { $in: roles },
        event: 'talent_search',
        'filters.kw': { $type: 'string', $ne: '' },
      },
    },
    {
      $group: {
        _id: {
          $toLower: {
            $substrCP: ['$filters.kw', 0, 80],
          },
        },
        count: { $sum: 1 },
      },
    },
    { $sort: { count: -1 } },
    { $limit: limit },
  ]);

  return rows
    .filter((row) => row._id)
    .map((row) => ({
      keyword: row._id,
      count: row.count,
    }));
}

async function topRecruiters(
  from: Date,
  to: Date,
  roles: string[],
  limit = 20
): Promise<TalentUsageTopRecruiter[]> {
  const rows = await TalentSearchAnalytics.aggregate<{
    _id: mongoose.Types.ObjectId;
    searches: number;
    profileViews: number;
  }>([
    {
      $match: {
        createdAt: { $gte: from, $lt: to },
        role: { $in: roles },
        event: { $in: ['talent_search', 'talent_profile_view'] },
      },
    },
    {
      $group: {
        _id: '$recruiterId',
        searches: {
          $sum: { $cond: [{ $eq: ['$event', 'talent_search'] }, 1, 0] },
        },
        profileViews: {
          $sum: {
            $cond: [{ $eq: ['$event', 'talent_profile_view'] }, 1, 0],
          },
        },
      },
    },
    { $sort: { searches: -1, profileViews: -1 } },
    { $limit: limit },
  ]);

  if (rows.length === 0) return [];

  const users = await User.find({ _id: { $in: rows.map((r) => r._id) } })
    .select('name email')
    .lean();
  const userById = new Map(
    users.map((u) => [
      String(u._id),
      {
        name: (u as { name?: string }).name || 'Unknown',
        email: (u as { email?: string }).email || '',
      },
    ])
  );

  return rows.map((row) => {
    const id = String(row._id);
    const user = userById.get(id);
    return {
      recruiterId: id,
      name: user?.name || 'Unknown',
      email: user?.email || '',
      searches: row.searches,
      profileViews: row.profileViews,
    };
  });
}

async function savedSearchStats(): Promise<TalentSavedSearchStats> {
  const [totalSavedSearches, activeSavedSearches, recruiterIds] =
    await Promise.all([
      TalentSavedSearch.countDocuments({}),
      TalentSavedSearch.countDocuments({ active: true }),
      TalentSavedSearch.distinct('recruiterId'),
    ]);
  return summarizeSavedSearchCounts({
    totalSavedSearches,
    activeSavedSearches,
    recruitersWithSavedSearch: recruiterIds.length,
  });
}

async function alertStats(from: Date, to: Date): Promise<TalentAlertStats> {
  const match = { createdAt: { $gte: from, $lt: to } };
  const [eventsInPeriod, recordedAsSent, pending, failed, includedInDigest, suppressed] =
    await Promise.all([
      TalentAlertEvent.countDocuments(match),
      TalentAlertEvent.countDocuments({ ...match, status: 'sent' }),
      TalentAlertEvent.countDocuments({ ...match, status: 'pending' }),
      TalentAlertEvent.countDocuments({ ...match, status: 'failed' }),
      TalentAlertEvent.countDocuments({
        ...match,
        status: 'included_in_digest',
      }),
      TalentAlertEvent.countDocuments({ ...match, status: 'suppressed' }),
    ]);
  return summarizeAlertStatusCounts({
    eventsInPeriod,
    recordedAsSent,
    pending,
    failed,
    includedInDigest,
    suppressed,
  });
}

async function contactFamilyStats(
  from: Date,
  to: Date,
  roles: string[],
  events: string[]
): Promise<ContactEventFamilyStats> {
  const match = {
    createdAt: { $gte: from, $lt: to },
    role: { $in: roles },
    event: { $in: events },
  };

  const [totalEvents, uniqueRecruiters, uniqueCandidates, pairRows] =
    await Promise.all([
      TalentSearchAnalytics.countDocuments(match),
      TalentSearchAnalytics.distinct('recruiterId', match),
      TalentSearchAnalytics.distinct('candidateId', {
        ...match,
        candidateId: { $ne: null },
      }),
      TalentSearchAnalytics.aggregate<{ _id: null; pairs: number }>([
        { $match: { ...match, candidateId: { $ne: null } } },
        {
          $group: {
            _id: { recruiterId: '$recruiterId', candidateId: '$candidateId' },
          },
        },
        { $count: 'pairs' },
      ]),
    ]);

  return {
    totalEvents,
    uniqueRecruiters: uniqueRecruiters.length,
    uniqueCandidates: uniqueCandidates.filter(Boolean).length,
    uniqueRecruiterCandidatePairs: pairRows[0]?.pairs ?? 0,
  };
}

async function summarizeContactActivity(
  from: Date,
  to: Date,
  roles: string[]
): Promise<TalentContactActivityStats> {
  const matchBase = {
    createdAt: { $gte: from, $lt: to },
    role: { $in: roles },
  };

  const [
    emailReveals,
    phoneReveals,
    emailClicks,
    phoneClicks,
    candidateContacted,
    searched,
    viewed,
    revealedRecruiters,
    revealedCandidates,
    clickRecruiters,
    contactedRecruiters,
  ] = await Promise.all([
    contactFamilyStats(from, to, roles, ['email_revealed']),
    contactFamilyStats(from, to, roles, ['phone_revealed']),
    contactFamilyStats(from, to, roles, ['contact_email_clicked']),
    contactFamilyStats(from, to, roles, ['contact_phone_clicked']),
    contactFamilyStats(from, to, roles, ['candidate_contacted']),
    TalentSearchAnalytics.distinct('recruiterId', {
      ...matchBase,
      event: 'talent_search',
    }),
    TalentSearchAnalytics.distinct('recruiterId', {
      ...matchBase,
      event: 'talent_profile_view',
    }),
    TalentSearchAnalytics.distinct('recruiterId', {
      ...matchBase,
      event: { $in: ['email_revealed', 'phone_revealed'] },
    }),
    TalentSearchAnalytics.distinct('candidateId', {
      ...matchBase,
      event: { $in: ['email_revealed', 'phone_revealed'] },
      candidateId: { $ne: null },
    }),
    TalentSearchAnalytics.distinct('recruiterId', {
      ...matchBase,
      event: { $in: ['contact_email_clicked', 'contact_phone_clicked'] },
    }),
    TalentSearchAnalytics.distinct('recruiterId', {
      ...matchBase,
      event: 'candidate_contacted',
    }),
  ]);

  return {
    emailReveals,
    phoneReveals,
    emailClicks,
    phoneClicks,
    candidateContacted,
    uniqueRecruitersWhoRevealed: revealedRecruiters.length,
    uniqueCandidatesRevealed: revealedCandidates.filter(Boolean).length,
    funnelUniqueRecruiters: {
      searched: searched.length,
      viewedProfiles: viewed.length,
      revealedContact: revealedRecruiters.length,
      initiatedContactAction: clickRecruiters.length,
      confirmedContact: contactedRecruiters.length,
    },
  };
}

function resolvePeriodFromOptions(options: {
  period?: AdminPeriodKey;
  days?: TalentUsagePeriodDays;
}): AdminPeriodKey {
  if (options.period && isAdminPeriodKey(options.period)) {
    return options.period;
  }
  if (options.days != null) {
    return periodKeyFromDays(options.days) ?? 'last_30d';
  }
  return 'last_30d';
}

/**
 * Rolling windows expose 7|30|90; calendar months return null
 * (never fall back to a misleading days: 30).
 */
export function daysAliasForPeriodKey(
  periodKey: AdminPeriodKey
): TalentUsagePeriodDays | null {
  if (periodKey === 'last_7d') return 7;
  if (periodKey === 'last_30d') return 30;
  if (periodKey === 'last_90d') return 90;
  return null;
}

export async function getTalentUsageStats(options: {
  period?: AdminPeriodKey;
  /** @deprecated Prefer `period`. */
  days?: TalentUsagePeriodDays;
  includeAdmin?: boolean;
}) {
  await connectDB();

  const periodKey = resolvePeriodFromOptions(options);
  const roles = options.includeAdmin ? ['recruiter', 'admin'] : ['recruiter'];
  const window = resolveAdminPeriod(periodKey);
  const { from: periodStart, to: periodEnd, priorFrom, priorTo } = window;

  const [
    summary,
    priorSummary,
    daily,
    filters,
    keywords,
    recruiters,
    savedSearches,
    alerts,
    priorAlerts,
    contactActivity,
    priorContactActivity,
  ] = await Promise.all([
    summarizePeriod(periodStart, periodEnd, roles),
    summarizePeriod(priorFrom, priorTo, roles),
    dailySeries(periodStart, periodEnd, roles),
    topFilters(periodStart, periodEnd, roles),
    topKeywords(periodStart, periodEnd, roles),
    topRecruiters(periodStart, periodEnd, roles),
    savedSearchStats(),
    alertStats(periodStart, periodEnd),
    alertStats(priorFrom, priorTo),
    summarizeContactActivity(periodStart, periodEnd, roles),
    summarizeContactActivity(priorFrom, priorTo, roles),
  ]);

  return {
    periodKey,
    days: daysAliasForPeriodKey(periodKey),
    includeAdmin: Boolean(options.includeAdmin),
    period: {
      from: periodStart.toISOString(),
      to: periodEnd.toISOString(),
    },
    priorPeriod: {
      from: priorFrom.toISOString(),
      to: priorTo.toISOString(),
    },
    summary,
    priorSummary,
    deltas: {
      uniqueRecruitersSearching: percentDelta(
        summary.uniqueRecruitersSearching,
        priorSummary.uniqueRecruitersSearching
      ),
      uniqueRecruitersViewing: percentDelta(
        summary.uniqueRecruitersViewing,
        priorSummary.uniqueRecruitersViewing
      ),
      uniqueProfilesViewed: percentDelta(
        summary.uniqueProfilesViewed,
        priorSummary.uniqueProfilesViewed
      ),
      totalSearches: percentDelta(summary.totalSearches, priorSummary.totalSearches),
      totalProfileViews: percentDelta(
        summary.totalProfileViews,
        priorSummary.totalProfileViews
      ),
      avgSearchesPerActiveRecruiter: percentDelta(
        summary.avgSearchesPerActiveRecruiter,
        priorSummary.avgSearchesPerActiveRecruiter
      ),
      searcherToViewerRate: percentDelta(
        summary.searcherToViewerRate,
        priorSummary.searcherToViewerRate
      ),
      searchToViewRate: percentDelta(
        summary.searcherToViewerRate,
        priorSummary.searcherToViewerRate
      ),
    },
    daily,
    topFilters: filters,
    topKeywords: keywords,
    topRecruiters: recruiters,
    savedSearches,
    alerts,
    priorAlerts,
    alertDeltas: {
      eventsInPeriod: percentDelta(alerts.eventsInPeriod, priorAlerts.eventsInPeriod),
      recordedAsSent: percentDelta(alerts.recordedAsSent, priorAlerts.recordedAsSent),
    },
    contactActivity,
    priorContactActivity,
    contactDeltas: {
      emailReveals: percentDelta(
        contactActivity.emailReveals.totalEvents,
        priorContactActivity.emailReveals.totalEvents
      ),
      phoneReveals: percentDelta(
        contactActivity.phoneReveals.totalEvents,
        priorContactActivity.phoneReveals.totalEvents
      ),
      uniqueRecruitersWhoRevealed: percentDelta(
        contactActivity.uniqueRecruitersWhoRevealed,
        priorContactActivity.uniqueRecruitersWhoRevealed
      ),
      candidateContacted: percentDelta(
        contactActivity.candidateContacted.totalEvents,
        priorContactActivity.candidateContacted.totalEvents
      ),
    },
  };
}
