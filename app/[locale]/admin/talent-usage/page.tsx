'use client';

import { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import Navbar from '@/app/components/Navbar';
import { useAuth } from '@/app/contexts/AuthContext';
import { adminApi } from '@/lib/api';

type PeriodKey = 'last_7d' | 'last_30d' | 'last_90d' | 'this_month' | 'previous_month';

const PERIOD_OPTIONS: { key: PeriodKey; label: string }[] = [
  { key: 'last_7d', label: 'Last 7 days' },
  { key: 'last_30d', label: 'Last 30 days' },
  { key: 'last_90d', label: 'Last 90 days' },
  { key: 'this_month', label: 'This month' },
  { key: 'previous_month', label: 'Previous month' },
];

interface TalentUsageSummary {
  uniqueRecruitersSearching: number;
  uniqueRecruitersViewing: number;
  uniqueProfilesViewed: number;
  totalSearches: number;
  totalSearchPages: number;
  totalProfileViews: number;
  avgSearchesPerActiveRecruiter: number;
  searcherToViewerRate: number;
  searchToViewRate?: number;
}

interface TalentUsageStats {
  periodKey: PeriodKey;
  includeAdmin: boolean;
  period: { from: string; to: string };
  priorPeriod: { from: string; to: string };
  summary: TalentUsageSummary;
  priorSummary: TalentUsageSummary;
  deltas: {
    uniqueRecruitersSearching: number | null;
    uniqueRecruitersViewing: number | null;
    uniqueProfilesViewed: number | null;
    totalSearches: number | null;
    totalProfileViews: number | null;
    avgSearchesPerActiveRecruiter: number | null;
    searcherToViewerRate: number | null;
  };
  daily: Array<{
    date: string;
    searches: number;
    uniqueRecruiters: number;
    profileViews: number;
  }>;
  topFilters: Array<{ key: string; label: string; count: number }>;
  topKeywords: Array<{ keyword: string; count: number }>;
  topRecruiters: Array<{
    recruiterId: string;
    name: string;
    email: string;
    searches: number;
    profileViews: number;
  }>;
  savedSearches: {
    totalSavedSearches: number;
    recruitersWithSavedSearch: number;
    activeSavedSearches: number;
  };
  alerts: {
    eventsInPeriod: number;
    recordedAsSent: number;
    pending: number;
    failed: number;
    includedInDigest: number;
    suppressed: number;
  };
  priorAlerts: {
    eventsInPeriod: number;
    recordedAsSent: number;
  };
  alertDeltas: {
    eventsInPeriod: number | null;
    recordedAsSent: number | null;
  };
  contactActivity?: {
    emailReveals: {
      totalEvents: number;
      uniqueRecruiters: number;
      uniqueCandidates: number;
      uniqueRecruiterCandidatePairs: number;
    };
    phoneReveals: {
      totalEvents: number;
      uniqueRecruiters: number;
      uniqueCandidates: number;
      uniqueRecruiterCandidatePairs: number;
    };
    emailClicks: {
      totalEvents: number;
      uniqueRecruiters: number;
      uniqueCandidates: number;
      uniqueRecruiterCandidatePairs: number;
    };
    phoneClicks: {
      totalEvents: number;
      uniqueRecruiters: number;
      uniqueCandidates: number;
      uniqueRecruiterCandidatePairs: number;
    };
    candidateContacted: {
      totalEvents: number;
      uniqueRecruiters: number;
      uniqueCandidates: number;
      uniqueRecruiterCandidatePairs: number;
    };
    uniqueRecruitersWhoRevealed: number;
    uniqueCandidatesRevealed: number;
    funnelUniqueRecruiters: {
      searched: number;
      viewedProfiles: number;
      revealedContact: number;
      initiatedContactAction: number;
      confirmedContact: number;
    };
  };
  contactDeltas?: {
    emailReveals: number | null;
    phoneReveals: number | null;
    uniqueRecruitersWhoRevealed: number | null;
    candidateContacted: number | null;
  };
}

function formatDelta(value: number | null): string {
  if (value == null) return 'n/a';
  if (value === 0) return '0%';
  const sign = value > 0 ? '+' : '';
  return `${sign}${value}%`;
}

function deltaClass(value: number | null): string {
  if (value == null || value === 0) return 'text-gray-500';
  return value > 0 ? 'text-emerald-600' : 'text-red-600';
}

function formatRate(rate: number): string {
  return `${Math.round(rate * 1000) / 10}%`;
}

function formatShortDate(iso: string): string {
  return new Date(iso).toLocaleDateString(undefined, {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
  });
}

export default function AdminTalentUsagePage() {
  const { user, loading: authLoading } = useAuth();
  const router = useRouter();
  const [period, setPeriod] = useState<PeriodKey>('last_30d');
  const [includeAdmin, setIncludeAdmin] = useState(false);
  const [stats, setStats] = useState<TalentUsageStats | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  useEffect(() => {
    if (!authLoading && !user) {
      router.push('/login');
    } else if (user && user.role !== 'admin') {
      router.push(`/${user.role === 'recruiter' ? 'recruiter' : 'job-seeker'}`);
    }
  }, [user, authLoading, router]);

  const loadStats = useCallback(async () => {
    try {
      setLoading(true);
      setError('');
      const data = (await adminApi.getTalentUsageStats({
        period,
        includeAdmin,
      })) as TalentUsageStats;
      setStats(data);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'Failed to load talent usage stats');
    } finally {
      setLoading(false);
    }
  }, [period, includeAdmin]);

  useEffect(() => {
    if (user?.role === 'admin') {
      loadStats();
    }
  }, [user, loadStats]);

  if (authLoading || (user && user.role !== 'admin' && !error)) {
    return (
      <div className="min-h-screen bg-gradient-to-br from-blue-50 to-cyan-50">
        <Navbar />
        <div className="flex items-center justify-center py-24">
          <div className="text-xl text-gray-600">Loading...</div>
        </div>
      </div>
    );
  }

  const summaryCards = stats
    ? [
        {
          label: 'Unique recruiters searching',
          value: String(stats.summary.uniqueRecruitersSearching),
          prior: String(stats.priorSummary.uniqueRecruitersSearching),
          delta: stats.deltas.uniqueRecruitersSearching,
        },
        {
          label: 'Talent searches',
          value: String(stats.summary.totalSearches),
          prior: String(stats.priorSummary.totalSearches),
          delta: stats.deltas.totalSearches,
        },
        {
          label: 'Profile views',
          value: String(stats.summary.totalProfileViews),
          prior: String(stats.priorSummary.totalProfileViews),
          delta: stats.deltas.totalProfileViews,
        },
        {
          label: 'Unique recruiters viewing',
          value: String(stats.summary.uniqueRecruitersViewing),
          prior: String(stats.priorSummary.uniqueRecruitersViewing),
          delta: stats.deltas.uniqueRecruitersViewing,
        },
        {
          label: 'Unique profiles viewed',
          value: String(stats.summary.uniqueProfilesViewed),
          prior: String(stats.priorSummary.uniqueProfilesViewed),
          delta: stats.deltas.uniqueProfilesViewed,
        },
        {
          label: 'Avg searches / active recruiter',
          value: String(stats.summary.avgSearchesPerActiveRecruiter),
          prior: String(stats.priorSummary.avgSearchesPerActiveRecruiter),
          delta: stats.deltas.avgSearchesPerActiveRecruiter,
        },
        {
          label: 'Searcher-to-viewer rate',
          value: formatRate(stats.summary.searcherToViewerRate),
          prior: formatRate(stats.priorSummary.searcherToViewerRate),
          delta: stats.deltas.searcherToViewerRate,
        },
      ]
    : [];

  return (
    <div className="min-h-screen bg-gradient-to-br from-blue-50 to-cyan-50">
      <Navbar />
      <main className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-8 sm:py-12">
        <div className="mb-6">
          <Link href="/admin" className="text-sm text-blue-600 hover:underline">
            ← Back to admin
          </Link>
          <h1 className="text-3xl font-bold text-gray-900 mt-4">Talent search usage</h1>
          <p className="text-gray-600 mt-2 max-w-3xl">
            First-party metrics for how intensely recruiters search and view talent profiles.
            Period boundaries use UTC. Prior-period deltas are a baseline for marketing or
            product changes. Searcher-to-viewer rate is unique searchers who also viewed a
            profile — not a session conversion rate.
          </p>
        </div>

        <div className="flex flex-col sm:flex-row sm:items-center gap-4 mb-6">
          <div className="inline-flex flex-wrap rounded-md border border-gray-300 bg-white overflow-hidden">
            {PERIOD_OPTIONS.map((option) => (
              <button
                key={option.key}
                type="button"
                onClick={() => setPeriod(option.key)}
                className={`px-3 py-2 text-sm font-medium ${
                  period === option.key
                    ? 'bg-indigo-600 text-white'
                    : 'text-gray-700 hover:bg-gray-50'
                }`}
              >
                {option.label}
              </button>
            ))}
          </div>
          <label className="inline-flex items-center gap-2 text-sm text-gray-700">
            <input
              type="checkbox"
              checked={includeAdmin}
              onChange={(e) => setIncludeAdmin(e.target.checked)}
              className="h-4 w-4 text-indigo-600 border-gray-300 rounded"
            />
            Include admin browsing
          </label>
        </div>

        {error && (
          <div className="mb-6 rounded-md border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-800">
            {error}
          </div>
        )}

        {loading && !stats ? (
          <div className="text-gray-600">Loading stats...</div>
        ) : stats ? (
          <>
            <p className="text-sm text-gray-500 mb-4">
              Current (UTC): {formatShortDate(stats.period.from)} –{' '}
              {formatShortDate(stats.period.to)}. Prior:{' '}
              {formatShortDate(stats.priorPeriod.from)} –{' '}
              {formatShortDate(stats.priorPeriod.to)}.
              {stats.summary.totalSearchPages > 0
                ? ` Pagination loads: ${stats.summary.totalSearchPages}.`
                : ''}
            </p>

            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-4 mb-8">
              {summaryCards.map((card) => (
                <div
                  key={card.label}
                  className="bg-white rounded-lg shadow p-4 border-l-4 border-indigo-500"
                >
                  <p className="text-sm font-medium text-gray-600">{card.label}</p>
                  <p className="text-2xl font-bold text-gray-900 mt-1">{card.value}</p>
                  <p className="text-xs text-gray-500 mt-2">
                    Prior: {card.prior}{' '}
                    <span className={deltaClass(card.delta)}>({formatDelta(card.delta)})</span>
                  </p>
                </div>
              ))}
            </div>

            <div className="grid grid-cols-1 lg:grid-cols-2 gap-8 mb-8">
              <div className="bg-white rounded-lg shadow p-6 border-l-4 border-teal-500">
                <h2 className="text-lg font-semibold text-gray-900">Saved searches</h2>
                <p className="text-sm text-gray-500 mt-1 mb-4">
                  Current totals from TalentSavedSearch (not period-filtered)
                </p>
                <dl className="grid grid-cols-1 sm:grid-cols-3 gap-4 text-sm">
                  <div>
                    <dt className="text-gray-600">Total saved searches</dt>
                    <dd className="text-2xl font-bold text-gray-900">
                      {stats.savedSearches.totalSavedSearches}
                    </dd>
                  </div>
                  <div>
                    <dt className="text-gray-600">Recruiters with ≥1</dt>
                    <dd className="text-2xl font-bold text-gray-900">
                      {stats.savedSearches.recruitersWithSavedSearch}
                    </dd>
                  </div>
                  <div>
                    <dt className="text-gray-600">Active / enabled</dt>
                    <dd className="text-2xl font-bold text-gray-900">
                      {stats.savedSearches.activeSavedSearches}
                    </dd>
                  </div>
                </dl>
              </div>

              <div className="bg-white rounded-lg shadow p-6 border-l-4 border-amber-500">
                <h2 className="text-lg font-semibold text-gray-900">Talent Alerts</h2>
                <p className="text-sm text-gray-500 mt-1 mb-4">
                  Event records in this period. “Recorded as sent” means status=sent on the
                  durable event — not email delivery, opens, or clicks.
                </p>
                <dl className="grid grid-cols-2 sm:grid-cols-3 gap-4 text-sm">
                  <div>
                    <dt className="text-gray-600">Events generated</dt>
                    <dd className="text-2xl font-bold text-gray-900">
                      {stats.alerts.eventsInPeriod}
                    </dd>
                    <dd className="text-xs text-gray-500">
                      Prior: {stats.priorAlerts.eventsInPeriod}{' '}
                      <span className={deltaClass(stats.alertDeltas.eventsInPeriod)}>
                        ({formatDelta(stats.alertDeltas.eventsInPeriod)})
                      </span>
                    </dd>
                  </div>
                  <div>
                    <dt className="text-gray-600">Recorded as sent</dt>
                    <dd className="text-2xl font-bold text-gray-900">
                      {stats.alerts.recordedAsSent}
                    </dd>
                    <dd className="text-xs text-gray-500">
                      Prior: {stats.priorAlerts.recordedAsSent}{' '}
                      <span className={deltaClass(stats.alertDeltas.recordedAsSent)}>
                        ({formatDelta(stats.alertDeltas.recordedAsSent)})
                      </span>
                    </dd>
                  </div>
                  <div>
                    <dt className="text-gray-600">Pending</dt>
                    <dd className="text-2xl font-bold text-gray-900">{stats.alerts.pending}</dd>
                  </div>
                  <div>
                    <dt className="text-gray-600">Failed</dt>
                    <dd className="text-2xl font-bold text-gray-900">{stats.alerts.failed}</dd>
                  </div>
                  <div>
                    <dt className="text-gray-600">In digest queue</dt>
                    <dd className="text-2xl font-bold text-gray-900">
                      {stats.alerts.includedInDigest}
                    </dd>
                  </div>
                  <div>
                    <dt className="text-gray-600">Suppressed</dt>
                    <dd className="text-2xl font-bold text-gray-900">
                      {stats.alerts.suppressed}
                    </dd>
                  </div>
                </dl>
              </div>
            </div>

            {stats.contactActivity && (
              <div className="bg-white rounded-lg shadow p-6 border-l-4 border-rose-500 mb-8">
                <h2 className="text-lg font-semibold text-gray-900">
                  Candidate Contact Activity
                </h2>
                <p className="text-sm text-gray-500 mt-1 mb-4">
                  Contact tracking starts with this release — there is no historical backfill.
                  Reveals mean access to CV contact fields; mailto/tel clicks mean the recruiter
                  opened a contact link (not that a message was sent or a call completed).
                  Confirmed contact is the existing Contact Candidate action.
                  Email and phone reveals are recorded once per recruiter–candidate pair for the
                  lifetime of that pair; period totals count first-time reveals logged during the
                  selected period, not every later access of the same contact field.
                </p>

                <h3 className="text-sm font-semibold text-gray-800 mb-2">
                  Recruiter engagement funnel (unique recruiters)
                </h3>
                <dl className="grid grid-cols-2 sm:grid-cols-5 gap-4 text-sm mb-6">
                  <div>
                    <dt className="text-gray-600">Searched</dt>
                    <dd className="text-2xl font-bold text-gray-900">
                      {stats.contactActivity.funnelUniqueRecruiters.searched}
                    </dd>
                  </div>
                  <div>
                    <dt className="text-gray-600">Viewed profiles</dt>
                    <dd className="text-2xl font-bold text-gray-900">
                      {stats.contactActivity.funnelUniqueRecruiters.viewedProfiles}
                    </dd>
                  </div>
                  <div>
                    <dt className="text-gray-600">Revealed contact</dt>
                    <dd className="text-2xl font-bold text-gray-900">
                      {stats.contactActivity.funnelUniqueRecruiters.revealedContact}
                    </dd>
                  </div>
                  <div>
                    <dt className="text-gray-600">Initiated contact action</dt>
                    <dd className="text-2xl font-bold text-gray-900">
                      {stats.contactActivity.funnelUniqueRecruiters.initiatedContactAction}
                    </dd>
                  </div>
                  <div>
                    <dt className="text-gray-600">Confirmed contact</dt>
                    <dd className="text-2xl font-bold text-gray-900">
                      {stats.contactActivity.funnelUniqueRecruiters.confirmedContact}
                    </dd>
                  </div>
                </dl>

                <div className="overflow-x-auto">
                  <table className="min-w-full text-sm">
                    <thead className="bg-gray-50">
                      <tr>
                        <th className="px-3 py-2 text-left text-gray-600">Metric</th>
                        <th className="px-3 py-2 text-right text-gray-600">Events</th>
                        <th className="px-3 py-2 text-right text-gray-600">Unique recruiters</th>
                        <th className="px-3 py-2 text-right text-gray-600">Unique candidates</th>
                        <th className="px-3 py-2 text-right text-gray-600">Unique pairs</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-gray-100">
                      {(
                        [
                          ['Email reveals', stats.contactActivity.emailReveals],
                          ['Phone reveals', stats.contactActivity.phoneReveals],
                          ['Email link clicks', stats.contactActivity.emailClicks],
                          ['Phone link clicks', stats.contactActivity.phoneClicks],
                          [
                            'Confirmed contacts (Contact Candidate)',
                            stats.contactActivity.candidateContacted,
                          ],
                        ] as const
                      ).map(([label, row]) => (
                        <tr key={label}>
                          <td className="px-3 py-2 text-gray-900">{label}</td>
                          <td className="px-3 py-2 text-right text-gray-900">
                            {row.totalEvents}
                          </td>
                          <td className="px-3 py-2 text-right text-gray-900">
                            {row.uniqueRecruiters}
                          </td>
                          <td className="px-3 py-2 text-right text-gray-900">
                            {row.uniqueCandidates}
                          </td>
                          <td className="px-3 py-2 text-right text-gray-900">
                            {row.uniqueRecruiterCandidatePairs}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
                <p className="text-xs text-gray-500 mt-3">
                  Unique recruiters who revealed: {stats.contactActivity.uniqueRecruitersWhoRevealed}
                  {' · '}
                  Unique candidates revealed: {stats.contactActivity.uniqueCandidatesRevealed}
                  {stats.contactDeltas ? (
                    <>
                      {' · '}
                      Prior email reveals delta:{' '}
                      <span className={deltaClass(stats.contactDeltas.emailReveals)}>
                        {formatDelta(stats.contactDeltas.emailReveals)}
                      </span>
                    </>
                  ) : null}
                </p>
              </div>
            )}

            <div className="bg-white rounded-lg shadow overflow-hidden mb-8">
              <div className="px-6 py-4 border-b border-gray-200">
                <h2 className="text-lg font-semibold text-gray-900">Daily activity</h2>
              </div>
              <div className="overflow-x-auto max-h-96 overflow-y-auto">
                <table className="min-w-full text-sm">
                  <thead className="bg-gray-50 sticky top-0">
                    <tr>
                      <th className="px-4 py-3 text-left font-medium text-gray-600">Date</th>
                      <th className="px-4 py-3 text-right font-medium text-gray-600">Searches</th>
                      <th className="px-4 py-3 text-right font-medium text-gray-600">
                        Unique recruiters
                      </th>
                      <th className="px-4 py-3 text-right font-medium text-gray-600">
                        Profile views
                      </th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-gray-100">
                    {[...stats.daily].reverse().map((row) => (
                      <tr key={row.date}>
                        <td className="px-4 py-2 text-gray-900">{row.date}</td>
                        <td className="px-4 py-2 text-right text-gray-900">{row.searches}</td>
                        <td className="px-4 py-2 text-right text-gray-900">
                          {row.uniqueRecruiters}
                        </td>
                        <td className="px-4 py-2 text-right text-gray-900">{row.profileViews}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>

            <div className="grid grid-cols-1 lg:grid-cols-2 gap-8 mb-8">
              <div className="bg-white rounded-lg shadow overflow-hidden">
                <div className="px-6 py-4 border-b border-gray-200">
                  <h2 className="text-lg font-semibold text-gray-900">Top filters used</h2>
                  <p className="text-sm text-gray-500 mt-1">On talent searches in this period</p>
                </div>
                <div className="overflow-x-auto">
                  <table className="min-w-full text-sm">
                    <thead className="bg-gray-50">
                      <tr>
                        <th className="px-4 py-3 text-left font-medium text-gray-600">Filter</th>
                        <th className="px-4 py-3 text-right font-medium text-gray-600">Searches</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-gray-100">
                      {stats.topFilters.length === 0 ? (
                        <tr>
                          <td colSpan={2} className="px-4 py-6 text-center text-gray-500">
                            No filtered searches yet
                          </td>
                        </tr>
                      ) : (
                        stats.topFilters.map((row) => (
                          <tr key={row.key}>
                            <td className="px-4 py-2 text-gray-900">{row.label}</td>
                            <td className="px-4 py-2 text-right text-gray-900">{row.count}</td>
                          </tr>
                        ))
                      )}
                    </tbody>
                  </table>
                </div>
              </div>

              <div className="bg-white rounded-lg shadow overflow-hidden">
                <div className="px-6 py-4 border-b border-gray-200">
                  <h2 className="text-lg font-semibold text-gray-900">Top keywords</h2>
                  <p className="text-sm text-gray-500 mt-1">Keyword field on searches</p>
                </div>
                <div className="overflow-x-auto">
                  <table className="min-w-full text-sm">
                    <thead className="bg-gray-50">
                      <tr>
                        <th className="px-4 py-3 text-left font-medium text-gray-600">Keyword</th>
                        <th className="px-4 py-3 text-right font-medium text-gray-600">Searches</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-gray-100">
                      {stats.topKeywords.length === 0 ? (
                        <tr>
                          <td colSpan={2} className="px-4 py-6 text-center text-gray-500">
                            No keyword searches yet
                          </td>
                        </tr>
                      ) : (
                        stats.topKeywords.map((row) => (
                          <tr key={row.keyword}>
                            <td className="px-4 py-2 text-gray-900">{row.keyword}</td>
                            <td className="px-4 py-2 text-right text-gray-900">{row.count}</td>
                          </tr>
                        ))
                      )}
                    </tbody>
                  </table>
                </div>
              </div>
            </div>

            <div className="bg-white rounded-lg shadow overflow-hidden">
              <div className="px-6 py-4 border-b border-gray-200">
                <h2 className="text-lg font-semibold text-gray-900">Most active recruiters</h2>
                <p className="text-sm text-gray-500 mt-1">By search count in this period</p>
              </div>
              <div className="overflow-x-auto">
                <table className="min-w-full text-sm">
                  <thead className="bg-gray-50">
                    <tr>
                      <th className="px-4 py-3 text-left font-medium text-gray-600">Recruiter</th>
                      <th className="px-4 py-3 text-left font-medium text-gray-600">Email</th>
                      <th className="px-4 py-3 text-right font-medium text-gray-600">Searches</th>
                      <th className="px-4 py-3 text-right font-medium text-gray-600">
                        Profile views
                      </th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-gray-100">
                    {stats.topRecruiters.length === 0 ? (
                      <tr>
                        <td colSpan={4} className="px-4 py-6 text-center text-gray-500">
                          No recruiter activity yet
                        </td>
                      </tr>
                    ) : (
                      stats.topRecruiters.map((row) => (
                        <tr key={row.recruiterId}>
                          <td className="px-4 py-2 text-gray-900">{row.name}</td>
                          <td className="px-4 py-2 text-gray-900">{row.email}</td>
                          <td className="px-4 py-2 text-right text-gray-900">{row.searches}</td>
                          <td className="px-4 py-2 text-right text-gray-900">
                            {row.profileViews}
                          </td>
                        </tr>
                      ))
                    )}
                  </tbody>
                </table>
              </div>
            </div>
          </>
        ) : null}
      </main>
    </div>
  );
}
